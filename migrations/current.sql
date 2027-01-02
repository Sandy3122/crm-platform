-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-IX group B (owner 2027-01-01: "a full Gallabox-style inbox"; PADR-111 accepted 2027-01-01): internal notes with @mentions,
-- quick replies, and photos and files that staff send. Expand only and re-runnable: five new tenant tables, no change to an
-- existing table, nothing an older build reads.
--  * conversation.note: a staff-only note inside a chat. Never sent to the customer and never near the send path. Its text is
--    staff's words about a customer (personal data like a message body): never in the feed, an event, the audit or a log.
--    A note is soft-deleted by its author: the text is cleared with the deletion (and by a customer's erasure), the row stays
--    so the thread's order and the audit still name it. The guard lets an update only edit a live note's text, or delete it.
--  * conversation.note_mention: who a note names, and when that person read it (the "Mentions" folder: an unread mention).
--  * conversation.quick_reply: the business's canned texts (Settings), for every Location (location_id null) or one. No foreign
--    key to platform.location (as conversation.auto_assign_rule): a deleted Location's replies are never listed again, and the
--    Location delete need not know them. The Location is checked in code, under the tenant's RLS.
--  * conversation.attachment: a photo or file a staff member uploaded for a chat and has not sent yet. Its id becomes the
--    message's id when it is sent (the file's key `conversation-media/<id>` is the message's own, as message_stub_media_key_own
--    wants), and the row goes. An unsent upload is removed (row and file) a day later by the next upload of the business, and by
--    the customer's erasure.
--  * inbound.media_link (PADR-111 point 3): the short-lived link Gallabox fetches a staff file through,
--    GET /v1/media-links/{token}. Only the SHA-256 of the token is stored, with the file's key, its type, the expiry and the
--    fetch count. The token names its business; the row names the file. Expired and used-up rows are purged by the next link
--    of the business, and by the customer's erasure (with the file).
-- The build asks `platform.schema_version() >= 115` (notesReady) before it reads or writes any of these, and answers 503 on the
-- new routes below it, so SUPPORTED_SCHEMA.min stays 108.
-- Locks: new tables only (and the trigger on one of them); no existing table is changed.
set local lock_timeout = '5s';

-- ---- internal notes ---------------------------------------------------------------------------------------------------------
create table if not exists conversation.note (
  tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                   uuid not null default uuidv7(),
  conversation_id      uuid not null,
  author_membership_id uuid not null,
  -- null once deleted (by its author or an erasure); a live note always has its text
  body                 text check (char_length(body) between 1 and 4000),
  created_at           timestamptz not null,
  edited_at            timestamptz,
  deleted_at           timestamptz,
  primary key (tenant_id, id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id),
  foreign key (tenant_id, author_membership_id) references iam.membership (tenant_id, id),
  constraint note_deleted_has_no_body check ((body is null) = (deleted_at is not null)),
  -- what a mention's foreign key names, so a mention's chat is always its note's chat
  constraint note_chat_uq unique (tenant_id, id, conversation_id)
);
create index if not exists note_conversation_idx on conversation.note (tenant_id, conversation_id, created_at, id);
create index if not exists note_author_idx on conversation.note (tenant_id, author_membership_id);

create table if not exists conversation.note_mention (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  note_id         uuid not null,
  membership_id   uuid not null,
  -- the note's chat, kept here so the Mentions folder is one index read
  conversation_id uuid not null,
  created_at      timestamptz not null,
  read_at         timestamptz,
  primary key (tenant_id, note_id, membership_id),
  -- the note AND its chat: a mention can never name another chat than its note's
  constraint note_mention_note_fk foreign key (tenant_id, note_id, conversation_id)
    references conversation.note (tenant_id, id, conversation_id),
  foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id)
);
-- re-runnable: a database that applied an earlier draft of this file gets the same two constraints (and loses the draft's
-- note-only foreign key)
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'conversation.note'::regclass and conname = 'note_chat_uq') then
    alter table conversation.note add constraint note_chat_uq unique (tenant_id, id, conversation_id);
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'conversation.note_mention'::regclass and conname = 'note_mention_note_fk') then
    alter table conversation.note_mention drop constraint if exists note_mention_tenant_id_note_id_fkey;
    alter table conversation.note_mention add constraint note_mention_note_fk foreign key (tenant_id, note_id, conversation_id)
      references conversation.note (tenant_id, id, conversation_id);
  end if;
end
$$;
create index if not exists note_mention_unread_idx on conversation.note_mention (tenant_id, membership_id, conversation_id)
  where read_at is null;
create index if not exists note_mention_conversation_idx on conversation.note_mention (tenant_id, conversation_id);

-- A note's text is only edited while it is live, or cleared with its deletion; a deletion is never undone. The chat and the
-- author of a note have no UPDATE grant at all.
create or replace function conversation.note_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if old.deleted_at is not null and (new.deleted_at is distinct from old.deleted_at or new.body is not null
                                     or new.edited_at is distinct from old.edited_at) then
    raise exception 'a deleted note stays deleted' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke all on function conversation.note_guard() from public;
drop trigger if exists note_guard on conversation.note;
create trigger note_guard before update of body, edited_at, deleted_at on conversation.note
  for each row execute function conversation.note_guard();

-- ---- quick replies ----------------------------------------------------------------------------------------------------------
create table if not exists conversation.quick_reply (
  tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id          uuid not null default uuidv7(),
  -- null: every Location of the business
  location_id uuid,
  -- what staff type after "/" in the composer: lowercase letters, digits, "-" and "_"
  shortcut    text not null check (shortcut ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  body        text not null check (char_length(body) between 1 and 4096),
  -- the staff member who made it; null when a service client did
  created_by  uuid,
  version     integer not null default 1 check (version >= 1),
  created_at  timestamptz not null,
  updated_at  timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, created_by) references iam.membership (tenant_id, id)
);
-- one shortcut per business and Location (the business-wide ones share the nil uuid)
create unique index if not exists quick_reply_shortcut_uq
  on conversation.quick_reply (tenant_id, coalesce(location_id, '00000000-0000-0000-0000-000000000000'::uuid), shortcut);
create index if not exists quick_reply_created_by_idx on conversation.quick_reply (tenant_id, created_by)
  where created_by is not null;

-- ---- a staff upload waiting to be sent --------------------------------------------------------------------------------------
create table if not exists conversation.attachment (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  -- the message's id once sent; the file lives under conversation-media/<id>
  id              uuid not null,
  conversation_id uuid not null,
  uploaded_by     uuid not null,
  content_kind    text not null check (content_kind in ('image', 'video', 'audio', 'document')),
  mime            text not null check (mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$' and char_length(mime) <= 100),
  bytes           integer not null check (bytes between 1 and 16777216),
  created_at      timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id),
  foreign key (tenant_id, uploaded_by) references iam.membership (tenant_id, id)
);
create index if not exists attachment_conversation_idx on conversation.attachment (tenant_id, conversation_id);
create index if not exists attachment_created_idx on conversation.attachment (tenant_id, created_at);
create index if not exists attachment_uploaded_by_idx on conversation.attachment (tenant_id, uploaded_by);

-- ---- the short-lived media link (PADR-111 point 3) --------------------------------------------------------------------------
create table if not exists inbound.media_link (
  tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id           uuid not null default uuidv7(),
  -- SHA-256 (hex) of the whole token; the token itself is never stored
  token_digest text not null check (token_digest ~ '^[0-9a-f]{64}$'),
  file_key     text not null check (file_key ~ '^conversation-media/[0-9a-f-]{36}$'),
  mime         text not null check (mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$' and char_length(mime) <= 100),
  expires_at   timestamptz not null,
  fetches      integer not null default 0 check (fetches >= 0),
  max_fetches  integer not null check (max_fetches between 1 and 100),
  created_at   timestamptz not null,
  primary key (tenant_id, id),
  constraint media_link_fetch_cap check (fetches <= max_fetches)
);
create unique index if not exists media_link_token_uq on inbound.media_link (tenant_id, token_digest);
create index if not exists media_link_expires_idx on inbound.media_link (tenant_id, expires_at);
create index if not exists media_link_file_idx on inbound.media_link (tenant_id, file_key);

-- row level security: enable, force and the standard policy (only once: the procedure creates the policy)
do $m15_ix_b_protect$
declare
  t text;
begin
  foreach t in array array['conversation.note', 'conversation.note_mention', 'conversation.quick_reply',
                           'conversation.attachment', 'inbound.media_link'] loop
    if not exists (select 1 from pg_policy where polrelid = t::regclass and polname = 'tenant_isolation') then
      execute format('call platform.protect_tenant_table(%L)', t);
    end if;
  end loop;
end
$m15_ix_b_protect$;

-- ---- grants (repeatable as written) -------------------------------------------------------------------------------------------
revoke all on conversation.note, conversation.note_mention, conversation.quick_reply, conversation.attachment,
  inbound.media_link from crm_app;
-- a note is never deleted by the application: its author's deletion and an erasure clear the text (the guard)
grant select, insert on conversation.note to crm_app;
grant update (body, edited_at, deleted_at) on conversation.note to crm_app;
-- a mention goes with its note's deletion and with an erasure; read_at is set by the person named
grant select, insert, delete on conversation.note_mention to crm_app;
grant update (read_at) on conversation.note_mention to crm_app;
grant select, insert, delete on conversation.quick_reply to crm_app;
grant update (location_id, shortcut, body, version, updated_at) on conversation.quick_reply to crm_app;
-- an upload is inserted, read when sent, and deleted (sent, a day old, or erased); never changed
grant select, insert, delete on conversation.attachment to crm_app;
-- a link is inserted, counted on each fetch, and deleted (expired, used up, or erased)
grant select, insert, delete on inbound.media_link to crm_app;
grant update (fetches) on inbound.media_link to crm_app;

-- Schema 115 (SUPPORTED_SCHEMA { min: 108, latest: 115 }).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 115';

-- ==== M15-IX group C (schema 116) ====
set local lock_timeout = '5s';
-- M15-IX group C (PADR-110, accepted by the owner 2027-01-01): AI in the inbox. Each business brings its own key per provider and
-- picks a model per job (summary, reply_draft, assist, auto_reply); AI may answer customers by itself inside the safety rules of
-- src/platform/ai. Expand only and re-runnable: a new schema `ai` with four tenant tables, and one column on
-- conversation.message_stub. Nothing an older build reads changes.
--  * ai.provider_key: one row per business and provider. Only the secret store's reference (the key itself lives in the one
--    secret store, src/platform/secrets), the last 4 characters, who accepted the disclosure (gate 1) and when, and the result of
--    the one check against the vendor. Never the key. Removing a key deletes the row after its secret.
--  * ai.job_config: per business and job, the provider, the vendor's model id and the job's own switch (gate 4), and whether
--    the vendor's list named the model when it was saved (a warning only).
--  * ai.settings: one row per business: its AI kill switch, the auto-reply switch and rules (when, hours, caps, hand-off words,
--    allowed links and addresses), the approved instructions and knowledge text, and the customer disclosure.
--  * ai.reply_log: the metering and outcome record of each AI call and each auto-reply run: ids, codes, counts and times. NEVER
--    a prompt, an answer or a message text. Kept 13 months (a purge item deletes older rows).
--  * conversation.message_stub.sent_by_ai: the "Sent by AI" marker of an outbound message the assistant sent (PADR-110 point 8).
-- The build asks `platform.schema_version() >= 116` (aiReady) before it reads or writes any of these; below it the new routes
-- answer 503 schema_out_of_range and no auto-reply is queued, so SUPPORTED_SCHEMA.min stays 108.
-- Locks: new tables; ADD COLUMN with a constant default changes the catalogue only (ACCESS EXCLUSIVE for a moment, under the
-- lock_timeout set at the top of this block). The new CHECK is added NOT VALID and is left NOT VALID on purpose: it is enforced
-- on every new and updated row, and every existing row already passes it (the column is new and defaults to false). It is not
-- validated here because VALIDATE in the same transaction as ADD COLUMN would keep the ACCESS EXCLUSIVE lock while it scans
-- the whole table.
create schema if not exists ai;
grant usage on schema ai to crm_app;

create table if not exists ai.provider_key (
  tenant_id              uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                     uuid not null default uuidv7(),
  provider               text not null check (provider in ('anthropic', 'openai', 'gemini', 'openrouter')),
  -- the secret store's reference (src/platform/secrets newSecretRef, purpose ai_provider_key); never the key
  secret_ref             text not null check (secret_ref ~ '^sec_ai_provider_key_[0-9a-f]{32}$'),
  key_last4              text not null check (char_length(key_last4) between 1 and 4),
  -- gate 1 of PADR-054 A as amended by PADR-110 point 5: the admin who accepted the disclosure when entering the key
  disclosure_accepted_by uuid not null,
  disclosure_accepted_at timestamptz not null,
  -- the one check against the vendor's model list: ok, invalid (the vendor refused the key) or unchecked (it could not be asked)
  status                 text not null check (status in ('ok', 'invalid', 'unchecked')),
  check_code             text check (check_code ~ '^[a-z_]{1,40}$'),
  checked_at             timestamptz,
  created_at             timestamptz not null,
  changed_at             timestamptz not null,
  changed_by             uuid not null,
  primary key (tenant_id, id),
  constraint provider_key_provider_uq unique (tenant_id, provider),
  constraint provider_key_secret_uq unique (tenant_id, secret_ref),
  foreign key (tenant_id, disclosure_accepted_by) references iam.membership (tenant_id, id),
  foreign key (tenant_id, changed_by) references iam.membership (tenant_id, id)
);
create index if not exists provider_key_accepted_by_idx on ai.provider_key (tenant_id, disclosure_accepted_by);
create index if not exists provider_key_changed_by_idx on ai.provider_key (tenant_id, changed_by);

create table if not exists ai.job_config (
  tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
  job          text not null check (job in ('summary', 'reply_draft', 'assist', 'auto_reply')),
  provider     text not null check (provider in ('anthropic', 'openai', 'gemini', 'openrouter')),
  model        text not null check (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$'),
  enabled      boolean not null default false,
  -- whether the vendor's list named the model when it was saved (null: the list could not be read); false is a warning only
  model_listed boolean,
  changed_at   timestamptz not null,
  changed_by   uuid not null,
  primary key (tenant_id, job),
  foreign key (tenant_id, changed_by) references iam.membership (tenant_id, id)
);
create index if not exists job_config_changed_by_idx on ai.job_config (tenant_id, changed_by);

create table if not exists ai.settings (
  tenant_id               uuid not null default platform.current_tenant_id() references platform.tenant (id),
  -- the business's own AI kill switch: off stops every job of the business
  ai_enabled              boolean not null default false,
  -- tell the customer an AI reply comes from an automated assistant (PADR-110 point 11; off shows a warning, never blocks)
  disclosure              boolean not null default true,
  -- the business's own words for it; null: the platform's words in the Location's language
  disclosure_text         text check (char_length(disclosure_text) between 1 and 100),
  auto_reply_enabled      boolean not null default false,
  -- which chats: only those nobody has, or every chat
  auto_reply_when         text not null default 'unassigned' check (auto_reply_when in ('unassigned', 'always')),
  -- when, in the Location's time zone: always, only within the hours, or only outside them (minutes of the day; days 1 = Monday)
  hours_mode              text not null default 'always' check (hours_mode in ('always', 'within', 'outside')),
  hours_start             smallint not null default 540 check (hours_start between 0 and 1439),
  hours_end               smallint not null default 1080 check (hours_end between 1 and 1440),
  hours_days              smallint[] not null default '{1,2,3,4,5,6,7}'
                          check (cardinality(hours_days) between 1 and 7 and hours_days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  -- at most 10 AI replies per chat per hour (PADR-110 point 8; a business may set fewer) and per chat per day
  reply_cap_per_hour      smallint not null default 10 check (reply_cap_per_hour between 1 and 10),
  reply_cap_per_day       smallint not null default 30 check (reply_cap_per_day between 1 and 100),
  reply_max_length        smallint not null default 1000 check (reply_max_length between 1 and 4096),
  instructions            text not null default '' check (char_length(instructions) <= 8000),
  knowledge               text not null default '' check (char_length(knowledge) <= 20000),
  link_hosts              text[] not null default '{}' check (cardinality(link_hosts) <= 20),
  allowed_emails          text[] not null default '{}' check (cardinality(allowed_emails) <= 20),
  urgent_words            text[] not null default '{}' check (cardinality(urgent_words) <= 50),
  urgent_include_defaults boolean not null default true,
  handoff_words           text[] not null default '{}' check (cardinality(handoff_words) <= 50),
  handoff_include_defaults boolean not null default true,
  forbidden_words         text[] not null default '{}' check (cardinality(forbidden_words) <= 50),
  version                 integer not null default 1 check (version >= 1),
  changed_at              timestamptz not null,
  changed_by              uuid not null,
  primary key (tenant_id),
  foreign key (tenant_id, changed_by) references iam.membership (tenant_id, id)
);
create index if not exists settings_changed_by_idx on ai.settings (tenant_id, changed_by);

create table if not exists ai.reply_log (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid not null default uuidv7(),
  -- the chat the call was about (every job of this build is about one chat)
  conversation_id uuid,
  -- the staff member who asked (summary, reply draft, assist); null for an auto-reply
  requested_by    uuid,
  job             text not null check (job in ('summary', 'reply_draft', 'assist', 'auto_reply')),
  provider        text check (provider in ('anthropic', 'openai', 'gemini', 'openrouter')),
  model           text check (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$'),
  -- ok, sent, a hand-off or no-reply reason, or a gateway error code: a code, never text
  outcome         text not null check (outcome ~ '^[a-z_]{1,48}$'),
  tokens_in       integer not null default 0 check (tokens_in >= 0),
  tokens_out      integer not null default 0 check (tokens_out >= 0),
  duration_ms     integer not null default 0 check (duration_ms >= 0),
  at              timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id),
  foreign key (tenant_id, requested_by) references iam.membership (tenant_id, id)
);
create index if not exists reply_log_conversation_idx on ai.reply_log (tenant_id, conversation_id, at desc);
create index if not exists reply_log_at_idx on ai.reply_log (tenant_id, at);
create index if not exists reply_log_requested_by_idx on ai.reply_log (tenant_id, requested_by)
  where requested_by is not null;

-- row level security: enable, force and the standard policy (only once: the procedure creates the policy)
do $m15_ix_c_protect$
declare
  t text;
begin
  foreach t in array array['ai.provider_key', 'ai.job_config', 'ai.settings', 'ai.reply_log'] loop
    if not exists (select 1 from pg_policy where polrelid = t::regclass and polname = 'tenant_isolation') then
      execute format('call platform.protect_tenant_table(%L)', t);
    end if;
  end loop;
end
$m15_ix_c_protect$;

-- ---- the "Sent by AI" marker ------------------------------------------------------------------------------------------------
-- The table-wide INSERT grant of 000026 covers the new column; no UPDATE grant: the marker is written once, with the message.
alter table conversation.message_stub add column if not exists sent_by_ai boolean not null default false;
do $m15_ix_c_marker$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'conversation.message_stub'::regclass and conname = 'message_stub_sent_by_ai_outbound') then
    alter table conversation.message_stub add constraint message_stub_sent_by_ai_outbound
      check (not sent_by_ai or direction = 'outbound') not valid;
  end if;
end
$m15_ix_c_marker$;

-- ---- grants (repeatable as written) -------------------------------------------------------------------------------------------
revoke all on ai.provider_key, ai.job_config, ai.settings, ai.reply_log from crm_app;
-- a key is saved, replaced (its check and the admin who replaced it) and removed; its provider and reference never change
grant select, insert, delete on ai.provider_key to crm_app;
grant update (key_last4, disclosure_accepted_by, disclosure_accepted_at, status, check_code, checked_at, changed_at, changed_by)
  on ai.provider_key to crm_app;
grant select, insert on ai.job_config to crm_app;
grant update (provider, model, enabled, model_listed, changed_at, changed_by) on ai.job_config to crm_app;
grant select, insert on ai.settings to crm_app;
grant update (ai_enabled, disclosure, disclosure_text, auto_reply_enabled, auto_reply_when, hours_mode, hours_start, hours_end,
  hours_days, reply_cap_per_hour, reply_cap_per_day, reply_max_length, instructions, knowledge, link_hosts, allowed_emails,
  urgent_words, urgent_include_defaults, handoff_words, handoff_include_defaults, forbidden_words, version, changed_at, changed_by)
  on ai.settings to crm_app;
-- the log is written once and read (the caps, the counts); never changed (no UPDATE). DELETE: the purge item deletes rows past
-- 13 months (conversation.ai_log_purge), like platform.mail_delivery's recorder (a NO_UPDATE table of tools/checks/db-catalog.ts)
grant select, insert, delete on ai.reply_log to crm_app;

-- Schema 116 (SUPPORTED_SCHEMA { min: 108, latest: 116 }).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 116';
