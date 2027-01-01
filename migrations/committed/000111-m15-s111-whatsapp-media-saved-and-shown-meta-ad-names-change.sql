--! Previous: sha1:8c1d46cca1e543f13fccc5cd06d79b28780ee439
--! Hash: sha1:72e019d7a1c4d42ae33b164321d58f692a3e7c8f
--! Message: M15-S111: WhatsApp media saved and shown, Meta ad names, change feed check validated

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-S111 (owner 2027-01-01: "Add it now, deploy once", "If we have any images we should show", "Yes, add ad names too").
--  1. conversation.message_stub: what a WhatsApp message that is not text was (content_kind), a file's name (attachment_name),
--     and the media saved from it (media_status, media_mime, media_bytes, media_key). The bytes live in the ONE files helper
--     under a key of ids only; the row holds the key, never the provider's link. crm_app may UPDATE only the media columns and
--     attachment_name, and the guard lets an update do only what the code does: clear a file name; move a media status from
--     pending to stored, failed or too_big, or clear it; set the mime type, size and key once, or clear them.
--  2. inquiry.first_touch: the Meta campaign, ad set and ad NAMES of a lead (written once by the intake, like the ids; the
--     table-wide INSERT grant of 000023 already covers new columns).
--  3. M15-DEL-F follow-up e: change_entry_origin_check (added NOT VALID in 110) is validated.
--     Follow-up d (drop platform.history_label_fallback on inquiry.bulk_job and platform.workflow_run) is NOT done: both tables
--     are exported and restored, their kept names are not exported yet (NOT_EXPORTED `deleted_setting_names`), and the CHECKs
--     bulk_job_stage_known / workflow_run_workflow_known need a name when the reference is empty; without the trigger a restore
--     of a row whose stage or automation was deleted would fail.
-- Expand only and re-runnable. Schema 110 code never names the new columns: the build asks `platform.schema_version() >= 111`
-- once before it writes or reads them, so SUPPORTED_SCHEMA.min stays 108.
-- Locks: ADD COLUMN without a default changes the catalogue only. Each new CHECK is added NOT VALID and validated in this
-- transaction (every deployment holds one small business, as 000109/000110). VALIDATE CONSTRAINT on the change feed takes
-- SHARE UPDATE EXCLUSIVE (writes go on) and scans it once.
set local lock_timeout = '5s';

-- ---- 0. M15-DEL-F e: the change feed's origin check is validated, FIRST (review 2027-01-01): its scan of the whole feed then
-- holds only its own light lock, not the locks taken below on the message and first-touch tables ----------------------------
alter table platform.change_entry validate constraint change_entry_origin_check;

-- ---- 1. message kind, file name and saved media ----------------------------------------------------------------------------
alter table conversation.message_stub
  add column if not exists content_kind text,
  add column if not exists attachment_name text,
  add column if not exists media_status text,
  add column if not exists media_mime text,
  add column if not exists media_bytes integer,
  add column if not exists media_key text;

do $message_stub_media$
declare
  c record;
begin
  for c in
    select * from (values
      ('message_stub_content_kind_check',
       'content_kind in (''image'', ''voice'', ''audio'', ''video'', ''document'', ''sticker'', ''location'', ''contacts'', ''reply'')'),
      ('message_stub_attachment_name_len', 'char_length(attachment_name) between 1 and 255'),
      ('message_stub_media_status_check', 'media_status in (''pending'', ''stored'', ''failed'', ''too_big'')'),
      ('message_stub_media_mime_len', 'char_length(media_mime) between 1 and 100'),
      ('message_stub_media_bytes_check', 'media_bytes between 1 and 104857600'),
      ('message_stub_media_key_len', 'char_length(media_key) between 1 and 512'),
      -- a stored file has its key, type and size; any other state (or none) has none of them
      ('message_stub_media_stored_check',
       'case when media_status = ''stored'' then media_key is not null and media_mime is not null and media_bytes is not null
             else media_key is null and media_mime is null and media_bytes is null end'),
      -- only a message that is not text has media
      ('message_stub_media_kind_check', 'media_status is null or content_kind is not null'),
      -- a stored file's key is always its own message's (review 2027-01-01): an insert cannot point a message at another file
      ('message_stub_media_key_own', 'media_key is null or media_key = ''conversation-media/'' || id::text')
    ) as v(name, expr)
  loop
    if not exists (
      select 1 from pg_constraint where conrelid = 'conversation.message_stub'::regclass and conname = c.name
    ) then
      execute format('alter table conversation.message_stub add constraint %I check (%s) not valid', c.name, c.expr);
    end if;
    execute format('alter table conversation.message_stub validate constraint %I', c.name);
  end loop;
end
$message_stub_media$;

-- The guard of 000026, extended: the body and the provider id are only cleared (as before); a file name is only cleared (the
-- erasure); the media status only goes pending -> stored / failed / too_big, or is cleared (the erasure); the key, type and
-- size are set only from empty, or cleared. content_kind has no UPDATE grant at all.
create or replace function conversation.message_stub_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.body is distinct from old.body and new.body is not null then
    raise exception 'a message body is only ever cleared' using errcode = '23514';
  end if;
  if new.provider_message_id is distinct from old.provider_message_id and new.provider_message_id is not null then
    raise exception 'a provider message id is only ever cleared' using errcode = '23514';
  end if;
  if new.attachment_name is distinct from old.attachment_name and new.attachment_name is not null then
    raise exception 'a file name is only ever cleared' using errcode = '23514';
  end if;
  if new.media_status is distinct from old.media_status and new.media_status is not null
     and not (old.media_status is not distinct from 'pending' and new.media_status in ('stored', 'failed', 'too_big')) then
    raise exception 'a media status only moves on from pending, or is cleared' using errcode = '23514';
  end if;
  if (new.media_key is distinct from old.media_key and new.media_key is not null and old.media_key is not null)
     or (new.media_mime is distinct from old.media_mime and new.media_mime is not null and old.media_mime is not null)
     or (new.media_bytes is distinct from old.media_bytes and new.media_bytes is not null and old.media_bytes is not null) then
    raise exception 'a stored file is set once, or cleared' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists message_stub_guard on conversation.message_stub;
create trigger message_stub_guard
  before update of body, provider_message_id, attachment_name, media_status, media_mime, media_bytes, media_key
  on conversation.message_stub
  for each row execute function conversation.message_stub_guard();

-- INSERT of the new columns is covered by 000026's table-wide grant. UPDATE only for the media work (pending -> an end state)
-- and the erasure hook (clears them).
grant update (attachment_name, media_status, media_mime, media_bytes, media_key) on conversation.message_stub to crm_app;

-- ---- 2. Meta ad names on a lead's first touch ------------------------------------------------------------------------------
alter table inquiry.first_touch
  add column if not exists campaign_name text,
  add column if not exists adset_name text,
  add column if not exists ad_name text;

do $first_touch_names$
declare
  c record;
begin
  for c in
    select * from (values
      ('first_touch_campaign_name_len', 'char_length(campaign_name) between 1 and 400'),
      ('first_touch_adset_name_len', 'char_length(adset_name) between 1 and 400'),
      ('first_touch_ad_name_len', 'char_length(ad_name) between 1 and 400')
    ) as v(name, expr)
  loop
    if not exists (
      select 1 from pg_constraint where conrelid = 'inquiry.first_touch'::regclass and conname = c.name
    ) then
      execute format('alter table inquiry.first_touch add constraint %I check (%s) not valid', c.name, c.expr);
    end if;
    execute format('alter table inquiry.first_touch validate constraint %I', c.name);
  end loop;
end
$first_touch_names$;

-- ============================================================================================================================
-- Schema 111 (SUPPORTED_SCHEMA { min: 108, latest: 111 }): the new columns are named only once `platform.schema_version() >= 111`.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 111';
