--! Previous: sha1:1f3e9ed5937164443e71a02bdd8a6920ab8b3c5f
--! Hash: sha1:a7a30b38de103ed16fd6fe175a2a2a8d8e3e4fa8
--! Message: M7-15: attribution and activity-by-origin views, two indexes

-- M7-15 (PADR-052, 034): published read views for the reports that need them, and two indexes the audits asked for.
-- Expand only: two NEW views and two new indexes; no existing view, table or column is touched.
set local lock_timeout = '5s';

-- 1. Ad-level attribution (PADR-052 05d 222-226): the funnel's Inquiry rows with the Meta campaign, ad set, ad and form
-- ids of the Inquiry's first touch. The click id and the lead id are NOT here: they live in
-- inquiry.first_touch_identifier, apart, erasable, never reported. Names are fetched from Meta at read time, never stored.
-- A left join: an Inquiry with no first-touch row still counts (all ad ids null), so the sum over keys equals the funnel.
create or replace view platform.rv_inquiry_attribution with (security_invoker = true) as
select f.tenant_id,
       f.inquiry_id,
       f.location_id,
       f.created_month,
       f.booked_month,
       f.attended_month,
       f.source_category,
       f.attribution_provenance,
       ft.campaign_id,
       ft.adset_id,
       ft.ad_id,
       ft.form_id,
       ft.organic,
       ft.wa_source_type
from platform.rv_funnel_inquiry f
left join inquiry.first_touch ft on ft.tenant_id = f.tenant_id and ft.inquiry_id = f.inquiry_id;
grant select on platform.rv_inquiry_attribution to crm_app;

-- 2. Activity by origin (PADR-052 05d 227-230): what staff did and what integrations and automation did, counted apart.
-- One row per change: a stage change, a Referrer change, a task created. The Location is the Inquiry's (a task without one
-- uses its Inquiry's; a task with neither has no Location and is not counted). Months are in the Location's own time zone.
-- Messages are not here: a message has no origin column.
create or replace view platform.rv_activity_origin with (security_invoker = true) as
select sc.tenant_id,
       sc.inquiry_id,
       i.location_id,
       date_trunc('month', sc.changed_at at time zone loc.time_zone)::date as activity_month,
       sc.origin,
       'stage_change'::text as kind,
       sc.id as source_id
from inquiry.stage_change sc
join inquiry.inquiry i on i.tenant_id = sc.tenant_id and i.id = sc.inquiry_id
join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = i.location_id
union all
select rc.tenant_id,
       rc.inquiry_id,
       i.location_id,
       date_trunc('month', rc.changed_at at time zone loc.time_zone)::date,
       rc.origin,
       'referrer_change'::text,
       rc.id
from inquiry.referrer_change rc
join inquiry.inquiry i on i.tenant_id = rc.tenant_id and i.id = rc.inquiry_id
join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = i.location_id
union all
select t.tenant_id,
       t.inquiry_id,
       coalesce(t.location_id, ti.location_id),
       date_trunc('month', t.created_at at time zone loc.time_zone)::date,
       t.origin,
       'task_created'::text,
       t.id
from task.task t
left join inquiry.inquiry ti on ti.tenant_id = t.tenant_id and ti.id = t.inquiry_id
join platform.location loc on loc.tenant_id = t.tenant_id and loc.id = coalesce(t.location_id, ti.location_id);
grant select on platform.rv_activity_origin to crm_app;

-- 3. Indexes the audits named (M7-11 and M7-06). The workflow report reads a tenant's runs by start time; the queues hub
-- counts a tenant's dead and unknown-outcome work items. Non-concurrent, and acceptable ONLY because nothing is deployed
-- yet (no production environment exists): a plain `create index` takes a SHARE lock, so reads go on but every enqueue,
-- claim and finish on the table waits for the build. workflow_run is an undeployed M6 table (as in 000042); work_item is
-- the core queue every module uses. Rule from here on: once a release is deployed, any index on work_item goes in its own
-- migration with `--! no-transaction` and `create index concurrently`, with a guard that drops an INVALID leftover
-- (`if not exists` silently skips one).
create index if not exists workflow_run_created on platform.workflow_run (tenant_id, created_at);
create index if not exists work_item_dead on platform.work_item (tenant_id, kind)
  where state in ('dead', 'outcome_unknown');

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 43';
