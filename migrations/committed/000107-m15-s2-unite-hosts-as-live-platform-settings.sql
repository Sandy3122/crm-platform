--! Previous: sha1:674ec228664e8db91f44f5c1b3de95f68f01768c
--! Hash: sha1:9248a39b5f741022785d6071a092c6f3a2922254
--! Message: M15-S2 Unite hosts as live platform settings

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-S2 (owner, 2026-12-30: "no setting may ever need a server restart"): the Unite API hosts become platform settings an owner
-- changes in the operator console, read live by the API and the worker (src/platform/settings/unite-hosts.ts). A setting so far
-- held a number only; it may now hold a short text instead (an https origin), in a new nullable column.
--  * platform.platform_setting.value_text: new, nullable. value_int loses its NOT NULL; a check keeps exactly one of the two set,
--    so every existing row (a number, value_text null) already meets it.
--  * the text is an https origin: a host name only, no user, port, path, query or fragment. The code is the judge of which
--    hosts are allowed (Unite's own domains); this check is the floor under it.
-- Expand only: the previous release reads value_int of 'signup_daily_cap' by name and never sees a text row; no row is changed.
-- The build that uses the column still runs on schema 106 (it reads the column inside a try and falls back to the server
-- setting), so SUPPORTED_SCHEMA.min may stay 106 when this is committed; only `latest` moves.
-- Each statement is guarded, so a re-run (graphile-migrate watch) changes nothing. The table is a handful of rows.
set local lock_timeout = '2s';

do $m15_s2$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'platform' and table_name = 'platform_setting' and column_name = 'value_text'
  ) then
    alter table platform.platform_setting add column value_text text;
  end if;

  alter table platform.platform_setting alter column value_int drop not null;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.platform_setting'::regclass and conname = 'platform_setting_one_value'
  ) then
    alter table platform.platform_setting
      add constraint platform_setting_one_value check ((value_int is null) <> (value_text is null)),
      add constraint platform_setting_text_origin check (
        value_text is null
        or (length(value_text) <= 261 and value_text ~ '^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$')
      );
  end if;
end
$m15_s2$ language plpgsql;

comment on column platform.platform_setting.value_text is
  'M15-S2: a text setting (today the Unite API hosts, as an https origin); exactly one of value_int and value_text is set';

-- outside the guard, so a re-run always ends with exactly these rights (000103 granted value_int, changed_at, changed_by)
grant update (value_text) on platform.platform_setting to crm_app;
-- delete: clearing a console value removes its row, so the server or built-in setting is used again (no row = not set)
grant delete on platform.platform_setting to crm_app;

-- ============================================================================================================================
-- Schema 107 (SUPPORTED_SCHEMA { min: 106, latest: 107 }): the Unite host resolver, the settings answer and the unite-hosts route
-- read and write platform.platform_setting.value_text (42703 on 106: the reads fall back to the server or built-in host, a save errors).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 107';
