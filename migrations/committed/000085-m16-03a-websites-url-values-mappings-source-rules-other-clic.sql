--! Previous: sha1:cfcd440c85212bd845c82d21a140260cb2c1770f
--! Hash: sha1:254ade335f5105ba1b12bbd06b176d9afe3025cd
--! Message: M16-03a websites, URL values, mappings, source rules, other click ids

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-03a part 1 (PADR-017, 018, 037, 051, 101): what a business keeps of a visit, and the click ids of other platforms.
--  * inbound.website: a business's website for the tracking script (M16-04), found by its public key. No tenant is in the
--    script's request, so the router reads five columns of it (policy router_read, as inbound.hosted_form in 000040; the
--    entry in tools/checks/db-catalog.ts is made under the owner's M16 instruction of 2026-12-24).
--  * inquiry.url_value: the URL value names the business keeps or ignores, keyed by NAME (so a mapping still finds its value
--    after a move). Starting rows are `standard`. Never deleted by the application: "ignored" is the way out.
--  * inquiry.url_name_seen: names that came with a lead and are not chosen yet: the name only, never its content.
--  * inquiry.url_value_map: a kept value mapped to an option of a choice field (read at intake from part 2).
--  * inquiry.source_rule: a kept value that sets a website lead's source category when it is created (part 2).
--  * inquiry.touch_click_id: click ids of other platforms a business keeps (msclkid and ten more). Apart from touch_value,
--    which reports and answers read, so they never show one. Deleted 90 days after the click (index on clicked_at) and
--    erased with the person.
--  * inquiry.touch_value: may not hold one of those eleven names either (NOT VALID, then VALIDATE).
-- The eleven names are one list in the code (src/modules/inquiry/visit.ts, OTHER_CLICK_IDS); a test compares both checks
-- with it. Expand only and re-runnable. Code of schema 83 and 84 never reads or writes these tables. The new foreign keys lock
-- inquiry.inquiry, platform.field_definition and the new tables until the commit: give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_03a$
begin
  if to_regclass('inbound.website') is not null then
    return;
  end if;

  create table inbound.website (
    tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id               uuid not null default uuidv7(),
    name             text not null check (char_length(name) between 1 and 120),
    public_key       text not null check (public_key ~ '^[A-Za-z0-9_-]{32}$'),
    -- as inbound.hosted_form: at least one, never empty, `*` or `null` (that would accept every website); at most 20
    allowed_origins  text[] not null check (
      cardinality(allowed_origins) between 1 and 20
      and array_position(allowed_origins, null) is null
      and not allowed_origins && array['', '*', 'null']
    ),
    -- whether the script waits for the visitor's cookie consent (the default starts at once)
    consent_mode     text not null default 'immediate' check (consent_mode in ('immediate', 'wait')),
    status           text not null default 'active' check (status in ('active', 'paused')),
    last_seen_at     timestamptz,
    version          integer not null default 1 check (version >= 1),
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, public_key)
  );
  call platform.protect_tenant_table('inbound.website');
  -- the router finds a website by its key alone (no tenant in the request); the key is random, so a plain index
  create index website_public_key on inbound.website (public_key);

  create table inquiry.url_value (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    name        text not null check (name ~ '^[a-z][a-z0-9_]{0,63}$'),
    label       text check (char_length(label) between 1 and 120),
    state       text not null check (state in ('kept', 'ignored')),
    standard    boolean not null default false,
    version     integer not null default 1 check (version >= 1),
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    primary key (tenant_id, name)
  );
  call platform.protect_tenant_table('inquiry.url_value');

  create table inquiry.url_name_seen (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    name           text not null check (name ~ '^[a-z][a-z0-9_]{0,63}$'),
    first_seen_at  timestamptz not null,
    last_seen_at   timestamptz not null,
    primary key (tenant_id, name)
  );
  call platform.protect_tenant_table('inquiry.url_name_seen');

  create table inquiry.url_value_map (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    url_name        text not null,
    field_id        uuid not null,
    option_id       text not null check (char_length(option_id) between 1 and 100),
    match           text not null check (match in ('exact', 'starts_with')),
    pattern         text not null check (char_length(pattern) between 1 and 500 and pattern !~ '[\x01-\x1f\x7f-\x9f]'),
    case_sensitive  boolean not null default false,
    position        integer not null check (position >= 0),
    version         integer not null default 1 check (version >= 1),
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, url_name) references inquiry.url_value (tenant_id, name),
    foreign key (tenant_id, field_id) references platform.field_definition (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.url_value_map');
  create index url_value_map_name on inquiry.url_value_map (tenant_id, url_name);
  create index url_value_map_field on inquiry.url_value_map (tenant_id, field_id);

  create table inquiry.source_rule (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    url_name        text not null,
    match           text not null check (match in ('present', 'exact', 'starts_with')),
    pattern         text check (char_length(pattern) between 1 and 500 and pattern !~ '[\x01-\x1f\x7f-\x9f]'),
    case_sensitive  boolean not null default false,
    -- the categories of inquiry.first_touch (000023), without `unknown`
    category        text not null check (category in ('meta_ads', 'whatsapp_ad', 'google_ads', 'website', 'referral',
                                                      'walk_in', 'phone', 'organic_social', 'other')),
    position        integer not null check (position >= 0),
    standard        boolean not null default false,
    version         integer not null default 1 check (version >= 1),
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, url_name) references inquiry.url_value (tenant_id, name),
    constraint source_rule_pattern_only_when_matched check ((pattern is null) = (match = 'present'))
  );
  call platform.protect_tenant_table('inquiry.source_rule');
  create index source_rule_name on inquiry.source_rule (tenant_id, url_name);

  create table inquiry.touch_click_id (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inquiry_id  uuid not null,
    name        text not null check (name in ('msclkid', 'ttclid', 'twclid', 'li_fat_id', 'dclid', 'yclid', 'srsltid',
                                              'epik', 'sccid', 'irclickid', 'rdt_cid')),
    -- stored exactly as it came: only the length and no control character
    value       text not null check (char_length(value) between 1 and 500 and value !~ '[\x01-\x1f\x7f-\x9f]'),
    clicked_at  timestamptz not null,
    primary key (tenant_id, inquiry_id, name),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.touch_click_id');
  -- the 90-day deletion (kind inquiry.purge_click_ids)
  create index touch_click_id_clicked on inquiry.touch_click_id (tenant_id, clicked_at);
end
$m16_03a$;

revoke all on inbound.website, inquiry.url_value, inquiry.url_name_seen, inquiry.url_value_map, inquiry.source_rule,
  inquiry.touch_click_id from crm_app;
grant select, insert on inbound.website to crm_app;
grant update (name, allowed_origins, consent_mode, status, last_seen_at, version, updated_at) on inbound.website to crm_app;
-- a chosen name is never deleted: "ignored" is the way out, so mappings and rules keep their value
grant select, insert on inquiry.url_value to crm_app;
grant update (label, state, version, updated_at) on inquiry.url_value to crm_app;
grant select, insert, delete on inquiry.url_name_seen to crm_app;
grant update (last_seen_at) on inquiry.url_name_seen to crm_app;
grant select, insert, delete on inquiry.url_value_map to crm_app;
-- a map and a rule stay on their URL value (another value is another row); a rule stays standard or not
grant update (field_id, option_id, match, pattern, case_sensitive, position, version, updated_at)
  on inquiry.url_value_map to crm_app;
grant select, insert, delete on inquiry.source_rule to crm_app;
grant update (match, pattern, case_sensitive, category, position, version, updated_at)
  on inquiry.source_rule to crm_app;
grant select, insert, delete on inquiry.touch_click_id to crm_app;

-- the router reads a website by its key: identifiers and origins only, never a name or a setting (as 000040 for hosted forms)
do $m16_03a_router$
begin
  if not exists (select 1 from pg_policies where schemaname = 'inbound' and tablename = 'website'
                 and policyname = 'router_read') then
    create policy router_read on inbound.website for select to crm_router using (true);
  end if;
end
$m16_03a_router$;
grant select (id, tenant_id, public_key, status, allowed_origins) on inbound.website to crm_router;

do $m16_03a_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'touch_value_no_other_click_id'
                  and conrelid = 'inquiry.touch_value'::regclass) then
    alter table inquiry.touch_value add constraint touch_value_no_other_click_id
      check (name not in ('msclkid', 'ttclid', 'twclid', 'li_fat_id', 'dclid', 'yclid', 'srsltid', 'epik', 'sccid',
                          'irclickid', 'rdt_cid')) not valid;
  end if;
end
$m16_03a_checks$;
-- VALIDATE reads the whole table while the ACCESS EXCLUSIVE lock the ADD took is still held (one transaction): about 10 s for
-- 6 million values, so writes of URL values wait that long. Free while the table is empty: nothing fills it before a website
-- sends visits (M16-04); no released code writes such a name.
alter table inquiry.touch_value validate constraint touch_value_no_other_click_id;

-- SUPPORTED_SCHEMA {min: 85, latest: 85}: the worker arms the set-up of these tables and the click-id deletion reads
-- inquiry.touch_click_id, which schema 84 does not have (42P01 on 84). The number is also in src/platform/db/schema-version.ts.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 85';
