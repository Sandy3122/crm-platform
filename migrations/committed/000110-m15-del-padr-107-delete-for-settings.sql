--! Previous: sha1:8b2aa39b2e4035969d19a988be15cb2dc7aa2399
--! Hash: sha1:8c1d46cca1e543f13fccc5cd06d79b28780ee439
--! Message: m15-del padr-107 delete for settings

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
-- Locks: ADD COLUMN without a default and DROP NOT NULL change the catalogue only. Each new CHECK is added NOT VALID and then
-- validated in this same transaction, so its full lock is held until the commit: that is fine at one small business per
-- deployment (as 000109), it does not shorten anything.
-- The indexes are built here, not concurrently: every deployment holds one small business (as 000109).
set local lock_timeout = '5s';

-- ---- history labels --------------------------------------------------------------------------------------------------------
alter table inbound.message_attempt add column if not exists location_name text;
alter table platform.booking add column if not exists location_name text;
alter table platform.workflow_run add column if not exists workflow_name text;
alter table platform.workflow_run alter column workflow_id drop not null;

do $m15_del_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'message_attempt_location_name_len'
                                               and conrelid = 'inbound.message_attempt'::regclass) then
    alter table inbound.message_attempt add constraint message_attempt_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'booking_location_name_len'
                                               and conrelid = 'platform.booking'::regclass) then
    alter table platform.booking add constraint booking_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'workflow_run_workflow_name_len'
                                               and conrelid = 'platform.workflow_run'::regclass) then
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
-- left NOT VALID on purpose: it allows more than the validated check it replaces, so every existing row already meets it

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
  -- an emptied source keeps its name (M15-DEL3 review): never a first touch with neither
  if new.source_id is null and old.source_id is not null and new.source_label is null then
    raise exception 'an emptied first-touch source keeps its name' using errcode = '23514';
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
-- M15-DEL3 (PADR-107 phase 3): booking services, booking resources and resource types; custom roles; invite cancel; and the
-- migration review of phases 1 and 2 (2026-12-31).
--  * A past or cancelled booking of a deleted service moves to the replacement and keeps the old service's name
--    (platform.booking.service_name), as a past booking of a deleted Location keeps its name. The service reference is never
--    emptied, so it keeps its NOT NULL. A booking resource is never erased while any booking or slot hold names it: their slot
--    records (platform.resource_occupancy) are the double-booking guard, which the application never moves or deletes (A8).
--  * DELETE for crm_app on platform.booking_service, platform.bookable_resource (resource_type has it since M2) and
--    iam.membership_invite (a cancelled invite is erased; the address is not on it: it is on the sign-in identity).
--  * One guard for every history reference the delete writes (review M3): a history id may only become NULL; a kept name or
--    flag is written once, only while its reference is emptied. Where the reference is a current record's (a booking, a
--    Deal, an ad result: mode `move`), the id may change, and the kept name is still written once, only with the move.
--  * A deleted stage's "counts as qualified" is kept on its history rows (inquiry.stage_change.{from,to}_stage_qualified) and
--    read by platform.rv_inquiry_qualified, so past campaign figures do not change (review M4).
--  * A restore of a history row whose reference was emptied on a database where its kept name is not exported yet (the export
--    names its columns and min is 108) gets a fallback name instead of failing its check (review H2).
--  * A finished Facebook page connect request may change its default Location only (review H1): a Location move re-points it.
--  * platform.workflow_run: a run always keeps its automation or its name (review L6).

-- ---- labels and flags ------------------------------------------------------------------------------------------------------
alter table platform.booking add column if not exists service_name text;
alter table inquiry.stage_change add column if not exists from_stage_qualified boolean;
alter table inquiry.stage_change add column if not exists to_stage_qualified boolean;

do $m15_del3_checks$
declare
  c record;
begin
  for c in
    select * from (values
      ('platform.booking', 'booking_service_name_len', 'length(service_name) between 1 and 200'),
      ('platform.workflow_run', 'workflow_run_workflow_known', 'workflow_id is not null or workflow_name is not null')
    ) as v(tbl, name, expr)
  loop
    if not exists (select 1 from pg_constraint where conname = c.name and conrelid = c.tbl::regclass) then
      execute format('alter table %s add constraint %I check (%s) not valid', c.tbl, c.name, c.expr);
    end if;
    execute format('alter table %s validate constraint %I', c.tbl, c.name);
  end loop;
end
$m15_del3_checks$;

-- ---- grants ----------------------------------------------------------------------------------------------------------------
grant delete on platform.booking_service, platform.bookable_resource, iam.membership_invite to crm_app;
grant update (service_name) on platform.booking to crm_app;
grant update (from_stage_qualified, to_stage_qualified) on inquiry.stage_change to crm_app;

-- ---- indexes for the counts ------------------------------------------------------------------------------------------------
create index if not exists booking_resource_resource_idx on platform.booking_resource (tenant_id, resource_id);

-- ---- history references: emptied only, the kept name written once ---------------------------------------------------------
-- Arguments: the mode (`history`: the id may only become NULL; `move`: the id may change), then one `id:kept:kept...` entry per
-- reference. A kept column may change only from NULL, and only in the update that empties (history) or changes (move) its id.
create or replace function platform.history_ref_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  n jsonb := to_jsonb(new);
  o jsonb := to_jsonb(old);
  parts text[];
  ref text;
  kept text;
  changed boolean;
  emptied boolean;
begin
  for i in 1 .. tg_nargs - 1 loop
    parts := string_to_array(tg_argv[i], ':');
    ref := parts[1];
    changed := (n -> ref) is distinct from (o -> ref);
    emptied := changed and (n ->> ref) is null;
    if tg_argv[0] = 'history' and changed and not emptied then
      raise exception 'a history reference is only ever emptied' using errcode = '23514';
    end if;
    for j in 2 .. coalesce(array_length(parts, 1), 1) loop
      kept := parts[j];
      if (n -> kept) is distinct from (o -> kept)
         and not ((o ->> kept) is null and (case when tg_argv[0] = 'history' then emptied else changed end)) then
        raise exception 'a kept name is written once, with its reference' using errcode = '23514';
      end if;
    end loop;
  end loop;
  return new;
end
$$;

create or replace trigger history_ref_guard
  before update of from_stage_id, from_stage_label, from_stage_qualified, to_stage_id, to_stage_label, to_stage_qualified,
                   lost_reason_id, lost_reason_label on inquiry.stage_change
  for each row execute function platform.history_ref_guard('history', 'from_stage_id:from_stage_label:from_stage_qualified',
    'to_stage_id:to_stage_label:to_stage_qualified', 'lost_reason_id:lost_reason_label');
create or replace trigger history_ref_guard
  before update of from_referrer_id, from_referrer_party, to_referrer_id, to_referrer_party on inquiry.referrer_change
  for each row execute function platform.history_ref_guard('history', 'from_referrer_id:from_referrer_party',
    'to_referrer_id:to_referrer_party');
create or replace trigger history_ref_guard
  before update of stage_id, stage_label, lost_reason_id, lost_reason_label on inquiry.bulk_job
  for each row execute function platform.history_ref_guard('history', 'stage_id:stage_label', 'lost_reason_id:lost_reason_label');
create or replace trigger history_ref_guard
  before update of location_id, location_name on inbound.message_attempt
  for each row execute function platform.history_ref_guard('history', 'location_id:location_name');
create or replace trigger history_ref_guard
  before update of location_id, location_name, service_id, service_name on platform.booking
  for each row execute function platform.history_ref_guard('move', 'location_id:location_name', 'service_id:service_name');
create or replace trigger history_ref_guard
  before update of product_id, product_name on deal.deal
  for each row execute function platform.history_ref_guard('move', 'product_id:product_name');
create or replace trigger history_ref_guard
  before update of stage_id, stage_label on adresult.ad_result
  for each row execute function platform.history_ref_guard('move', 'stage_id:stage_label');

-- ---- a restored history row keeps a name ----------------------------------------------------------------------------------
-- Arguments: the reference column, its kept-name column, the name. Only when both are empty (a restore from an export that does
-- not carry kept names yet); a row written by the application always has one of them.
create or replace function platform.history_label_fallback() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if (to_jsonb(new) ->> tg_argv[0]) is null and (to_jsonb(new) ->> tg_argv[1]) is null then
    new := jsonb_populate_record(new, jsonb_build_object(tg_argv[1], tg_argv[2]));
  end if;
  return new;
end
$$;
create or replace trigger history_label_fallback before insert on inquiry.stage_change
  for each row execute function platform.history_label_fallback('to_stage_id', 'to_stage_label', '(deleted stage)');
create or replace trigger history_label_fallback before insert on inquiry.bulk_job
  for each row execute function platform.history_label_fallback('stage_id', 'stage_label', '(deleted stage)');
create or replace trigger history_label_fallback before insert on platform.workflow_run
  for each row execute function platform.history_label_fallback('workflow_id', 'workflow_name', '(deleted automation)');

-- ---- past campaign figures keep a deleted stage's "counts as qualified" -----------------------------------------------------
create or replace view platform.rv_inquiry_qualified with (security_invoker = true) as
  select i.tenant_id, i.id as inquiry_id
    from inquiry.inquiry i
    join inquiry.stage s on s.tenant_id = i.tenant_id and s.id = i.stage_id
   where s.counts_as_qualified
  union
  select c.tenant_id, c.inquiry_id
    from inquiry.stage_change c
    left join inquiry.stage s on s.tenant_id = c.tenant_id and s.id = c.to_stage_id
   where coalesce(s.counts_as_qualified, c.to_stage_qualified, false)
  union
  select c.tenant_id, c.inquiry_id
    from inquiry.stage_change c
    left join inquiry.stage s on s.tenant_id = c.tenant_id and s.id = c.from_stage_id
   where coalesce(s.counts_as_qualified, c.from_stage_qualified, false);

-- ---- a finished Facebook page connect request: only its default Location may change (a Location move) ----------------------
create or replace function inbound.meta_page_request_guard() returns trigger
  language plpgsql as $$
begin
  if old.status <> 'pending' then
    if (to_jsonb(new) - 'default_location_id') is distinct from (to_jsonb(old) - 'default_location_id') then
      raise exception 'an ended request cannot be changed' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.secret_ref is distinct from old.secret_ref and new.secret_ref is not null then
    raise exception 'a request''s secret reference can only be cleared' using errcode = '23514';
  end if;
  if new.connection_id is distinct from old.connection_id and old.connection_id is not null then
    raise exception 'a request''s connection cannot be changed' using errcode = '23514';
  end if;
  if new.work_item_id is distinct from old.work_item_id and old.work_item_id is not null then
    raise exception 'a request''s work item cannot be changed' using errcode = '23514';
  end if;
  return new;
end
$$;

-- ============================================================================================================================
-- Schema 110 (SUPPORTED_SCHEMA { min: 108, latest: 110 }): the delete routes run only once `platform.schema_version() >= 110`.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 110';
