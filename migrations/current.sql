-- M9-04 (test-writer minimal version; backend-builder to review: grants, schema_version bump, lock_timeout).
-- booking_attendee.rebooked_attendee_id: the seat that replaced this one (A4 gap i). Same tenant by the composite FK.
alter table platform.booking_attendee add column if not exists rebooked_attendee_id uuid;
do $m904$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if not exists (select 1 from pg_constraint where conrelid = 'platform.booking_attendee'::regclass
                  and conname = 'booking_attendee_rebooked_fk') then
    alter table platform.booking_attendee add constraint booking_attendee_rebooked_fk
      foreign key (tenant_id, rebooked_attendee_id) references platform.booking_attendee (tenant_id, id) not valid;
    alter table platform.booking_attendee validate constraint booking_attendee_rebooked_fk;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'platform.booking_attendee'::regclass
                  and conname = 'booking_attendee_rebooked_not_self') then
    alter table platform.booking_attendee add constraint booking_attendee_rebooked_not_self
      check (rebooked_attendee_id is distinct from id);
  end if;
end
$m904$;
create index if not exists booking_attendee_rebooked_idx on platform.booking_attendee (tenant_id, rebooked_attendee_id)
  where rebooked_attendee_id is not null;
