--! Previous: sha1:e94b0f7892ca5748ee1b4048b0c01c2751943757
--! Hash: sha1:86dbe64274fea52169e41e309f696456f8777f55
--! Message: M11-04 usage notices: last_notice_on and the tag-definition read view

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-04 (PADR-022, PADR-082 point 2): the daily 100% usage notice. Expand only: one nullable column on
-- platform.usage_counter (000042), no backfill, no new grant (crm_app already selects, inserts and updates the table).
-- `last_notice_on` is the UTC calendar day of the last 100% notice for this counter (the crossing itself or the daily
-- sweep). The daily work kind sends at most one notice per counter per day: it sets the day in the same transaction that
-- queues the notice, and skips a counter whose day is already today. A null means no 100% notice yet; an older release
-- never reads or writes it. Adding a nullable column with no default is a catalogue-only change (no table rewrite).
-- Re-runnable: graphile-migrate applies current.sql again on every watch.
set local lock_timeout = '5s';
alter table platform.usage_counter add column if not exists last_notice_on date;
comment on column platform.usage_counter.last_notice_on is
  'M11-04/PADR-022: UTC day of the last 100% usage notice for this counter (at most one per day); null = none yet.';

-- M11-04: the Contact tag definitions as a published read view (PADR-034), so the usage answer (GET /v1/usage, platform
-- code) can show the `contact_tag_definitions` cap's current count without reading the Contact module's own table. Ids
-- only: no code, no label. `security_invoker = true`: the caller's rights and row security apply, so a reader sees its
-- own tenant's rows only. Counts every definition, retired ones too, exactly as the cap check counts them
-- (src/modules/contact/tags.ts). Expand only: a new view; repeatable (`create or replace`, revoke then grant).
create or replace view platform.rv_contact_tag_definition with (security_invoker = true) as
select d.tenant_id, d.id
from contact.tag_definition d;
revoke all on platform.rv_contact_tag_definition from crm_app;
grant select on platform.rv_contact_tag_definition to crm_app;

-- M11-04: the schema this migration leaves behind, the next after 000063. SUPPORTED_SCHEMA {min: 64, latest: 64}: the
-- 100% crossing and the daily notice write platform.usage_counter.last_notice_on, so this build fails (42703) on 63.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 64';
