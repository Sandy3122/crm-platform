-- Write the migration here. Expand/contract only (PADR-025).

-- M17-11 review (MEDIUM 1): the database refuses two overlapping bundles for one business, whoever writes them (the API,
-- a second API instance, tools/ops/record-bundle.ts). The overlap check in src/platform/billing/admin.ts reads as the
-- business and the write runs as crm_provisioner (which may not read bundles), so two confirmed entries in two processes at
-- the same moment could both pass the check. An exclusion constraint closes that in one place (btree_gist since 000007).
--
-- Which rows it covers. Corrections are add-only (000065): a correction is a NEW row naming the replaced one in replaces_id,
-- and the replaced row is never updated, so "replaced" is not on the row itself and cannot be in an index predicate. The
-- constraint therefore covers the rows that are not corrections and not void: `replaces_id is null and payment_state <>
-- 'void'`. Two such entries for one business may never overlap. A correction (replaces_id set) is left to the application
-- check, which runs under the per-business queue; two corrections of one row are already refused by
-- tenant_bundle_replaces_once. Known edge: after a correction MOVED a bundle's dates, a new entry over the OLD dates is
-- refused (overlapping_bundle) although the application check would allow it; the operator records it as a correction of
-- the moved bundle instead.
--
-- Expand only: an older release writes the same rows and gets the same refusal its own check gives (409). The table is small
-- (one row per bundle per business); an exclusion constraint cannot be NOT VALID, so existing rows are checked first and
-- the migration stops with a clear message if any overlap. Lock: ACCESS EXCLUSIVE on platform.tenant_bundle while the
-- index builds, bounded by lock_timeout.
do $m1711_bundle_overlap$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if exists (select 1 from pg_catalog.pg_constraint where conname = 'tenant_bundle_no_overlap'
              and conrelid = 'platform.tenant_bundle'::regclass) then return; end if;

  set local lock_timeout = '2s';
  lock table platform.tenant_bundle in share row exclusive mode;
  if exists (
    select 1
      from platform.tenant_bundle a
      join platform.tenant_bundle b
        on b.tenant_id = a.tenant_id and b.id > a.id
       and daterange(a.starts_on, a.ends_on, '[)') && daterange(b.starts_on, b.ends_on, '[)')
     where a.replaces_id is null and a.payment_state <> 'void'
       and b.replaces_id is null and b.payment_state <> 'void'
  ) then
    raise exception 'tenant_bundle has overlapping entries for one business: resolve them before this migration';
  end if;

  alter table platform.tenant_bundle
    add constraint tenant_bundle_no_overlap
    exclude using gist (tenant_id with =, daterange(starts_on, ends_on, '[)') with &&)
    where (replaces_id is null and payment_state <> 'void');
end
$m1711_bundle_overlap$;
