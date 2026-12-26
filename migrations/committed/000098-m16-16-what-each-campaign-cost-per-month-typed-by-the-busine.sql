--! Previous: sha1:f5ee8b88076cbb59735e1a5f37a94cac2c4a2c0e
--! Hash: sha1:3ba1a26f50f0b7aa4e6c4e44a9f5fadc12467f09
--! Message: m16-16 what each campaign cost per month typed by the business

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-16 (PADR-012, 052, 101; outline .local/m16-plans/m16-16-outline.md): what an ad campaign cost, TYPED by the business. No
-- connection to Google or Meta reads or writes it. One new tenant table; nothing existing changes its meaning.
--  * inquiry.campaign_cost: one amount per option of the campaign report's grouping field (`field_id`, `option_id`, the ids the
--    report's rows carry), per whole month (`month`, a first-of-month date: the report counts leads by whole months), per
--    currency (`currency`, ISO 4217; never converted), in whole minor units (`amount_minor`, never a float). No row means "no
--    cost typed", which the screen shows as a dash, never as 0. Business-wide: no Location. No free text, no personal data.
--    The field is joined with the tenant (a composite foreign key). An archived field or a retired option keeps its rows: field
--    definitions are never deleted by the application and option ids are never reused, so no typed amount is lost when the
--    field changes; the routes mark a row whose field or option is no longer offered.
-- Rights: crm_app reads, inserts and deletes rows, and updates the amount and its bookkeeping only (never the field, the option,
-- the month or the currency: another of those is another row). Offboarding deletes through crm_deleter (protect_tenant_table).
-- Expand only and re-runnable. Code of schema 97 never reads the new table. CREATE TABLE with its foreign keys takes a SHARE ROW
-- EXCLUSIVE lock on platform.tenant and platform.field_definition for moments. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_16$
begin
  if to_regclass('inquiry.campaign_cost') is not null then
    return;
  end if;

  create table inquiry.campaign_cost (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    field_id      uuid not null,
    option_id     text not null check (char_length(option_id) between 1 and 100 and option_id = btrim(option_id) and option_id !~ '[[:cntrl:]]'),
    month         date not null,
    currency      text not null,
    amount_minor  bigint not null,
    version       integer not null default 1 check (version >= 1),
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    updated_by    uuid,
    primary key (tenant_id, id),
    foreign key (tenant_id, field_id) references platform.field_definition (tenant_id, id),
    constraint campaign_cost_one_amount unique (tenant_id, field_id, option_id, month, currency),
    constraint campaign_cost_whole_month check (extract(day from month) = 1),
    constraint campaign_cost_currency_code check (currency ~ '^[A-Z]{3}$'),
    -- 0 is a typed zero; the upper bound keeps every sum of a year's months an exact integer in JavaScript (below 2^53)
    constraint campaign_cost_amount_range check (amount_minor between 0 and 100000000000000)
  );
  call platform.protect_tenant_table('inquiry.campaign_cost');
end
$m16_16$;

revoke all on inquiry.campaign_cost from crm_app;
grant select, insert, delete on inquiry.campaign_cost to crm_app;
grant update (amount_minor, version, updated_at, updated_by) on inquiry.campaign_cost to crm_app;

-- SUPPORTED_SCHEMA {min: 98, latest: 98}: the new routes, the export, the restore and the move read the table, which schema 97
-- does not have (42P01 on 97); code of schema 97 keeps working on 98 (it never names the table).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 98';
