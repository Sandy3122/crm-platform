-- 000035 (in progress; M3-07 and M3-08). Expand only; guarded so it can run again.
set local lock_timeout = '5s';

-- M3-07: an appointment that Unite moves to another doctor moves its booking's resource. Until now a booking's
-- resource link was insert-only (a Scheduling booking changes resource only by cancel and book again, because the
-- double-booking constraint lives on the occupancy rows that hang on the link). An EXTERNAL booking has no
-- occupancy rows, so its link may move; the guard below makes that the only case: a link with occupancy rows can
-- never be moved, whoever asks.
grant update (resource_id) on platform.booking_resource to crm_app;

create or replace function platform.booking_resource_move_guard() returns trigger
  language plpgsql
  as $$
begin
  if exists (select 1 from platform.resource_occupancy o where o.booking_resource_id = old.id) then
    raise exception 'a booking resource that holds occupancy rows cannot be moved: cancel and book again'
      using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists booking_resource_move_guard on platform.booking_resource;
create trigger booking_resource_move_guard before update of resource_id on platform.booking_resource
  for each row execute function platform.booking_resource_move_guard();

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 35';
