-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-DEL1 (PADR-107, amends PADR-029; owner 2026-12-31): a business admin deletes a Location or an automation. Unused: it is
-- erased. Used: the delete answers 409 `in_use` with counts, and "move and delete" moves every current record to a replacement
-- first. History rows are never moved: they keep the old name as a label and their reference becomes NULL. The one helper
-- (src/platform/deletion) sets the history references to NULL and writes the label before the delete. Every foreign key stays
-- NO ACTION, so a reference the helper does not know makes the delete fail (409 `in_use`, kind `other`), never a silent loss.
--  * Labels (nullable text, no backfill): inbound.message_attempt.location_name, platform.booking.location_name (a past booking
--    moved to the replacement keeps the old Location's name), platform.workflow_run.workflow_name.
--  * platform.workflow_run.workflow_id: DROP NOT NULL (a run of a deleted automation keeps its name, not its id).
--  * Grants to crm_app: DELETE on the Location and its settings tables and on platform.workflow; the history columns the helper
--    writes (message_attempt.location_id/location_name); the default Location of a pending Meta page request (a move).
--    DELETE (never UPDATE) on platform.workflow_version: a deleted automation's published versions go with it (owner,
--    2026-12-31; tools/checks/db-catalog.ts lists it as NO_UPDATE).
--  * The change feed's origin list grows by `settings_move` (a move writes feed entries, no business event, no webhook).
--  * (tenant_id, reference) indexes for the counted references that have none.
--  * platform.rv_workflow_run_fact shows workflow_name (appended), so the automation report keeps a deleted automation's name.
-- Expand only and re-runnable. Schema 109 code never reads or writes the new columns; the delete routes ask
-- `platform.schema_version() >= 110` first (deletionReady) and answer 503 below it, so SUPPORTED_SCHEMA.min stays 108.
-- Locks: ADD COLUMN without a default and DROP NOT NULL change the catalogue only; each CHECK is added NOT VALID and validated.
-- The indexes are built here, not concurrently: every deployment holds one small business (as 000109).
set local lock_timeout = '5s';

-- ---- history labels --------------------------------------------------------------------------------------------------------
alter table inbound.message_attempt add column if not exists location_name text;
alter table platform.booking add column if not exists location_name text;
alter table platform.workflow_run add column if not exists workflow_name text;
alter table platform.workflow_run alter column workflow_id drop not null;

do $m15_del_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'message_attempt_location_name_len') then
    alter table inbound.message_attempt add constraint message_attempt_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'booking_location_name_len') then
    alter table platform.booking add constraint booking_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'workflow_run_workflow_name_len') then
    alter table platform.workflow_run add constraint workflow_run_workflow_name_len
      check (length(workflow_name) between 1 and 200) not valid;
  end if;
end
$m15_del_checks$;
alter table inbound.message_attempt validate constraint message_attempt_location_name_len;
alter table platform.booking validate constraint booking_location_name_len;
alter table platform.workflow_run validate constraint workflow_run_workflow_name_len;

-- ---- the change feed's origin: `settings_move` -----------------------------------------------------------------------------
alter table platform.change_entry drop constraint if exists change_entry_origin_check;
alter table platform.change_entry add constraint change_entry_origin_check
  check (origin in ('user', 'integration', 'automation', 'assistant', 'sync', 'system', 'restore', 'migration', 'import',
                    'parameter_change', 'settings_move')) not valid;
alter table platform.change_entry validate constraint change_entry_origin_check;

-- ---- grants ----------------------------------------------------------------------------------------------------------------
grant delete on platform.location, platform.location_locale, inbound.contact_time_window, platform.workflow to crm_app;
grant delete on platform.workflow_version to crm_app;
grant update (location_id, location_name) on inbound.message_attempt to crm_app;
grant update (default_location_id) on inbound.meta_page_request to crm_app;

-- ---- indexes for the counts ------------------------------------------------------------------------------------------------
create index if not exists message_attempt_location_idx
  on inbound.message_attempt (tenant_id, location_id) where location_id is not null;
create index if not exists platform_inquiry_location_idx on platform.inquiry (tenant_id, location_id);
create index if not exists role_assignment_location_idx
  on iam.role_assignment (tenant_id, location_id) where location_id is not null;
create index if not exists unite_window_state_location_idx on platform.unite_window_state (tenant_id, location_id);
create index if not exists meta_page_connection_location_idx
  on inbound.meta_page_connection (tenant_id, default_location_id) where default_location_id is not null;
create index if not exists meta_page_request_location_idx
  on inbound.meta_page_request (tenant_id, default_location_id) where default_location_id is not null;
create index if not exists notification_type_workflow_idx
  on platform.notification_type (tenant_id, workflow_id) where workflow_id is not null;
create index if not exists notification_type_location_location_idx
  on platform.notification_type_location (tenant_id, location_id);
create index if not exists rollup_location_idx on platform.rollup (tenant_id, location_id);
create index if not exists rollup_dirty_location_idx on platform.rollup_dirty (tenant_id, location_id);

-- ---- the automation report keeps a deleted automation's name ---------------------------------------------------------------
create or replace view platform.rv_workflow_run_fact with (security_invoker = true) as
  select tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, origin, chain_depth, state, reason, created_at,
         updated_at, setup_id, workflow_name
    from platform.workflow_run;

-- ============================================================================================================================
-- M15-DEL2 (PADR-107 phase 2): stages, sources, lost reasons, Referrers, products, contact tags, custom fields and options.
-- The same rules as above: labels (nullable text, no backfill), DROP NOT NULL on history references, DELETE grants on the
-- settings tables, column UPDATE grants for exactly the history columns the helper writes, count indexes. Custom fields are
-- never erased (PADR-004: `purged` keeps the key reserved), so platform.field_definition gets no DELETE.
--  * Stage history: inquiry.stage_change.{from_stage_label, to_stage_label, lost_reason_label}; to_stage_id DROP NOT NULL.
--    A finished bulk change keeps the names too (inquiry.bulk_job.{stage_label, lost_reason_label}; stage_id DROP NOT NULL).
--  * Ad results sent keep the stage's name (adresult.ad_result.stage_label).
--  * The first touch keeps the source's name (inquiry.first_touch.source_label). The first touch is written once: a guard
--    trigger lets an update only empty source_id and write the label once, nothing else (crm_app has only those two columns).
--  * A Referrer's history keeps WHO it was, never a name: `contact:<id>` or `company:<id>`, read live
--    (inquiry.referrer_change.{from_referrer_party, to_referrer_party}); erasing that person still removes the name.
--  * A won Deal keeps the product's name (deal.deal.product_name).
--  * Stage-transition reports skip the moves of a settings delete (origin `settings_move`): rv_activity_origin.

-- ---- history labels --------------------------------------------------------------------------------------------------------
alter table inquiry.stage_change add column if not exists from_stage_label text;
alter table inquiry.stage_change add column if not exists to_stage_label text;
alter table inquiry.stage_change add column if not exists lost_reason_label text;
alter table inquiry.stage_change alter column to_stage_id drop not null;
alter table inquiry.bulk_job add column if not exists stage_label text;
alter table inquiry.bulk_job add column if not exists lost_reason_label text;
alter table inquiry.bulk_job alter column stage_id drop not null;
alter table adresult.ad_result add column if not exists stage_label text;
alter table inquiry.first_touch add column if not exists source_label text;
alter table inquiry.referrer_change add column if not exists from_referrer_party text;
alter table inquiry.referrer_change add column if not exists to_referrer_party text;
alter table deal.deal add column if not exists product_name text;

do $m15_del2_checks$
declare
  c record;
begin
  for c in
    select * from (values
      ('inquiry.stage_change', 'stage_change_from_stage_label_len', 'length(from_stage_label) between 1 and 200'),
      ('inquiry.stage_change', 'stage_change_to_stage_label_len', 'length(to_stage_label) between 1 and 200'),
      -- a move never leaves a row with neither the stage nor its name
      ('inquiry.stage_change', 'stage_change_to_stage_known', 'to_stage_id is not null or to_stage_label is not null'),
      ('inquiry.stage_change', 'stage_change_lost_reason_label_len', 'length(lost_reason_label) between 1 and 200'),
      ('inquiry.bulk_job', 'bulk_job_stage_label_len', 'length(stage_label) between 1 and 200'),
      ('inquiry.bulk_job', 'bulk_job_stage_known', 'stage_id is not null or stage_label is not null'),
      ('inquiry.bulk_job', 'bulk_job_lost_reason_label_len', 'length(lost_reason_label) between 1 and 200'),
      ('adresult.ad_result', 'ad_result_stage_label_len', 'length(stage_label) between 1 and 200'),
      ('inquiry.first_touch', 'first_touch_source_label_len', 'length(source_label) between 1 and 200'),
      ('inquiry.referrer_change', 'referrer_change_from_party_form',
       $f$from_referrer_party ~ '^(contact|company):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'$f$),
      ('inquiry.referrer_change', 'referrer_change_to_party_form',
       $f$to_referrer_party ~ '^(contact|company):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'$f$),
      ('deal.deal', 'deal_product_name_len', 'length(product_name) between 1 and 200')
    ) as v(tbl, name, expr)
  loop
    if not exists (select 1 from pg_constraint where conname = c.name and conrelid = c.tbl::regclass) then
      execute format('alter table %s add constraint %I check (%s) not valid', c.tbl, c.name, c.expr);
    end if;
    execute format('alter table %s validate constraint %I', c.tbl, c.name);
  end loop;
end
$m15_del2_checks$;

-- ---- the first touch is written once: only the source reference may be emptied, and its name written once -----------------
create or replace function inquiry.first_touch_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.source_id is not null and new.source_id is distinct from old.source_id then
    raise exception 'a first touch''s source is only ever emptied' using errcode = '23514';
  end if;
  if old.source_label is not null and new.source_label is distinct from old.source_label then
    raise exception 'a first touch keeps the name it was given' using errcode = '23514';
  end if;
  return new;
end
$$;
create or replace trigger first_touch_guard before update on inquiry.first_touch
  for each row execute function inquiry.first_touch_guard();

-- ---- grants ----------------------------------------------------------------------------------------------------------------
grant delete on inquiry.stage, inquiry.source, inquiry.lost_reason, inquiry.referrer, deal.product,
  contact.tag_definition to crm_app;
grant update (from_stage_id, to_stage_id, from_stage_label, to_stage_label, lost_reason_id, lost_reason_label)
  on inquiry.stage_change to crm_app;
grant update (stage_id, stage_label, lost_reason_id, lost_reason_label) on inquiry.bulk_job to crm_app;
grant update (stage_label) on adresult.ad_result to crm_app;
grant update (source_id, source_label) on inquiry.first_touch to crm_app;
grant update (from_referrer_id, to_referrer_id, from_referrer_party, to_referrer_party) on inquiry.referrer_change to crm_app;
grant update (product_name) on deal.deal to crm_app;

-- ---- indexes for the counts ------------------------------------------------------------------------------------------------
create index if not exists bulk_job_stage_idx on inquiry.bulk_job (tenant_id, stage_id) where stage_id is not null;
create index if not exists bulk_job_lost_reason_idx
  on inquiry.bulk_job (tenant_id, lost_reason_id) where lost_reason_id is not null;
create index if not exists platform_inquiry_referrer_idx
  on platform.inquiry (tenant_id, referrer_id) where referrer_id is not null;

-- ---- stage-transition reports skip the moves of a settings delete ---------------------------------------------------------
create or replace view platform.rv_activity_origin with (security_invoker = true) as
  select sc.tenant_id, sc.inquiry_id, i.location_id,
         date_trunc('month', sc.changed_at at time zone loc.time_zone)::date as activity_month,
         sc.origin, 'stage_change'::text as kind, sc.id as source_id
    from inquiry.stage_change sc
    join inquiry.inquiry i on i.tenant_id = sc.tenant_id and i.id = sc.inquiry_id
    join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = i.location_id
   where sc.origin <> 'settings_move'
  union all
  select rc.tenant_id, rc.inquiry_id, i.location_id,
         date_trunc('month', rc.changed_at at time zone loc.time_zone)::date as activity_month,
         rc.origin, 'referrer_change'::text as kind, rc.id as source_id
    from inquiry.referrer_change rc
    join inquiry.inquiry i on i.tenant_id = rc.tenant_id and i.id = rc.inquiry_id
    join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = i.location_id
   where rc.origin <> 'settings_move'
  union all
  select t.tenant_id, t.inquiry_id, coalesce(t.location_id, ti.location_id) as location_id,
         date_trunc('month', t.created_at at time zone loc.time_zone)::date as activity_month,
         t.origin, 'task_created'::text as kind, t.id as source_id
    from task.task t
    left join inquiry.inquiry ti on ti.tenant_id = t.tenant_id and ti.id = t.inquiry_id
    join platform.location loc on loc.tenant_id = t.tenant_id and loc.id = coalesce(t.location_id, ti.location_id);

-- ============================================================================================================================
-- Schema 110 (SUPPORTED_SCHEMA { min: 108, latest: 110 }): the delete routes run only once `platform.schema_version() >= 110`.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 110';
