--! Previous: sha1:8d6bdbf5f0a65a001c57e2f99822209004f81444
--! Hash: sha1:9f2796d5734972c722f149c5c3a69e5a1368b193
--! Message: M6-04a attendee cancellation reason code

-- Write the migration here. Expand/contract only (PADR-025).

-- A timeout in the file as well as in `.gmrc`, so the same statements are bounded when the committed file is
-- applied another way (psql during an incident), as 000042, 000045 and 000046 do.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M6-04a: the attendee-level cancellation reason (PADR-027 Stage 06, 05b:266-275; A4 gap (i)).
--
-- A short code on the Booking Attendee says WHY that person's seat was cancelled: `patient` or `clinic` (recorded
-- by staff), `rebooked` (set only by the platform, when a cancelled booking is linked to the one that replaced it
-- and this person is in the new one). Null means "not recorded": Unite sends no reason, and the platform never
-- invents one. A code, never free text, so erasure has nothing to scrub here.
--
-- Expand only. A nullable column with no default is metadata-only (no table rewrite). The value-list CHECK is added
-- in the same transaction as the column, validated at once with one scan of the table: NOT VALID + VALIDATE would
-- gain nothing inside one transaction, and the table is small before launch (000008). Old rows are null and pass it.
--
-- The value list is platform-defined (05b:266). There is deliberately NO check that a cancelled seat HAS a code.
--
-- NOT here yet: a check that a code sits only on a cancelled seat (`cancel_reason_code is null or status =
-- 'cancelled'`). The previous release does not know the column: when it puts a seat back (re-adding the person, or a
-- Unite reinstatement) it leaves the code in place, and that check would refuse its write (23514) during a rolling
-- deploy, and after a rollback below 47 would dead-letter the Unite sync for that booking (migration review
-- 2026-12-06). This build clears the code itself on both paths, and its readers show and act on a code only on a
-- cancelled seat. The status check comes later, in a contract migration, once no build older than 47 can run:
-- clear the stale codes, then add it NOT VALID and VALIDATE it.
--
-- Re-runnable: the constraints are dropped and added again, so a dev database that already ran an earlier draft of
-- this file (with the status check) ends with exactly the value-list check (as 000045 does).
-- ---------------------------------------------------------------------------------------------------------------
alter table platform.booking_attendee add column if not exists cancel_reason_code text;
alter table platform.booking_attendee
  drop constraint if exists booking_attendee_cancel_reason_code_status_check,
  drop constraint if exists booking_attendee_cancel_reason_code_check,
  add constraint booking_attendee_cancel_reason_code_check
    check (cancel_reason_code in ('patient', 'clinic', 'rebooked'));
-- crm_app already holds UPDATE on the whole table (000007); no grant changes.

-- The schema this migration leaves behind: the next after the newest committed one, 000046. The build's
-- `SUPPORTED_SCHEMA` is raised to {min: 47, latest: 47}: this build WRITES and READS
-- `platform.booking_attendee.cancel_reason_code`, which schema 46 does not have.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 47';
