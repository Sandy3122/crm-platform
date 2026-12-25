--! Previous: sha1:254ade335f5105ba1b12bbd06b176d9afe3025cd
--! Hash: sha1:334e6bcdef38f7ab00da35ee4009a93d712299e5
--! Message: M16-05a incoming webhook storage

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-05 part 05a (PADR-037, 041, 043, 045, 101): the storage and life cycle of a lead source for the incoming webhook.
--  * inbound.lead_source: a business's incoming webhook. Its address holds a random public id; the router finds it by that id
--    alone (no tenant in the request), so it reads four columns of it (policy router_read, as inbound.hosted_form in 000040 and
--    inbound.website in 000085; the entry in tools/checks/db-catalog.ts is made by the orchestrator under the owner's M16
--    instruction of 2026-12-24). Never deleted by the application: `removed` is the way out, so maps and history keep it.
--  * platform.webhook_key: a key now has one of two owners, an outgoing webhook endpoint or a lead source. Reserve, bind,
--    rotate, sweep, the 24-hour overlap and offboarding stay one path. A lead source's key is a `v1` secret only.
--  * inbound.inbox: a third owner (the lead source, system `lead_webhook`), the hash of a body for the duplicate rule within
--    24 hours, and the outcome `dismissed`. A `lead_webhook` entry is never processed without an outcome, history rows of a
--    move included: a worker of schema 85 marks an entry of a system it does not know as processed (process.ts), so it fails
--    and retries instead of losing the lead silently.
--  * inbound.hosted_submission: the raw bytes of a delivery and its content type, beside the answers of a website form.
--  * inbound.form_field_map, inbound.unmapped_answer: a third owner; its form_id is the lead source's id, so the existing
--    unique constraint (and the ON CONFLICT of running code) stays. Map kind `visit`.
--  * inbound.hosted_form: an index on form_key alone for the router's look-up (M16-04 plan, point 4).
-- Expand only and re-runnable. Code of schema 85 never writes the new columns or the new system, and every row it writes meets
-- the wider checks. Checks with automatic names are found by their definition; when the seven are not found on a first run,
-- the migration stops. inbound.inbox takes every lead and message: its columns, checks and foreign key change in ONE alter table
-- (one ACCESS EXCLUSIVE lock, no rewrite, no scan): the new checks and foreign keys of inbox and webhook_key are added NOT VALID
-- (checked for every new row, not yet for the old ones). 000087 builds the inbox index concurrently, 000088 validates them, as
-- 000038 and 000039 did for the inbox system check. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_05a$
begin
  if to_regclass('inbound.lead_source') is not null then
    return;
  end if;

  create table inbound.lead_source (
    tenant_id              uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                     uuid not null default uuidv7(),
    name                   text not null check (char_length(name) between 1 and 120),
    -- the id in the address: 32 random base64url characters, made by the application, never changed
    public_id              text not null check (public_id ~ '^[A-Za-z0-9_-]{32}$'),
    -- the Location a lead gets when the map names none
    location_id            uuid not null,
    -- the categories of inquiry.first_touch (000023), without `unknown`; a source rule may still change it
    source_category        text not null default 'website' check (source_category in ('meta_ads', 'whatsapp_ad',
                             'google_ads', 'website', 'referral', 'walk_in', 'phone', 'organic_social', 'other')),
    status                 text not null default 'testing' check (status in ('testing', 'active', 'paused', 'removed')),
    -- the path of the field that identifies a lead in the tool (duplicates); only produced and compared as text
    id_path                text check (char_length(id_path) between 1 and 200),
    -- the duplicate key of an id field is HMAC-SHA256 with this salt, never a plain hash (a business may choose a phone
    -- number). Never exported, never shown; a loaded source gets a new one (an inbox entry never moves). 244 random bits
    id_salt                bytea not null default (uuid_send(pg_catalog.gen_random_uuid())
                             || uuid_send(pg_catalog.gen_random_uuid())) check (octet_length(id_salt) = 32),
    rate_limit_per_minute  integer not null default 600 check (rate_limit_per_minute between 1 and 6000),
    -- the last test: field names and types; its values until the map is saved, at most 24 hours (deleted by a work kind)
    test_fields            jsonb check (jsonb_typeof(test_fields) = 'array' and pg_column_size(test_fields) <= 65536),
    test_values            jsonb check (jsonb_typeof(test_values) = 'object' and pg_column_size(test_values) <= 65536),
    test_at                timestamptz,
    tests_received         integer not null default 0 check (tests_received >= 0),
    -- written at most once a minute; never raises `version`
    last_received_at       timestamptz,
    -- a refused delivery stores no content: only a time and a fixed code
    last_refused_at        timestamptz,
    last_refused_code      text check (last_refused_code ~ '^[a-z][a-z0-9_]{0,39}$'),
    version                integer not null default 1 check (version >= 1),
    created_at             timestamptz not null default now(),
    updated_at             timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, public_id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    constraint lead_source_test_with_time check ((test_fields is null and test_values is null) or test_at is not null),
    constraint lead_source_refusal_with_code check ((last_refused_at is null) = (last_refused_code is null))
  );
  call platform.protect_tenant_table('inbound.lead_source');
  -- the router finds a source by its public id alone (no tenant in the request); the id is random, so a plain index
  create index lead_source_public_id on inbound.lead_source (public_id);
  create index lead_source_location on inbound.lead_source (tenant_id, location_id);
end
$m16_05a$;

revoke all on inbound.lead_source from crm_app;
grant select on inbound.lead_source to crm_app;
-- every column but the salt, which only the database makes
grant insert (tenant_id, id, name, public_id, location_id, source_category, status, id_path, rate_limit_per_minute,
  test_fields, test_values, test_at, tests_received, last_received_at, last_refused_at, last_refused_code, version, created_at,
  updated_at) on inbound.lead_source to crm_app;
-- never the public id or the salt; no delete (`removed` is the way out)
grant update (name, location_id, source_category, status, id_path, rate_limit_per_minute, test_fields, test_values, test_at,
  tests_received, last_received_at, last_refused_at, last_refused_code, version, updated_at)
  on inbound.lead_source to crm_app;

-- the router reads a lead source by its public id: identifiers and status only, never a name, a limit, a test or a key
do $m16_05a_router$
begin
  if not exists (select 1 from pg_policies where schemaname = 'inbound' and tablename = 'lead_source'
                 and policyname = 'router_read') then
    create policy router_read on inbound.lead_source for select to crm_router using (true);
  end if;
end
$m16_05a_router$;
grant select (id, tenant_id, public_id, status) on inbound.lead_source to crm_router;

-- the new columns of the smaller tables (inbound.inbox: below, in its one alter table)
alter table platform.webhook_key add column if not exists lead_source_id uuid;
alter table inbound.hosted_submission add column if not exists raw_body bytea;
alter table inbound.hosted_submission add column if not exists content_type text;
alter table inbound.hosted_submission alter column answers drop not null;
alter table inbound.form_field_map add column if not exists lead_source_id uuid;
alter table inbound.unmapped_answer add column if not exists lead_source_id uuid;

-- The checks with automatic names that the new ones replace, found by their definition, and the new constraints. Seven old ones
-- on a first run; none on a second (inbox_one_owner is there by then). Anything else stops the migration: a definition that
-- reads differently on this database would leave the old, narrower check in place and refuse every delivery of a lead source.
do $m16_05a_checks$
declare
  old_rels regclass[];
  old_names text[];
  i integer;
  r record;
  inbox_parts text[] := array['add column if not exists lead_source_id uuid', 'add column if not exists body_hash bytea'];
begin
  select coalesce(array_agg(k.conrelid::regclass), '{}'), coalesce(array_agg(k.conname::text), '{}')
    into old_rels, old_names
      from pg_constraint k
      join (values
        ('platform.webhook_key'::regclass, 'CHECK (((endpoint_id IS NOT NULL) OR (retire_at IS NOT NULL)))'),
        ('inbound.inbox'::regclass, 'CHECK ((num_nonnulls(route_id, hosted_form_id) = 1))'),
        ('inbound.inbox'::regclass,
         'CHECK ((system = ANY (ARRAY[''meta_leadgen''::text, ''whatsapp''::text, ''gallabox''::text, ''hosted_form''::text])))'),
        ('inbound.inbox'::regclass,
         'CHECK (((lead_outcome IS NULL) OR (lead_outcome = ANY (ARRAY[''created''::text, ''erased''::text]))))'),
        ('inbound.form_field_map'::regclass, 'CHECK ((num_nonnulls(route_id, hosted_form_id) = 1))'),
        ('inbound.form_field_map'::regclass,
         'CHECK ((kind = ANY (ARRAY[''contact''::text, ''inquiry_field''::text, ''location''::text, ''ignore''::text, ''consent''::text])))'),
        ('inbound.unmapped_answer'::regclass, 'CHECK ((num_nonnulls(route_id, hosted_form_id) = 1))')
      ) as old (rel, def) on old.rel = k.conrelid and k.contype = 'c' and pg_get_constraintdef(k.oid) = old.def;
  if cardinality(old_names) <> 7 and not exists (select 1 from pg_constraint where conname = 'inbox_one_owner'
                                   and conrelid = 'inbound.inbox'::regclass) then
    raise exception 'm16-05a: found % of the 7 old checks by their definition; compare them with pg_get_constraintdef',
      cardinality(old_names);
  end if;

  -- inbound.inbox: the columns, the old checks out and the new constraints in, in ONE alter table
  for i in 1 .. cardinality(old_names) loop
    if old_rels[i] = 'inbound.inbox'::regclass then
      inbox_parts := inbox_parts || format('drop constraint %I', old_names[i]);
    end if;
  end loop;
  for r in
    select * from (values
      ('inbox_lead_source_fkey', 'foreign key (tenant_id, lead_source_id) references inbound.lead_source (tenant_id, id)'),
      ('inbox_one_owner', 'check (num_nonnulls(route_id, hosted_form_id, lead_source_id) = 1)'),
      ('inbox_system_known', 'check (system in (''meta_leadgen'', ''whatsapp'', ''gallabox'', ''hosted_form'', ''lead_webhook''))'),
      -- the system and the owner agree; a delivery of a lead source came by its webhook
      ('inbox_lead_source_owner',
       'check ((system = ''lead_webhook'') = (lead_source_id is not null) and (lead_source_id is null or source = ''webhook''))'),
      ('inbox_lead_outcome_known', 'check (lead_outcome is null or lead_outcome in (''created'', ''erased'', ''dismissed''))'),
      -- never processed without an outcome: a worker that does not know the system fails instead of losing the lead. No
      -- exception for history rows: a load writes them with an outcome
      ('inbox_lead_webhook_outcome', 'check (system <> ''lead_webhook'' or not processed or lead_outcome is not null)'),
      -- SHA-256 of the body of a delivery, kept 24 hours (the purge clears it)
      ('inbox_body_hash', 'check (body_hash is null or (octet_length(body_hash) = 32 and lead_source_id is not null))')
    ) as w (name, def)
  loop
    if not exists (select 1 from pg_constraint where conname = r.name and conrelid = 'inbound.inbox'::regclass) then
      inbox_parts := inbox_parts || format('add constraint %I %s not valid', r.name, r.def);
    end if;
  end loop;
  execute 'alter table inbound.inbox ' || array_to_string(inbox_parts, ', ');

  -- the other tables: the old checks out
  for i in 1 .. cardinality(old_names) loop
    if old_rels[i] <> 'inbound.inbox'::regclass then
      execute format('alter table %s drop constraint %I', old_rels[i], old_names[i]);
    end if;
  end loop;

  -- the other tables: the new constraints; webhook_key's NOT VALID (validated in 000088), the small tables at once
  for r in
    select * from (values
      -- platform.webhook_key: a second owner. "endpoint_id is not null or retire_at is not null" became the three below
      ('platform.webhook_key', 'webhook_key_lead_source_fkey',
       'foreign key (tenant_id, lead_source_id) references inbound.lead_source (tenant_id, id) not valid'),
      ('platform.webhook_key', 'webhook_key_one_owner', 'check (num_nonnulls(endpoint_id, lead_source_id) <= 1) not valid'),
      -- a current key has an owner; a reserved one has a time it ends
      ('platform.webhook_key', 'webhook_key_owned_or_ending',
       'check (endpoint_id is not null or lead_source_id is not null or retire_at is not null) not valid'),
      -- a sender proves itself with a shared secret: never a public key
      ('platform.webhook_key', 'webhook_key_lead_source_v1',
       'check (lead_source_id is null or (signature_scheme = ''v1'' and public_key is null)) not valid'),

      -- inbound.hosted_submission: the raw bytes of a delivery, or the answers of a website form
      ('inbound.hosted_submission', 'hosted_submission_raw_body', 'check (octet_length(raw_body) <= 65536)'),
      ('inbound.hosted_submission', 'hosted_submission_one_body', 'check (num_nonnulls(answers, raw_body) = 1)'),
      -- as it came, without a control character; only with raw bytes (05b cleans a content type before the insert)
      ('inbound.hosted_submission', 'hosted_submission_content_type',
       'check (content_type is null or (raw_body is not null and char_length(content_type) between 1 and 255 '
         || 'and content_type !~ ''[\x01-\x1f\x7f-\x9f]''))'),

      -- inbound.form_field_map and inbound.unmapped_answer: a third owner, whose id is the form id
      ('inbound.form_field_map', 'form_field_map_lead_source_fkey',
       'foreign key (tenant_id, lead_source_id) references inbound.lead_source (tenant_id, id)'),
      ('inbound.form_field_map', 'form_field_map_one_owner',
       'check (num_nonnulls(route_id, hosted_form_id, lead_source_id) = 1)'),
      ('inbound.form_field_map', 'form_field_map_lead_source_form',
       'check (lead_source_id is null or form_id = lead_source_id::text)'),
      ('inbound.form_field_map', 'form_field_map_kind_known',
       'check (kind in (''contact'', ''inquiry_field'', ''location'', ''ignore'', ''consent'', ''visit''))'),
      ('inbound.unmapped_answer', 'unmapped_answer_lead_source_fkey',
       'foreign key (tenant_id, lead_source_id) references inbound.lead_source (tenant_id, id)'),
      ('inbound.unmapped_answer', 'unmapped_answer_one_owner',
       'check (num_nonnulls(route_id, hosted_form_id, lead_source_id) = 1)'),
      ('inbound.unmapped_answer', 'unmapped_answer_lead_source_form',
       'check (lead_source_id is null or form_id = lead_source_id::text)')
    ) as w (rel, name, def)
  loop
    if not exists (select 1 from pg_constraint where conname = r.name and conrelid = r.rel::regclass) then
      execute format('alter table %s add constraint %I %s', r.rel, r.name, r.def);
    end if;
  end loop;
end
$m16_05a_checks$;

-- one current key per source (as webhook_key_current per endpoint), and the keys of a source (a small table: built here)
create unique index if not exists webhook_key_lead_source_current on platform.webhook_key (tenant_id, lead_source_id)
  where retire_at is null and lead_source_id is not null;
create index if not exists webhook_key_lead_source on platform.webhook_key (tenant_id, lead_source_id)
  where lead_source_id is not null;
-- the index of inbound.inbox for the lead source (duplicates by body, the foreign key) is built concurrently by 000087
create index if not exists form_field_map_lead_source on inbound.form_field_map (tenant_id, lead_source_id)
  where lead_source_id is not null;
create index if not exists unmapped_answer_lead_source on inbound.unmapped_answer (tenant_id, lead_source_id)
  where lead_source_id is not null;
-- M16-04: the router finds a hosted form by its key alone (the unique index starts with the tenant)
create index if not exists hosted_form_form_key on inbound.hosted_form (form_key);

-- a key is bound to its source; the purge clears a body hash after 24 hours
grant update (lead_source_id) on platform.webhook_key to crm_app;
grant update (body_hash) on inbound.inbox to crm_app;

-- SUPPORTED_SCHEMA {min: 86, latest: 86}: the export reads inbound.lead_source and the new columns of the maps, which schema 85
-- does not have (42P01 on 85). The number is also in src/platform/db/schema-version.ts. 000087 (one statement, no transaction)
-- cannot change it; 000088 moves it to 88.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 86';
