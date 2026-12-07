--! Previous: sha1:9f2796d5734972c722f149c5c3a69e5a1368b193
--! Hash: sha1:f6836570c3514700bba61232160fde18dd1a663d
--! Message: m6-04b contact visit view

-- Write the migration here. Expand/contract only (PADR-025).

-- A timeout in the file as well as in `.gmrc`, so the same statements are bounded when the committed file is
-- applied another way (psql during an incident), as 000042, 000045, 000046 and 000047 do.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M6-04b: the visits a Contact has, as a published read view for the workflow conditions "has an upcoming booking"
-- and "days since the last attended visit" (PADR-051 05d:97-100, PADR-065 05e:296, PADR-034 05b:441-458).
--
-- One row per (booking, attendee): who sat in which visit, the visit's state and the seat's state, and when. Ids,
-- states and instants only: no name, no note, no cancel reason text. The workflow port (src/app/workflow-visits.ts)
-- reads this view and nothing else of the booking tables, so the Contact side never reaches into the booking module's
-- own tables (PADR-034: modules read each other through published views).
--
-- `security_invoker = true`: the view runs with the RIGHTS AND ROW SECURITY OF THE CALLER, so the standard tenant
-- policy of both tables applies to every row it returns (a view without it would run as its owner and see every
-- tenant). The join is on tenant_id as well as the id, so a row can never pair one tenant's seat with another's visit.
--
-- No `now()` in the view: "upcoming" is decided by the reader with the platform clock passed as a parameter.
-- Expand only: a new view, no table change, no data change. The previous release never reads it.
-- Repeatable: `create or replace` and a grant are safe to run again.
-- ---------------------------------------------------------------------------------------------------------------
create or replace view platform.rv_contact_visit with (security_invoker = true) as
select a.tenant_id,
       a.contact_id,
       b.id as booking_id,
       b.location_id,
       b.status as booking_status,
       a.status as attendee_status,
       b.starts_at,
       b.ends_at,
       a.attended_at
from platform.booking_attendee a
join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id;
-- read only: crm_app gets SELECT and nothing else on the view (revoke first, so a re-run of an earlier draft that
-- granted more ends with SELECT only)
revoke all on platform.rv_contact_visit from crm_app;
grant select on platform.rv_contact_visit to crm_app;

-- The schema this migration leaves behind: the next after the newest committed one, 000047. The build's
-- `SUPPORTED_SCHEMA` is raised to {min: 48, latest: 48}: this build READS `platform.rv_contact_visit`, which schema 47
-- does not have.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 48';
