--! Previous: sha1:5ba1f38dc8df7725a4faf31ebb8aea396a4c2e53
--! Hash: sha1:876b0b46185307f690595719acebc961aa58f012
--! Message: conversation schema: Conversation shell, message stubs, identifiers; schema version 26

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-13: Conversation shell (PADR-014 amendment E, 05a:401/406, blueprint 09:211/309/310). New schema "conversation"
-- and three new tenant tables; no change to existing ones. No channel logic and no sending here (M4).
--  * conversation.conversation: a thread with a person, on one channel. Created at first touch; it holds that
--    first-touch attribution (codes only, write-once) until an Inquiry exists. identity_state says who it is with:
--    'resolved' (a Contact), 'held_for_staff' (not known yet, e.g. a shared number, CR-025) or 'detached' (the
--    Contact was erased; written ONLY by the erasure hook). The row is the clinic's record and stays after an erasure
--    (amendment E: a Contact deletion never cascades into shared records).
--  * conversation.conversation_identifier: click ids and raw source values of the first touch; erasable (delete),
--    never returned by the API (mirrors inquiry.first_touch_identifier).
--  * conversation.message_stub: one logged message. body is free text, health-classed (09:310): never in the feed,
--    audit data, logs, URLs or the idempotency store, and nulled by erasure. Rows are never deleted.
-- No link column to inbound.whatsapp_conversation in M1: the erasure role deletes those rows, and a foreign key would
-- couple the two roles. M4 merges them.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('conversation.conversation') is not null then
    return;
  end if;

  create schema if not exists conversation;

  create table conversation.conversation (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                 uuid default uuidv7(),
    channel            text not null check (channel in ('whatsapp', 'sms', 'email', 'voice', 'webchat', 'other')),
    contact_id         uuid,
    identity_state     text not null check (identity_state in ('resolved', 'held_for_staff', 'detached')),
    -- the permission scope: set from the Contact at create or link, explicit for a thread with nobody known yet
    location_id        uuid not null,
    inquiry_id         uuid,
    -- first-touch attribution: CODES ONLY (source category, ad ids, first_touch_at), validated by the command
    first_touch        jsonb not null default '{}'
                       check (jsonb_typeof(first_touch) = 'object' and octet_length(first_touch::text) <= 4000),
    flagged_for_staff  boolean not null default false,
    status             text not null default 'open' check (status in ('open', 'closed')),
    version            integer not null default 1 check (version >= 1),
    created_at         timestamptz not null,
    updated_at         timestamptz not null,
    primary key (tenant_id, id),
    constraint conversation_identity_link check ((identity_state = 'resolved') = (contact_id is not null)),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id)
  );
  call platform.protect_tenant_table('conversation.conversation');
  create index conversation_contact_idx on conversation.conversation (tenant_id, contact_id);
  create index conversation_location_status_idx on conversation.conversation (tenant_id, location_id, status);
  create index conversation_held_idx on conversation.conversation (tenant_id, created_at)
    where identity_state = 'held_for_staff';
  create index conversation_inquiry_idx on conversation.conversation (tenant_id, inquiry_id)
    where inquiry_id is not null;

  create table conversation.conversation_identifier (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    conversation_id   uuid not null,
    ctwa_clid         text check (char_length(ctwa_clid) <= 500),
    meta_lead_id      text check (char_length(meta_lead_id) <= 500),
    wa_source_url     text check (char_length(wa_source_url) <= 500),
    wa_headline       text check (char_length(wa_headline) <= 500),
    raw_source_value  text check (char_length(raw_source_value) <= 500),
    primary key (tenant_id, conversation_id),
    foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id)
  );
  call platform.protect_tenant_table('conversation.conversation_identifier');

  create table conversation.message_stub (
    tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                   uuid default uuidv7(),
    conversation_id      uuid not null,
    direction            text not null check (direction in ('inbound', 'outbound')),
    body                 text check (char_length(body) between 1 and 10000),
    provider_message_id  text check (char_length(provider_message_id) between 1 and 200),
    sent_at              timestamptz not null,
    created_at           timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id)
  );
  call platform.protect_tenant_table('conversation.message_stub');
  create index message_stub_thread_idx on conversation.message_stub (tenant_id, conversation_id, sent_at, id);
  -- a provider's retried webhook (M4) makes one row
  create unique index message_stub_provider_uq on conversation.message_stub (tenant_id, provider_message_id)
    where provider_message_id is not null;
end
$migration$;

-- Defense in depth inside the grants (migration-reviewer finding, 000017/000018 style): crm_app's UPDATE on body and
-- provider_message_id exists only so the erasure hook can clear them, so the database enforces that it can only ever
-- CLEAR them, never rewrite one value to another. Repeatable as written.
create or replace function conversation.message_stub_guard() returns trigger
  language plpgsql as $$
begin
  if new.body is distinct from old.body and new.body is not null then
    raise exception 'a message body is only ever cleared' using errcode = '23514';
  end if;
  if new.provider_message_id is distinct from old.provider_message_id and new.provider_message_id is not null then
    raise exception 'a provider message id is only ever cleared' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists message_stub_guard on conversation.message_stub;
create trigger message_stub_guard before update of body, provider_message_id on conversation.message_stub
  for each row execute function conversation.message_stub_guard();

-- Repeatable as written (the schema grant is outside the guard on purpose). id, tenant, channel, first_touch and
-- created_at are set once (no column grant). crm_eraser gets nothing here: the erasure hook runs as crm_app inside the
-- erasure transaction.
grant usage on schema conversation to crm_app;
revoke all on conversation.conversation, conversation.conversation_identifier, conversation.message_stub
  from crm_app;
grant select, insert on conversation.conversation to crm_app;
grant update (contact_id, identity_state, inquiry_id, location_id, flagged_for_staff, status, version, updated_at)
  on conversation.conversation to crm_app;
grant select, insert, delete on conversation.conversation_identifier to crm_app;
grant select, insert on conversation.message_stub to crm_app;
-- This column grant exists ONLY for the erasure hook (conversationErasureHook), which nulls the body and the provider
-- id of an erased person's messages. No command edits a body, and there is no edit or delete route; a trigger that
-- allows only null here is a later hardening.
grant update (body, provider_message_id) on conversation.message_stub to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 26';
