-- Runs as the superuser after graphile-migrate resets a development or shadow database.
-- Same extension list and grants as tools/db/bootstrap.ts (PADR-055 C as amended).
create extension if not exists pg_trgm;
create extension if not exists unaccent;
create extension if not exists btree_gin;
create extension if not exists btree_gist;
revoke all on schema public from public;
do $$ begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to crm_app, crm_dispatcher, crm_router, crm_provisioner', current_database());
end $$;
