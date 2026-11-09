--! Previous: sha1:7bea06965336719e7427b7f49ef182d10dca0adc
--! Hash: sha1:72550a8a96a9bf426eb05b814e04ddc73b46175c
--! Message: grants for the erasure role crm_eraser; schema version 20

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-09: grants for the erasure role crm_eraser (PADR-029; owner-approved 2026-11-06). The role is created by the
-- bootstrap (tools/db/bootstrap.ts; on RDS by the infrastructure code), never here. It works under RLS inside one
-- tenant and may only find and delete an erased person's consent records and the contact points nobody uses any
-- more: crm_app may never delete those (consent is append-only, owner decision 05f §7.1 #11). The exact list is
-- checked by tools/checks/db-catalog.ts (ERASER_COLUMNS). No table, column or row changes for the other roles.
do $migration$
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_eraser') then
    raise exception 'role crm_eraser is missing: run "npm run setup:dev" (or the bootstrap) before migrating';
  end if;
  execute format('grant connect on database %I to crm_eraser', current_database());
end
$migration$;

grant usage on schema platform, contact to crm_eraser;
revoke all on platform.erasure_ledger, contact.contact_point_link, contact.consent, contact.contact_point
  from crm_eraser;
-- which records were erased with the person (the work refuses anything not in the ledger)
grant select (entity_type, record_id, related_ids) on platform.erasure_ledger to crm_eraser;
-- whether anyone still uses a contact point
grant select (contact_point_id) on contact.contact_point_link to crm_eraser;
-- the person's consent records, and the records on points that are deleted with them
grant select (id, contact_point_id, contact_id), delete on contact.consent to crm_eraser;
-- the person's own contact points (value deleted with the row)
grant select (id), delete on contact.contact_point to crm_eraser;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 20';
