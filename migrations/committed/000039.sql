--! Previous: sha1:bb321967d3812566f0a8f50bf4e471999fe7ad76
--! Hash: sha1:33dde19ac16644f9df1b4a9273ad226a16dc4c4c

-- M4-05 (PADR-014, 048, 081 item 11): the platform's WhatsApp conversation row links to its staff thread and says what
-- kind of sender it is keyed by. M4-07 (blocks 3 to 6): the send attempt record, the Location-to-connection map, the
-- send outbox and two template sync columns. M4-08 (block 10): the thread's assignee; (block 11) a reply's send
-- attempt. M4-10 (block 12): connection requests, the connection checklist, contact-time windows and preferences, and
-- the template and Location-map grants of the settings screen. M5-05 (block 13): the form field map and the unmapped
-- answers of Meta lead forms and hosted forms. Expand only (PADR-025). Written
-- to be safe to run twice (graphile-migrate re-runs current.sql while it is being developed).

set local lock_timeout = '5s';

----------------------------------------------------------------------------------------------
-- 1. The link to the staff thread (conversation.conversation) and the sender kind.
--    conversation_id: set once by the inbox processor; no foreign key, because the erasure role deletes these rows
--    by number and the conversation module detaches its own threads (000026 note).
--    sender_kind: 'phone' (contact_wa_id holds the digits without "+") or 'provider_user' (a sender with no phone
--    number: contact_wa_id holds the provider's business-scoped user id exactly). Existing rows are phone senders.
----------------------------------------------------------------------------------------------
alter table inbound.whatsapp_conversation
  add column if not exists conversation_id uuid,
  add column if not exists sender_kind text not null default 'phone';

alter table inbound.whatsapp_conversation drop constraint if exists whatsapp_conversation_sender_kind_check;
alter table inbound.whatsapp_conversation add constraint whatsapp_conversation_sender_kind_check
  check (sender_kind in ('phone', 'provider_user'));

-- the processor links a row to its thread; insert is already granted on the whole table (000010)
grant update (conversation_id) on inbound.whatsapp_conversation to crm_app;

----------------------------------------------------------------------------------------------
-- 2. The inbox system check added `not valid` in 000038 (no scan under an exclusive lock then) is validated now.
--    Validating takes a SHARE UPDATE EXCLUSIVE lock only, so webhooks keep storing; validating twice is a no-op.
----------------------------------------------------------------------------------------------
alter table inbound.inbox validate constraint inbox_system_check;


----------------------------------------------------------------------------------------------
-- 3. M4-07 (PADR-035, 081 items 4 and 6, 048): the template registry learns the provider's template id and when it
--    was last read from the provider (the sync of M4-06 writes both).
----------------------------------------------------------------------------------------------
alter table inbound.whatsapp_template
  add column if not exists provider_template_id text,
  add column if not exists last_synced_at timestamptz;

alter table inbound.whatsapp_template drop constraint if exists whatsapp_template_provider_template_id_check;
alter table inbound.whatsapp_template add constraint whatsapp_template_provider_template_id_check
  check (provider_template_id is null or length(provider_template_id) between 1 and 255);

grant update (provider_template_id, last_synced_at) on inbound.whatsapp_template to crm_app;

----------------------------------------------------------------------------------------------
-- 4. Which connection sends for a Location (tenant table). One connection per Location; a send picks its connection
--    from the Booking's Location and never falls back to another one. Both links are two-column, so a row can never
--    point at another tenant's Location or connection. Written by crm_app for now (the send tests and the dev seed
--    map Locations directly); the admin screen that edits it comes with M4-10.
----------------------------------------------------------------------------------------------
do $connection_location$
begin
  if to_regclass('inbound.connection_location') is not null then
    return;
  end if;
  create table inbound.connection_location (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    connection_id  uuid not null,
    location_id    uuid not null,
    created_at     timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    unique (tenant_id, location_id)
  );
  call platform.protect_tenant_table('inbound.connection_location');
end
$connection_location$;

grant select, insert on inbound.connection_location to crm_app;

----------------------------------------------------------------------------------------------
-- 5. The send attempt record (tenant table, PADR-081 item 6). Written BEFORE the provider call: `queued` when the send
--    is requested, `pending` (committed) just before the call, then `accepted` with the provider's id, `failed`, or
--    `outcome_unknown` (the call may have reached the patient: never sent again by the platform). Delivery statuses
--    (`sent`, `delivered`, `read`, `failed`) only move forward. The recipient is kept only as a keyed hash; the
--    provider message id is personal data and is never logged. No unique index without tenant_id.
----------------------------------------------------------------------------------------------
do $message_attempt$
begin
  if to_regclass('inbound.message_attempt') is not null then
    return;
  end if;
  create table inbound.message_attempt (
    tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                   uuid not null,
    connection_id        uuid not null,
    location_id          uuid,
    booking_id           uuid,
    template_id          uuid,
    category             text not null check (category in ('reply', 'transactional', 'deferrable')),
    status               text not null default 'queued'
      check (status in ('queued', 'pending', 'accepted', 'outcome_unknown', 'sent', 'delivered', 'read', 'failed')),
    recipient_hash       text not null check (recipient_hash ~ '^[0-9a-f]{32}$'),
    provider_message_id  text check (provider_message_id is null or length(provider_message_id) between 1 and 255),
    attempt_no           integer not null default 0 check (attempt_no >= 0),
    failure_codes        integer[] not null default '{}',
    error_code           text check (error_code is null or error_code ~ '^[a-z0-9_]{1,64}$'),
    status_at            timestamptz,
    created_at           timestamptz not null,
    updated_at           timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, template_id) references inbound.whatsapp_template (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.message_attempt');
  -- delivery status is matched by the provider's id, once per tenant
  create unique index message_attempt_provider_message
    on inbound.message_attempt (tenant_id, provider_message_id) where provider_message_id is not null;
end
$message_attempt$;

grant select, insert on inbound.message_attempt to crm_app;
grant update (status, provider_message_id, attempt_no, failure_codes, error_code, status_at, updated_at)
  on inbound.message_attempt to crm_app;

-- 5b. M4-07 fix pass: the caller's idempotency key (a repeated request returns the same attempt; unique per tenant,
--     only when given), the attempt's own drop time and the id of its send work item. The cleanup sweep reads the
--     item by its primary key (no foreign key: finished work items are pruned) and expires a queued attempt whose
--     item was dropped or dead-lettered, or is gone once the drop time plus one hour has passed. The key and the
--     drop time are written on insert only; the item id right after it, in the same transaction (the item is
--     enqueued only once the insert has won against a duplicate key). The partial index keeps the sweep's scan to the
--     open attempts.
alter table inbound.message_attempt
  add column if not exists idempotency_key text,
  add column if not exists drop_after timestamptz,
  add column if not exists work_item_id uuid;

grant update (work_item_id) on inbound.message_attempt to crm_app;

create index if not exists message_attempt_open
  on inbound.message_attempt (tenant_id, id) where status in ('queued', 'pending');

alter table inbound.message_attempt drop constraint if exists message_attempt_idempotency_key_check;
alter table inbound.message_attempt add constraint message_attempt_idempotency_key_check
  check (idempotency_key is null or length(idempotency_key) between 1 and 255);

create unique index if not exists message_attempt_idempotency
  on inbound.message_attempt (tenant_id, idempotency_key) where idempotency_key is not null;

----------------------------------------------------------------------------------------------
-- 6. The outbox of a send (tenant table): the recipient and the content of a queued attempt, so neither is ever in a
--    work item or in the attempt row. One row per attempt, deleted as soon as the provider call is over (or the send
--    is dropped); `expires_at` lets a later sweep remove a row whose work item expired before it ran.
----------------------------------------------------------------------------------------------
do $message_outbox$
begin
  if to_regclass('inbound.message_outbox') is not null then
    return;
  end if;
  create table inbound.message_outbox (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    attempt_id  uuid not null,
    payload     jsonb not null,
    expires_at  timestamptz not null,
    created_at  timestamptz not null default now(),
    primary key (tenant_id, attempt_id),
    foreign key (tenant_id, attempt_id) references inbound.message_attempt (tenant_id, id) on delete cascade
  );
  call platform.protect_tenant_table('inbound.message_outbox');
end
$message_outbox$;

grant select, insert, delete on inbound.message_outbox to crm_app;

----------------------------------------------------------------------------------------------
-- 7. M4-06 (PADR-081 items 7 and 8, 048): a template the provider has and the registry does not is registered by the
--    sync as blocked until staff set its platform category. While this flag is set the sync keeps it blocked (it
--    never writes the provider's category or status onto it), so a later sync cannot make it sendable by itself.
--    Set only on insert (crm_app already inserts); clearing it is the staff action of M4-10, which adds its grant.
----------------------------------------------------------------------------------------------
alter table inbound.whatsapp_template
  add column if not exists awaiting_platform_category boolean not null default false;

----------------------------------------------------------------------------------------------
-- 8. M4-06 (design decision 5): the health state of a messaging connection (tenant table), one row per connection:
--    the last quality and tier reading (a fall alerts once), the streak of failed health reads (three in a row is
--    unhealthy), the unhealthy flag (alert and pause once; cleared on the first good read) and `needs_rotation` (our
--    webhook is disabled and the platform cannot re-register it without the token: the asynchronous rotate of M4-10).
--    A table of its own because crm_app may update only two bookkeeping columns of the connection (catalog gate).
--    Provider labels and codes only: no number, no name, no URL, no provider id.
----------------------------------------------------------------------------------------------
do $connection_health$
begin
  if to_regclass('inbound.connection_health') is not null then
    return;
  end if;
  create table inbound.connection_health (
    tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
    connection_id    uuid not null,
    quality_rating   text check (quality_rating in ('high', 'medium', 'low')),
    tier             text check (tier is null or tier ~ '^[A-Za-z0-9_.-]{1,64}$'),
    broadcast_limit  integer check (broadcast_limit is null or broadcast_limit >= 0),
    error_streak     integer not null default 0 check (error_streak >= 0),
    unhealthy        boolean not null default false,
    needs_rotation   boolean not null default false,
    last_checked_at  timestamptz,
    updated_at       timestamptz not null,
    primary key (tenant_id, connection_id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.connection_health');
end
$connection_health$;

grant select, insert on inbound.connection_health to crm_app;
grant update (quality_rating, tier, broadcast_limit, error_streak, unhealthy, needs_rotation, last_checked_at, updated_at)
  on inbound.connection_health to crm_app;

----------------------------------------------------------------------------------------------
-- 9. M4-06 fix pass (item 6): when the reconcile last read an attempt's status back from the provider. The reconcile
--    reads the least recently read first (never read first), so older stuck attempts are reached and one that stays
--    `sent` is not read again every run. Written only by the reconcile; `updated_at` (the attempt's own last change)
--    is left alone.
----------------------------------------------------------------------------------------------
alter table inbound.message_attempt
  add column if not exists last_status_read_at timestamptz;

grant update (last_status_read_at) on inbound.message_attempt to crm_app;

----------------------------------------------------------------------------------------------
-- 10. M4-08 (PADR-014, 028): the shared inbox assigns a thread to a staff member. Nullable, no default (existing
--     threads stay unassigned). The key is two-column, so a thread can never name another tenant's Membership (a
--     foreign key check ignores RLS). Added once (no drop and re-add, so a second run does not re-validate); the
--     partial index serves the "mine" filter. crm_app may change only this column beyond the 000026 grant.
----------------------------------------------------------------------------------------------
alter table conversation.conversation
  add column if not exists assignee_membership_id uuid;

do $conversation_assignee$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'conversation.conversation'::regclass
       and conname = 'conversation_assignee_membership_fkey'
  ) then
    alter table conversation.conversation
      add constraint conversation_assignee_membership_fkey
      foreign key (tenant_id, assignee_membership_id) references iam.membership (tenant_id, id);
  end if;
end
$conversation_assignee$;

create index if not exists conversation_assignee_idx on conversation.conversation (tenant_id, assignee_membership_id)
  where assignee_membership_id is not null;

grant update (assignee_membership_id) on conversation.conversation to crm_app;

-- Indexes the migration review asked for now (each would need a migration of its own once there is data):
-- the reconcile reads attempts of one connection that are still `accepted` or `sent` within a time window, least
-- recently read first; and the send sweep deletes outbox rows that passed their expiry.
create index if not exists message_attempt_reconcile
  on inbound.message_attempt (tenant_id, connection_id, updated_at)
  where status in ('accepted', 'sent') and provider_message_id is not null;
create index if not exists message_outbox_expires
  on inbound.message_outbox (tenant_id, expires_at);

----------------------------------------------------------------------------------------------
-- 11. M4-08 fix pass (item 3): a staff reply names its send attempt, so the inbox can show the delivery state and put
--     a thread whose reply failed back under "needs reply". Nullable, no default (inbound messages, manual logs and
--     every existing row have none). Written once, on insert (the reply route asks the send path first and records the
--     message with the attempt's id), so crm_app needs no new grant: 000026 grants select and insert on the whole
--     table, and there is still no UPDATE of this column. The key is two-column against the attempt's primary key,
--     so a message can never name another tenant's attempt (a foreign key check ignores RLS); an attempt row removed
--     later (a future retention rule) clears the link only (`set null (attempt_id)`, PostgreSQL 15+), never the
--     tenant. Added once (no drop and re-add, so a second run does not re-validate). One message per attempt; the
--     second index reads a thread in arrival order (the inbox's "last message" and its newest-first page).
----------------------------------------------------------------------------------------------
alter table conversation.message_stub
  add column if not exists attempt_id uuid;

do $message_stub_attempt$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'conversation.message_stub'::regclass
       and conname = 'message_stub_attempt_fkey'
  ) then
    alter table conversation.message_stub
      add constraint message_stub_attempt_fkey
      foreign key (tenant_id, attempt_id) references inbound.message_attempt (tenant_id, id)
      on delete set null (attempt_id);
  end if;
end
$message_stub_attempt$;

create unique index if not exists message_stub_attempt_uq
  on conversation.message_stub (tenant_id, attempt_id) where attempt_id is not null;
create index if not exists message_stub_arrival_idx
  on conversation.message_stub (tenant_id, conversation_id, created_at, id);

----------------------------------------------------------------------------------------------
-- 12. M4-10 (PADR-081 items 2, 3 and 9, PADR-035): the WhatsApp settings over HTTP.
--
-- 12a. A staff request to change a messaging connection (tenant table). The route checks the permission and the input,
--      queues one work item and answers 202 with this row. The worker reads and updates this row as crm_app (in the
--      work item's tenant transactions); only the connection service it calls in between, outside any transaction,
--      uses crm_connector for the route and the connection. It records `done` or `failed` with one fixed code, so the
--      screen can say "connecting" and why it failed. A request whose work item can no longer run (dropped or
--      dead-lettered) is ended `failed` by the request sweep, which also removes its secret. No key, URL, number or secret in any row: a connect's key pair
--      (and the number to display) is in the secret store, the row holds only the reference, and the reference is
--      cleared when the request ends (from then on only the connection holds it). The account and channel ids are the
--      provider's identifiers, as on the connection row. The caller's Idempotency-Key is unique per tenant.
----------------------------------------------------------------------------------------------
do $connection_request$
begin
  if to_regclass('inbound.connection_request') is not null then
    return;
  end if;
  create table inbound.connection_request (
    tenant_id               uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                      uuid not null default uuidv7(),
    kind                    text not null check (kind in ('connect', 'pause', 'resume', 'rotate', 'remove')),
    connection_id           uuid,
    status                  text not null default 'pending' check (status in ('pending', 'done', 'failed')),
    error_code              text check (error_code in
                              ('keys_refused', 'channel_unavailable', 'provider_failed', 'invalid_input', 'not_found')),
    idempotency_key         text not null check (length(idempotency_key) between 1 and 255),
    secret_ref              text check (secret_ref is null or length(secret_ref) between 1 and 200),
    provider_account_id     text check (provider_account_id is null or provider_account_id ~ '^[A-Za-z0-9_-]{1,255}$'),
    provider_channel_id     text check (provider_channel_id is null or provider_channel_id ~ '^[A-Za-z0-9_-]{1,255}$'),
    requested_by_membership uuid,
    created_at              timestamptz not null,
    updated_at              timestamptz not null,
    completed_at            timestamptz,
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id),
    unique (tenant_id, idempotency_key),
    -- a connect names its channel and holds its secret until it ends; every other kind names its connection
    check (kind = 'connect' or connection_id is not null),
    check (kind <> 'connect' or (provider_account_id is not null and provider_channel_id is not null)),
    check ((status = 'failed') = (error_code is not null)),
    check (status = 'pending' or (completed_at is not null and secret_ref is null))
  );
  call platform.protect_tenant_table('inbound.connection_request');
  create index connection_request_connection_idx on inbound.connection_request (tenant_id, connection_id, created_at);
end
$connection_request$;

grant select, insert on inbound.connection_request to crm_app;
grant update (status, error_code, connection_id, secret_ref, updated_at, completed_at)
  on inbound.connection_request to crm_app;

-- the request's work item, written right after the insert in the same transaction; the request sweep reads it by its
-- primary key (no foreign key: finished work items are pruned), as the send sweep does for an attempt (block 5b)
alter table inbound.connection_request add column if not exists work_item_id uuid;
grant update (work_item_id) on inbound.connection_request to crm_app;

-- the requester is a Membership of the same tenant (two-column key, as the assignee of block 10)
do $connection_request_member$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'inbound.connection_request'::regclass and conname = 'connection_request_requested_by_fkey'
  ) then
    alter table inbound.connection_request
      add constraint connection_request_requested_by_fkey
      foreign key (tenant_id, requested_by_membership) references iam.membership (tenant_id, id);
  end if;
end
$connection_request_member$;

-- crm_app may only end what a request holds: the secret reference only to null, the connection and the work item only
-- from none to one, and an ended request never changes status again
create or replace function inbound.connection_request_guard() returns trigger
  language plpgsql as $$
begin
  if new.secret_ref is distinct from old.secret_ref and new.secret_ref is not null then
    raise exception 'a request''s secret reference can only be cleared' using errcode = '23514';
  end if;
  if new.connection_id is distinct from old.connection_id and old.connection_id is not null then
    raise exception 'a request''s connection cannot be changed' using errcode = '23514';
  end if;
  if new.work_item_id is distinct from old.work_item_id and old.work_item_id is not null then
    raise exception 'a request''s work item cannot be changed' using errcode = '23514';
  end if;
  if old.status <> 'pending' then
    raise exception 'an ended request cannot be changed' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists connection_request_guard on inbound.connection_request;
create trigger connection_request_guard before update on inbound.connection_request
  for each row execute function inbound.connection_request_guard();

-- 12b. The connection checklist (PADR-081 item 9): Gallabox's own bots, auto-reply, welcome, away and re-engagement
--      messages, working-hours rules, assignment rules, agent inbox and its automatic opt-in or opt-out update (and
--      its reply text) must be off for the number; no API changes them, so the tenant admin confirms each one. One row
--      per confirmed item with who and when; withdrawing a confirmation deletes its row. Codes and ids only.
do $connection_checklist$
begin
  if to_regclass('inbound.connection_checklist') is not null then
    return;
  end if;
  create table inbound.connection_checklist (
    tenant_id                uuid not null default platform.current_tenant_id() references platform.tenant (id),
    connection_id            uuid not null,
    item                     text not null check (item in (
                               'bots', 'auto_reply', 'welcome_message', 'away_message', 're_engagement',
                               'working_hours', 'assignment_rules', 'agent_inbox', 'opt_in_out_update',
                               'opt_in_out_reply')),
    confirmed_by_membership  uuid,
    confirmed_at             timestamptz not null,
    primary key (tenant_id, connection_id, item),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.connection_checklist');
end
$connection_checklist$;

grant select, insert, delete on inbound.connection_checklist to crm_app;

do $connection_checklist_member$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'inbound.connection_checklist'::regclass and conname = 'connection_checklist_confirmed_by_fkey'
  ) then
    alter table inbound.connection_checklist
      add constraint connection_checklist_confirmed_by_fkey
      foreign key (tenant_id, confirmed_by_membership) references iam.membership (tenant_id, id);
  end if;
end
$connection_checklist_member$;

-- 12c. The contact-time windows of a Location (PADR-035: "what Morning means at each Location" is a bounded tenant
--      value). A Location without a row uses the platform's defaults (morning 09:00-12:00, afternoon 12:00-17:00,
--      evening 17:00-20:00). Minutes after local midnight in the Location's time zone; each window inside its own
--      bounds, at least an hour long.
do $contact_time_window$
begin
  if to_regclass('inbound.contact_time_window') is not null then
    return;
  end if;
  create table inbound.contact_time_window (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    location_id   uuid not null,
    time_window   text not null check (time_window in ('morning', 'afternoon', 'evening')),
    start_minute  integer not null,
    end_minute    integer not null,
    updated_at    timestamptz not null,
    primary key (tenant_id, location_id, time_window),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    check (end_minute - start_minute >= 60),
    check (
      (time_window = 'morning' and start_minute >= 360 and end_minute <= 780) or
      (time_window = 'afternoon' and start_minute >= 660 and end_minute <= 1080) or
      (time_window = 'evening' and start_minute >= 960 and end_minute <= 1320))
  );
  call platform.protect_tenant_table('inbound.contact_time_window');
end
$contact_time_window$;

-- no delete: a window is set (insert, then update); the revoke only undoes an earlier draft on a development database
revoke delete on inbound.contact_time_window from crm_app;
grant select, insert on inbound.contact_time_window to crm_app;
grant update (start_minute, end_minute, updated_at) on inbound.contact_time_window to crm_app;

-- 12d. A Contact's contact-time preference (PADR-035): the window deferrable messages to this person wait for. Kept
--      by the platform's contact-time component beside the windows (the contact module's routes write it through
--      that component; the contact schema's own tables are unchanged). No row = the tenant default (a tenant
--      parameter). No foreign key to the Contact, like the thread link of block 1: the platform does not key its rows
--      to a module's table. An erasure overwrites the Contact in place (it keeps its id), so the erasure hook of the
--      composition root deletes the erased Contacts' rows here, and a merge moves the loser's row to the survivor when
--      the survivor has none (then deletes it). A preference of a Contact that is not active is ignored by the send
--      path.
do $contact_time_preference$
begin
  if to_regclass('inbound.contact_time_preference') is not null then
    return;
  end if;
  create table inbound.contact_time_preference (
    tenant_id              uuid not null default platform.current_tenant_id() references platform.tenant (id),
    contact_id             uuid not null,
    time_window            text not null check (time_window in ('any', 'morning', 'afternoon', 'evening')),
    updated_by_membership  uuid,
    updated_at             timestamptz not null,
    primary key (tenant_id, contact_id)
  );
  call platform.protect_tenant_table('inbound.contact_time_preference');
end
$contact_time_preference$;

grant select, insert, delete on inbound.contact_time_preference to crm_app;
grant update (time_window, updated_by_membership, updated_at) on inbound.contact_time_preference to crm_app;

do $contact_time_preference_member$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'inbound.contact_time_preference'::regclass
       and conname = 'contact_time_preference_updated_by_fkey'
  ) then
    alter table inbound.contact_time_preference
      add constraint contact_time_preference_updated_by_fkey
      foreign key (tenant_id, updated_by_membership) references iam.membership (tenant_id, id);
  end if;
end
$contact_time_preference_member$;

-- 12e. Staff set the platform category of a template the sync registered blocked (block 7), which clears the flag.
--      The grant is column-wide, so the rule is in a trigger: the platform category changes only while the template
--      awaits it (a template the provider has categorized is never relabelled: PADR-035's misclassification risk),
--      and the flag only goes from true to false (set on insert only, as block 7 says).
grant update (platform_category, awaiting_platform_category) on inbound.whatsapp_template to crm_app;

create or replace function inbound.whatsapp_template_category_guard() returns trigger
  language plpgsql as $$
begin
  if new.platform_category is distinct from old.platform_category and not old.awaiting_platform_category then
    raise exception 'the platform category is set only while the template awaits it' using errcode = '23514';
  end if;
  if new.awaiting_platform_category and not old.awaiting_platform_category then
    raise exception 'a template cannot be put back to awaiting its category' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists platform_category_guard on inbound.whatsapp_template;
create trigger platform_category_guard before update of platform_category, awaiting_platform_category
  on inbound.whatsapp_template
  for each row execute function inbound.whatsapp_template_category_guard();

-- 12f. The Location map of block 4 is edited by staff: set points a Location's row at another connection, unset leaves
--      the row with no connection (a send there is `no_connection`, as for a Location without a row). crm_app still
--      may not delete a row or move it to another Location: only `connection_id` may change. (The revoke only undoes
--      an earlier draft of this block on a development database; it is a no-op on a fresh one.)
alter table inbound.connection_location alter column connection_id drop not null;
revoke delete on inbound.connection_location from crm_app;
grant update (connection_id) on inbound.connection_location to crm_app;

----------------------------------------------------------------------------------------------
-- 13. M5-05 (PADR-037 `05c` 65-67, 79-83): the tenant's map from form answers to records, and the answers no map
--     covers yet. Keyed by the existing Meta route OR the hosted form (exactly one), the vendor form id and the field
--     key, never by the question's label. Written by crm_app only (tenant configuration and processing results), so
--     no change to the connection-setup role. The target is one of the `FieldTarget` kinds of
--     src/platform/inbound/form-mapping.ts, its details in `target` (a small JSON object checked by the app).
----------------------------------------------------------------------------------------------
do $form_field_map$
begin
  if to_regclass('inbound.form_field_map') is not null then
    return;
  end if;
  create table inbound.form_field_map (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    route_id       uuid,
    hosted_form_id uuid,
    form_id        text not null check (form_id ~ '^[0-9A-Za-z_-]{1,64}$'),
    field_key      text not null check (length(field_key) between 1 and 200),
    kind           text not null check (kind in ('contact', 'inquiry_field', 'location', 'ignore', 'consent')),
    target         jsonb not null default '{}'::jsonb
                     check (jsonb_typeof(target) = 'object' and pg_column_size(target) <= 16384),
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    primary key (tenant_id, id),
    check (num_nonnulls(route_id, hosted_form_id) = 1),
    foreign key (tenant_id, route_id) references inbound.route (tenant_id, id),
    foreign key (tenant_id, hosted_form_id) references inbound.hosted_form (tenant_id, id),
    unique nulls not distinct (tenant_id, route_id, hosted_form_id, form_id, field_key)
  );
  call platform.protect_tenant_table('inbound.form_field_map');
end
$form_field_map$;
-- the admin maps, changes and removes a field (configuration, no history kept: the audit records who changed it)
grant select, insert, delete on inbound.form_field_map to crm_app;
grant update (kind, target, updated_at) on inbound.form_field_map to crm_app;

-- 13b. Answers no map covered (raw, for re-mapping later; personal data). One row per lead and field. `contact_id`
--      is set when processing made or matched the Contact: erasure deletes the rows of an erased Contact and a merge
--      moves them (no foreign key, as for the WhatsApp conversation link of block 1). `inbox_id` names the lead.
do $unmapped_answer$
begin
  if to_regclass('inbound.unmapped_answer') is not null then
    return;
  end if;
  create table inbound.unmapped_answer (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    route_id       uuid,
    hosted_form_id uuid,
    form_id        text not null check (form_id ~ '^[0-9A-Za-z_-]{1,64}$'),
    field_key      text not null check (length(field_key) between 1 and 200),
    reason         text not null check (reason in ('no_mapping', 'unknown_option', 'unknown_location', 'extra_value',
                     'checkbox_no_mapping', 'consent_without_contact_point', 'duplicate_key')),
    raw_values     text[] not null default '{}' check (cardinality(raw_values) <= 50),
    inbox_id       uuid not null,
    contact_id     uuid,
    created_at     timestamptz not null default now(),
    primary key (tenant_id, id),
    check (num_nonnulls(route_id, hosted_form_id) = 1),
    foreign key (tenant_id, route_id) references inbound.route (tenant_id, id),
    foreign key (tenant_id, hosted_form_id) references inbound.hosted_form (tenant_id, id),
    foreign key (tenant_id, inbox_id) references inbound.inbox (tenant_id, id),
    unique (tenant_id, inbox_id, field_key, reason)
  );
  call platform.protect_tenant_table('inbound.unmapped_answer');
  -- the unmapped list counts by form and field; erasure and merge find a person's rows
  create index unmapped_answer_form_idx on inbound.unmapped_answer (tenant_id, route_id, hosted_form_id, form_id, field_key);
  create index unmapped_answer_contact_idx on inbound.unmapped_answer (tenant_id, contact_id) where contact_id is not null;
end
$unmapped_answer$;
-- Raw values only with a Contact: an erasure finds a person's rows by contact_id, so a row without one may keep the
-- field and the reason (counts) but never the answers (isolation review M1). Added apart so a database that already
-- has the table gets it too.
-- Added only when missing (no drop and re-add, so a second run does not re-validate under an exclusive lock); also no
-- null element in the raw values (as hosted_form.allowed_origins).
do $unmapped_answer_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'unmapped_answer_values_need_contact'
                 and conrelid = 'inbound.unmapped_answer'::regclass) then
    alter table inbound.unmapped_answer add constraint unmapped_answer_values_need_contact
      check (contact_id is not null or cardinality(raw_values) = 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'unmapped_answer_values_not_null'
                 and conrelid = 'inbound.unmapped_answer'::regclass) then
    alter table inbound.unmapped_answer add constraint unmapped_answer_values_not_null
      check (array_position(raw_values, null) is null);
  end if;
end
$unmapped_answer_checks$;
-- written by processing, read by the admin, deleted when re-mapped or erased; only the Contact link may change (merge)
grant select, insert, delete on inbound.unmapped_answer to crm_app;
grant update (contact_id) on inbound.unmapped_answer to crm_app;

----------------------------------------------------------------------------------------------
-- 13e. M5-08 (isolation review M3, milestone review H1): a website submission's answers are kept apart from the inbox,
--      in their own row keyed by the inbox entry, so the inbox stays the untouched record (crm_app never rewrites a
--      stored payload, A10) and processing deletes the answers once they live in records an erasure reaches. The
--      inbox entry holds the submission id only, as a Meta entry holds a pointer. (The revoke undoes an earlier draft
--      of this block on a development database; it is a no-op on a fresh one.)
----------------------------------------------------------------------------------------------
revoke update (payload) on inbound.inbox from crm_app;
do $hosted_submission$
begin
  if to_regclass('inbound.hosted_submission') is not null then
    return;
  end if;
  create table inbound.hosted_submission (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inbox_id   uuid not null,
    answers    jsonb not null check (jsonb_typeof(answers) = 'object' and pg_column_size(answers) <= 65536),
    created_at timestamptz not null default now(),
    primary key (tenant_id, inbox_id),
    foreign key (tenant_id, inbox_id) references inbound.inbox (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.hosted_submission');
end
$hosted_submission$;
-- stored by the submit route, read and deleted by processing; never changed
grant select, insert, delete on inbound.hosted_submission to crm_app;

----------------------------------------------------------------------------------------------
-- 13f. M5-06 (isolation review M3): what a processed lead made, on its inbox entry, so a lead that creates nothing is
--      counted (ids and a code only): `created`, or `erased` (the phone or e-mail of an erased person). A lead with no
--      usable phone or e-mail is not marked: it goes to the clinic's dead letters with its entry untouched.
----------------------------------------------------------------------------------------------
alter table inbound.inbox add column if not exists lead_outcome text;
do $inbox_lead_outcome$
begin
  if not exists (select 1 from pg_constraint where conname = 'inbox_lead_outcome_check'
                 and conrelid = 'inbound.inbox'::regclass) then
    alter table inbound.inbox add constraint inbox_lead_outcome_check
      check (lead_outcome is null or lead_outcome in ('created', 'erased'));
  end if;
end
$inbox_lead_outcome$;
grant update (lead_outcome) on inbound.inbox to crm_app;

----------------------------------------------------------------------------------------------
-- 13g. M5-05 (PADR-037 `05c` 65, 81): the questions of a connected Page's Meta lead forms, read from Meta after each
--      hourly sweep, so a new question (a new opt-in box included) is listed for mapping before any lead answers it.
--      Keyed by the field key, never the label (a renamed label keeps its mapping); the label is shown to the admin
--      only. Form configuration, no personal data: no erasure hook. Kept apart from the unmapped answers, which are one
--      row per lead.
----------------------------------------------------------------------------------------------
do $form_question$
begin
  if to_regclass('inbound.form_question') is not null then
    return;
  end if;
  create table inbound.form_question (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    route_id      uuid not null,
    form_id       text not null check (form_id ~ '^[0-9A-Za-z_-]{1,64}$'),
    field_key     text not null check (length(field_key) between 1 and 200),
    label         text not null check (length(label) between 1 and 500),
    question_type text not null check (length(question_type) between 1 and 50),
    first_seen_at timestamptz not null,
    last_seen_at  timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, route_id) references inbound.route (tenant_id, id),
    unique (tenant_id, route_id, form_id, field_key)
  );
  call platform.protect_tenant_table('inbound.form_question');
end
$form_question$;
-- written by the question reader (crm_app, in the work item's tenant), read by the admin; never deleted (a question
-- Meta no longer lists keeps its last_seen_at)
grant select, insert on inbound.form_question to crm_app;
grant update (label, question_type, last_seen_at) on inbound.form_question to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 39';
