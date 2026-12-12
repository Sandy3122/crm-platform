--! Previous: sha1:ceb35e591621b2054a43d3289ec417525af781c7
--! Hash: sha1:d76447782a475d1224e7c5813449cd9c6ef07214
--! Message: M9-04: booking_attendee.rebooked_attendee_id with a same-tenant key, no-self check and index; schema 55

-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-04: attendee-level `rebooked` for one seat of a group session (A4 gap (i), PADR-051, owner decision 3).
-- booking_attendee.rebooked_attendee_id: on a seat that was given up, the seat the same person took instead. Set only
-- by the staff link route (PATCH /v1/bookings/{id}/attendees/{attendeeId}), which also stamps the seat's
-- cancel_reason_code `rebooked`; the engine's not_rebooked guard keeps reading that code.
--
-- Expand only. A nullable column with no default is metadata-only (no table rewrite). The link is a composite key
-- (tenant_id, rebooked_attendee_id), so a seat can never point at another tenant's seat, even when written directly.
-- platform.booking_attendee is small (no production tenant yet): the key is added NOT VALID and validated at once, in
-- this transaction (as 000053 does). A seat never names itself (the route refuses it first; the CHECK backs it up).
-- crm_app already holds UPDATE on the whole table (000007): no grant changes.
-- ---------------------------------------------------------------------------------------------------------------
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

-- M9-04: the schema this migration leaves behind, the next after 000054. Its own statement (matching 000053).
-- SUPPORTED_SCHEMA {min: 55, latest: 55}: this build's link route writes the new column.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 55';
