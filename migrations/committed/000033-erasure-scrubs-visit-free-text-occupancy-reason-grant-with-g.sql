--! Previous: sha1:c810f53403a6eba266a908097b1457431739b397
--! Hash: sha1:37828efae85db7a6cfe488f00888451933b1aece
--! Message: erasure scrubs visit free text: occupancy reason grant with guard trigger

-- Write the migration here. Expand/contract only (PADR-025).

-- M2 audit F2: erasing a Contact also scrubs the free text staff typed about their visits. Expand only: one column
-- grant and the guard trigger that limits it; no table or column changes. Running it again is harmless.
set local lock_timeout = '5s';

-- 1. platform.resource_occupancy.overbook_reason: 000007 left crm_app able to update only `occupied` and `active`, so a
--    bug elsewhere cannot move a row or flip the overbooked flag. The reason is staff-entered free text and can name the
--    person; when every attendee of the booking is an erased Contact, the erasure hook replaces it with the fixed marker
--    'erased' (the same marker as the break-glass note). `overbooked` stays as it is and stays immutable, so the CHECK
--    overbooked = (overbook_reason is not null) still holds. booking.cancel_reason and
--    booking_attendee.overbook_reason need no new grant (crm_app already updates those tables).
grant update (overbook_reason) on platform.resource_occupancy to crm_app;

-- 2. Defense in depth inside the grant (migration-reviewer finding, 000026 message_stub_guard style): the column grant
--    exists only so the erasure hook can put the marker in, so the database enforces that the reason is either left as
--    it is or replaced by 'erased', never rewritten to other text (000007 meant it to be fixed at insert). A row
--    without a reason stays without one (the CHECK on `overbooked` refuses it too). Repeatable as written.
create or replace function platform.resource_occupancy_reason_guard() returns trigger
  language plpgsql as $$
begin
  if new.overbook_reason is distinct from old.overbook_reason
     and (old.overbook_reason is null or new.overbook_reason is distinct from 'erased') then
    raise exception 'an overbook reason is only ever replaced by the erasure marker' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists resource_occupancy_reason_guard on platform.resource_occupancy;
create trigger resource_occupancy_reason_guard before update of overbook_reason on platform.resource_occupancy
  for each row execute function platform.resource_occupancy_reason_guard();

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 33';
