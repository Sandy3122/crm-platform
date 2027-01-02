--! Previous: sha1:996b4dc17dd4b89041b73707ab1d243bbb2b6f1e
--! Hash: sha1:ed8b0e8b10da0800a9ae2276ab51092bad79f056
--! Message: M15-IX group B: notes, mentions, quick replies, attachments and media links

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
