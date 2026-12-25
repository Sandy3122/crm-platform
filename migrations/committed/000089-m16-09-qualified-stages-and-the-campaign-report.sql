--! Previous: sha1:f15c2336132544689ba3db6d1fcf2c3cbd2f12b6
--! Hash: sha1:ff8cf0b48d71ba567b573cf75b95e50b2e66860e
--! Message: M16-09 qualified stages and the campaign report

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-09 part 1 (PADR-012, 034, 052, 101): the campaign report.
--  * inquiry.stage.counts_as_qualified: the business marks which stages count as "qualified" (default: none). A retired
--    stage keeps its mark, so past numbers do not drop when a stage is tidied away. An added column with a constant
--    default changes no row on disk; the NOT NULL is checked against that default only.
--  * platform.rv_inquiry_qualified: the published read view of the leads that are, or ever were, in a marked stage (the
--    current stage, or a move to or from one; a lead's first stage is only on the lead or as from_stage_id of its first move).
--    One row per lead (`union`), so a join to it never counts a lead twice. security_invoker: the row level security of the
--    tables beneath is the caller's. The stage is joined on tenant_id and id.
-- No new table, so no new policy, no erasure change and no deletion grant. No entry in tools/checks/db-catalog.ts: the
-- catalog checks every platform.rv_* view for security_invoker, which this one has.
-- Expand only and re-runnable. Code of schema 85 to 88 never reads the column or the view. Adding the column takes an ACCESS
-- EXCLUSIVE lock on inquiry.stage until the commit (a short one, no rewrite): give up loudly rather than queue.
set local lock_timeout = '5s';

alter table inquiry.stage add column if not exists counts_as_qualified boolean not null default false;
grant update (counts_as_qualified) on inquiry.stage to crm_app;

create or replace view platform.rv_inquiry_qualified with (security_invoker = true) as
select i.tenant_id, i.id as inquiry_id
from inquiry.inquiry i
join inquiry.stage s on s.tenant_id = i.tenant_id and s.id = i.stage_id
where s.counts_as_qualified
union
select c.tenant_id, c.inquiry_id
from inquiry.stage_change c
join inquiry.stage s on s.tenant_id = c.tenant_id and s.id = c.to_stage_id
where s.counts_as_qualified
union
select c.tenant_id, c.inquiry_id
from inquiry.stage_change c
join inquiry.stage s on s.tenant_id = c.tenant_id and s.id = c.from_stage_id
where s.counts_as_qualified;
revoke all on platform.rv_inquiry_qualified from crm_app;
grant select on platform.rv_inquiry_qualified to crm_app;

-- M16-09: the schema this migration leaves behind, the next after 000088 (000086 to 000088 come first). Every write of
-- a stage uses inquiry.stage.counts_as_qualified and the campaign report reads the view, so this build needs schema 89:
-- SUPPORTED_SCHEMA {min: 89, latest: 89}.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 89';
