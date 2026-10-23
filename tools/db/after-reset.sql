-- Runs as the superuser after graphile-migrate resets a development or shadow database.
-- Same extension list and grants as tools/db/bootstrap.ts (PADR-055 C as amended).
create extension if not exists pg_trgm;
create extension if not exists unaccent;
create extension if not exists btree_gin;
create extension if not exists btree_gist;
do $$ begin
  create extension if not exists pgcrypto;
exception when duplicate_function then
  null; -- PG 16: gen_random_uuid built-in conflicts with pgcrypto's version
end $$;

-- PG 16 polyfill: uuidv7() is built into PG 18's pg_catalog; on PG 16 we create it so
-- migrations with search_path = pg_catalog can call it unqualified. Uses only pg_catalog
-- functions (random, md5, decode) so it works even with USAGE revoked on public schema.
do $$ begin
  if current_setting('server_version_num')::int < 180000 then
    execute $fn$
      create or replace function pg_catalog.uuidv7() returns uuid
        language plpgsql volatile as $body$
      declare ts_ms bigint; uuid_bytes bytea; rand bytea;
      begin
        ts_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;
        rand := decode(md5(random()::text || clock_timestamp()::text), 'hex')
             || decode(md5(random()::text || random()::text), 'hex');
        uuid_bytes := decode(lpad(to_hex(ts_ms), 12, '0'), 'hex') || substring(rand from 1 for 10);
        uuid_bytes := set_byte(uuid_bytes, 6, (get_byte(uuid_bytes, 6) & x'0f'::int) | x'70'::int);
        uuid_bytes := set_byte(uuid_bytes, 8, (get_byte(uuid_bytes, 8) & x'3f'::int) | x'80'::int);
        return encode(uuid_bytes, 'hex')::uuid;
      end $body$;
    $fn$;
  end if;
end $$;
revoke all on schema public from public;
do $$ begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to crm_app, crm_dispatcher, crm_router, crm_provisioner', current_database());
end $$;
