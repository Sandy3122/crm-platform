--! Previous: sha1:7b38208eea021987e469ac77987ba71195bbd1d1
--! Hash: sha1:88771d1b2e5ad43f3f740e1cbd3e33bf75766b4d
--! Message: unite sync schedule per connection: mode, times, days, last manual sync

-- M3-19 (PADR-046 amendment, PROPOSED): the Unite sync schedule is chosen per connection by an administrator of the tenant,
-- not fixed for everybody. Expand only (PADR-025): new columns with defaults that keep today's behaviour.
--
--   sync_mode            continuous (the default: the fixed windows of PADR-046, every few minutes), scheduled (at the set
--                        times of day, on the set weekdays, in each Location's own time zone) or manual (only when someone
--                        presses "Sync now").
--   sync_times           the times of day for scheduled mode, text 'HH:MM' (24 hours), at most 8, each exactly five characters.
--   sync_days            the ISO weekdays (1 = Monday ... 7 = Sunday) for scheduled mode.
--   last_manual_sync_at  when "Sync now" was last pressed (it is limited to once in five minutes).
--
-- The table is small (a few rows per tenant): the checks scan it in milliseconds. A build that has not been replaced yet
-- ignores these columns and keeps polling every few minutes (release note: replace every copy before choosing a schedule).
set local lock_timeout = '5s';

alter table platform.unite_connection
  add column if not exists sync_mode text not null default 'continuous',
  add column if not exists sync_times text[] not null default '{}',
  add column if not exists sync_days smallint[] not null default '{1,2,3,4,5,6,7}',
  add column if not exists last_manual_sync_at timestamptz;

do $constraints$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'platform.unite_connection'::regclass and conname = 'unite_connection_sync_mode_valid') then
    alter table platform.unite_connection
      add constraint unite_connection_sync_mode_valid check (sync_mode in ('continuous', 'scheduled', 'manual'));
  end if;

  -- every element is a real 'HH:MM' (a NULL element becomes '*' and fails the pattern; an element holding a comma changes
  -- the total length and fails the length rule, so two times cannot hide in one element)
  if not exists (select 1 from pg_constraint
                  where conrelid = 'platform.unite_connection'::regclass and conname = 'unite_connection_sync_times_valid') then
    alter table platform.unite_connection
      add constraint unite_connection_sync_times_valid check (
        cardinality(sync_times) <= 8
        and (cardinality(sync_times) = 0
             or (array_to_string(sync_times, ',', '*')
                   ~ '^([01][0-9]|2[0-3]):[0-5][0-9](,([01][0-9]|2[0-3]):[0-5][0-9])*$'
                 and length(array_to_string(sync_times, ',', '*')) = 6 * cardinality(sync_times) - 1)));
  end if;

  if not exists (select 1 from pg_constraint
                  where conrelid = 'platform.unite_connection'::regclass and conname = 'unite_connection_sync_days_valid') then
    alter table platform.unite_connection
      add constraint unite_connection_sync_days_valid check (
        cardinality(sync_days) <= 7
        and sync_days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
        and array_position(sync_days, null) is null);
  end if;

  -- a scheduled connection has at least one time and one weekday
  if not exists (select 1 from pg_constraint
                  where conrelid = 'platform.unite_connection'::regclass and conname = 'unite_connection_scheduled_has_times') then
    alter table platform.unite_connection
      add constraint unite_connection_scheduled_has_times
      check (sync_mode <> 'scheduled' or (cardinality(sync_times) >= 1 and cardinality(sync_days) >= 1));
  end if;
end
$constraints$;

grant update (sync_mode, sync_times, sync_days, last_manual_sync_at) on platform.unite_connection to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 36';
