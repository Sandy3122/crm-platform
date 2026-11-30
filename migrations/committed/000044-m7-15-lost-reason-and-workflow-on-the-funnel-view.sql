--! Previous: sha1:a7a30b38de103ed16fd6fe175a2a2a8d8e3e4fa8
--! Hash: sha1:c73b18350b45c691df8fda3ae6d235c61ec90a43
--! Message: M7-15: lost reason and workflow on the funnel view

-- M7-15 (PADR-052, 034): lost reason and automation workflow on the published funnel view.
-- Expand only: three columns APPENDED to platform.rv_funnel_inquiry (same names, types and order for every existing column;
-- create or replace view allows nothing else). Nothing is dropped or renamed, so an older build keeps working.
set local lock_timeout = '5s';

-- lost_reason_key is the tenant's own code for the reason a staff member chose (never the label, never free text);
-- outcome_workflow_id / outcome_workflow_version are the workflow version that closed the Inquiry (ids and a number only).
create or replace view platform.rv_funnel_inquiry with (security_invoker = true) as
select i.tenant_id,
       i.id as inquiry_id,
       i.referrer_id,
       i.patient_kind,
       coalesce(fb.location_id, i.location_id) as location_id,
       date_trunc('month', i.created_at at time zone loc.time_zone)::date as created_month,
       fb.first_booked_at,
       date_trunc('month', fb.first_booked_at at time zone loc.time_zone)::date as booked_month,
       fa.first_attended_at,
       date_trunc('month', fa.first_attended_at at time zone loc.time_zone)::date as attended_month,
       i.location_id as inquiry_location_id,
       i.contact_id,
       i.outcome,
       i.stage_id,
       i.closed_at,
       date_trunc('month', i.closed_at at time zone loc.time_zone)::date as closed_month,
       i.outcome_reason,
       i.outcome_rule_version,
       ft.source_category,
       ft.provenance as attribution_provenance,
       lr.key as lost_reason_key,
       i.outcome_workflow_id,
       i.outcome_workflow_version
from inquiry.inquiry i
left join inquiry.first_touch ft on ft.tenant_id = i.tenant_id and ft.inquiry_id = i.id
left join inquiry.lost_reason lr on lr.tenant_id = i.tenant_id and lr.id = i.lost_reason_id
left join lateral (
  select b.location_id, l.linked_at as first_booked_at
  from inquiry.attendee_link l
  join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
  join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id
  where l.tenant_id = i.tenant_id and l.inquiry_id = i.id
  order by l.linked_at, l.id
  limit 1) fb on true
left join lateral (
  select min(a.attended_at) as first_attended_at
  from inquiry.attendee_link l
  join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
  where l.tenant_id = i.tenant_id and l.inquiry_id = i.id and a.attended_at is not null) fa on true
join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = coalesce(fb.location_id, i.location_id);
grant select on platform.rv_funnel_inquiry to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 44';
