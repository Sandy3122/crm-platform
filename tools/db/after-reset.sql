-- Runs as the superuser after graphile-migrate resets a development or shadow database.
-- Same extension list and grants as tools/db/bootstrap.ts (PADR-055 C as amended).
-- PostgreSQL 18 only (05f §7.1 #16): uuidv7() is built into its pg_catalog, so no stand-in exists.
do $$ begin
  if current_setting('server_version_num')::int < 180000 then
    raise exception 'this project needs PostgreSQL 18 or later (found %)', current_setting('server_version');
  end if;
end $$;
-- graphile-migrate runs this with search_path = pg_catalog, where pgcrypto's gen_random_uuid() collides with the
-- PostgreSQL 18 built-in. Install the extensions with the default search path, as bootstrap.ts does.
set search_path = public;
create extension if not exists pg_trgm;
create extension if not exists unaccent;
create extension if not exists btree_gin;
create extension if not exists btree_gist;
create extension if not exists pgcrypto;

revoke all on schema public from public;
do $$ begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to crm_app, crm_dispatcher, crm_router, crm_provisioner, crm_connector', current_database());
end $$;
