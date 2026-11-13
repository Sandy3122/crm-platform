# Tasks — M2 Scheduling and calendar

Status: APPROVED by the owner 2026-11-13 ("approved"; decisions 1 to 4 taken as recommended; 5 to 7 are asked again when their task starts). Drafted 2026-11-13. Source: claude/14 §4 M2 (lines 121-124, order at 187),
PADR-061 (`05e_CRM_DECISIONS_STAGE15-16.md` 167-210), PADR-027, 013, 014 C, 033, 007, 040, 006, 049; gaps from `docs/status/M1-CLOSE.md`.
Format follows `docs/build/TASKS-M1.md`. One task = one session = one branch from the latest `main`.

## What already exists (checked 2026-11-13, do not rebuild)

- Tables in migration 000007/000008: `bookable_resource`, `booking_service` (duration, buffers, group capacity), `booking`, `booking_resource`,
  `booking_attendee`, `slot_reservation`, `resource_occupancy` (exclusion constraint), the rebooking link.
- Code in `src/platform/booking/`: `occupancy.ts` (the ONE writer of occupancy rows, with a repo rule), `commands.ts` (create, add attendee,
  reschedule, cancel, link rebooking, record attendance, reservations, reassign), `expiry.ts`, `source.ts` (system of record per Location).
- A8 passes at database level (criteria 1 to 6). Only 9 mentions of booking in `api/openapi.yaml` (the Inquiry link routes). No Scheduling module,
  no routes, no screens.
- Missing (verify against `src/platform/db/schema.ts` in M2-02): Location opening hours and closures, resource working hours, breaks, time off,
  booking rules, resource types on a service, availability search, service relationship projection, break-glass.

## Owner decisions needed (recommendation first)

| # | Decision | Recommendation | Needed by |
|---|---|---|---|
| 1 | Erased Contact: single GET of an Inquiry, Task or Deal | 200 with the person's fields gone (like the Conversation rule); drop the `410` text from the contract | M2-01 |
| 2 | Top-bar Location switcher (hard-coded UAE clinics today) | Small UI task first: read the Locations from the API | M2-01 |
| 3 | Reservation default of 10 minutes (a mentor default, never confirmed) | Keep 10 minutes, one tenant parameter | M2-06 |
| 4 | Role bootstrap: no production path gives any admin a permission (found in UI1-10/12/13). M2 adds `scheduling.*` permissions that nobody could hold | A small task before M2-04: a tenant-admin role that holds every permission, given at provisioning | before M2-04 |
| 5 | Local `max_connections` 100 vs 11 test workers (the full suite fails at random) | 200 in `compose.yaml` and `tools/local-postgres.sh` (your approval, they are under the guarded paths) | M2 end |
| 6 | `ROUTER_COLUMNS` allowlist (S17-24) approval; `tools/orchestrate/run.ts` two-line fix | Confirm both | M2 end |
| 7 | Release marker `release/M1` to `prod` | Do it once the M1 close pull requests are merged (they are) | now |
| 8 | PADR-055 E: the recovery-replica trigger gains "first tenant whose Locations use Scheduling" (05e:186) | Raise at the M2 exit; the first Scheduling-owned Location makes region-loss data loss real | M2-15 |

Facts the owner must supply: none yet. For the demo: opening hours, closures and services of one made-up clinic (the agent invents them).

## Rules for every M2 task

- `/new-tenant-table` for every table (standard RLS, isolation test, A1 entry). `isolation-auditor` after every task with data access.
- Every write also writes the change feed and the audit trail. Not-yours, unknown and malformed ids answer the same 404, byte-identical.
- Bookings are UTC instants; recurring hours are local wall-clock rules expanded with the Location's IANA zone (05e:178). Dates and times through the locale component and the platform clock.
- Occupancy rows only through `src/platform/booking/occupancy.ts`; lock order as in the existing repo rule.
- On a Location whose system of record is external (Unite), every scheduling write answers 422 `field_owned_by_external_system`.
- Each write route takes an Idempotency-Key. New Problem codes trip the oasdiff gate: reuse existing codes where the contract allows.
- Synthetic data only. `npm run ci` before done; update this file; commit 2-3 files per commit, author Seeram Sandeep, no Co-Authored lines.

---

## M2-01 Pre-M2 clean-up: Location switcher and erased-Contact reads
Status: done 2026-11-13 (Claude Code, branch `m2-01-switcher-erased-reads`) · Depends on: owner decisions 1, 2 · Context: M1-CLOSE 64-66, 99-103; `apps/web/src/components/layout/top-bar.tsx`
Steps: (1) tests first, then the Inquiry, Task and Deal single GET of an erased Contact per decision 1, contract text fixed (additive); (2) the top-bar switcher reads `GET /v1/locations` and shows the real names for both tenants.
- [x] Erased-Contact GET pinned: `test/m1-exit-contract.test.ts` section 8 (3 tests): the single GET of an Inquiry, Task and Deal of an erased Contact answers 200 and carries no person data. No code change was needed: the routes already behaved this way, only the contract text said 410. The `410` is removed from `getInquiry` and `getTask` in `api/openapi.yaml` (one sentence added, generated types refreshed); oasdiff with the CI settings: no breaking change. Writes stay 410 (section 6).
- [x] The top-bar button (now `LocationsInfo`) lists the signed-in tenant's own Locations from the API; the three fixed UAE clinics are gone. **It is information only, not a selector**: no screen filters by Location yet, so choosing would do nothing. The choice arrives with the calendar (M2-10). One Location: its name is the button label; loading, refused (403) and failed each have their own words. `tests/top-bar-locations.spec.ts` (8: both tenants' lists, one Location, 403, 500, a long name that wraps, keyboard, axe, right-to-left).
- [x] `ui-reviewer`: no high. Fixed: (M1) react-aria popovers stayed left-to-right in Arabic because react-aria ignores the app language: one provider in `src/main.tsx` gives it the app's language (the right-to-left test fails without it, shown), this also corrects every other popover, menu and sheet; (M2) long names wrap; L1 L2 L5 L6 L7 done. Not done: L3 (the label can change width once the call settles; cached 5 minutes) and L4 (the owned `components/ui/popover.tsx` is not used; the user menu has the same inline pattern: one consistency clean-up for both).
- [x] `isolation-auditor` not run: no data access, route or migration changed (contract text and tests only).
- [x] `npm run ci`: unit suite 103 files, 1559 tests green; web tests 1171 passed, one failure caused by this change (a locator that expected the Location name once on the contact page, now also in the top bar; scoped to `main`) and that spec passes, 76 of 76. Known load flakes seen earlier the same day (see STAGE17) did not recur.
- GitHub Actions cannot run (billing: "recent account payments have failed or your spending limit needs to be increased"): the pull request has no green checks. The merge waits for the owner.

## M2-02 Scheduling configuration: hours, closures, breaks, time off, booking rules (migration)
Status: done 2026-11-13 (Claude Code, branch `m2-02-scheduling-config`); migration 000030 committed on 2026-11-13 under the owner's standing authorisation for the M2 migrations ("all M2 tasks in one branch, you may commit") · Depends on: M2-01 · Context: PADR-061 (05e:173-179), blueprint 09:243-250
Steps: (1) one migration (expand only; the commit is the owner's): Location opening hours and closures, resource working hours (a person works at several Locations: the Location link per working day, as the comment in 000007 says), breaks, time off, resource types on a service, booking rules (lead time, horizon; **the cancellation window is left out**, see below); (2) `/new-tenant-table` for each; (3) isolation tests.
Acceptance: [x] every table has standard RLS and an A1 catalog entry; [x] `migration-reviewer` clean before the owner commits.
- [x] Migration (`migrations/current.sql`, version 30, expand only, guarded): eight tables `platform.location_opening_hours`, `location_closure`, `resource_type`, `resource_working_hours`, `resource_break`, `resource_time_off`, `booking_service_eligibility`, `location_booking_rule`, and one nullable column `bookable_resource.resource_type_id`. Recurring hours are local wall-clock `time` (whole minutes) with ISO weekday 1-7 and no zone (the Location's zone applies, 05e:178); overlaps are refused by exclusion constraints (opening hours, working hours, breaks, time off, closures); a range cannot cross midnight (a night shift is two rows; `24:00` ends a day). `schema.ts` has the types; `SUPPORTED_SCHEMA` is `{ min: 29, latest: 30 }` (`min` rises when a build needs the tables: M2-03).
- [x] Owner's answers taken (2026-11-13, "approved" with the recommendations): the cancellation window is NOT stored (PADR-061 does not list it; it comes with M2-06, which enforces it, with its source named); booking rules are one row per Location (no row = platform defaults in code); overlap guards live in the database.
- [x] Privacy changes after the reviews (both reviewers raised it, so the plan's list changed): time-off categories are `leave, training, unavailable, other` (the plan had `sick`: a named person's health, so it is gone); closures carry a fixed category (`holiday, maintenance, training, other`) instead of free text. **Please confirm** this small change to what you approved.
- [x] Tests (`test/scheduling-config.test.ts`, 17): per table RLS enabled and forced with the one policy (name and expression), B sees only its own rows, no context sees nothing, a write naming another tenant is refused, update and delete aimed at the other tenant find nothing, moving a row to another tenant is refused, cross-tenant foreign keys refused each beside an accepted twin, and every database guard (overlap, range, whole minutes, weekday, bounds, exactly-one eligibility, uniqueness, categories). Mutation check: with the working-hours overlap guard, the whole-minutes check and the exactly-one eligibility check each removed, exactly the matching tests failed.
- [x] `migration-reviewer`: COMMIT AFTER FIXES, one medium (`sick`), fixed; lows: alter of `bookable_resource` moved to the end of the block (shortest lock), indexes added for deleting a resource type, midnight rule written down; the guard checks only the first table (same pattern as 000022, 000023, 000025, accepted). `isolation-auditor`: no isolation defect; two mediums (`sick`, free-text closure reason) fixed; test gaps (update, move to another tenant, policy expression) closed; date typing fixed.
- Notes for M2-03 (carry over): (1) a resource with a fixed Location (`bookable_resource.location_id` set) may have working hours only at that Location: the write command checks it, the database cannot; (2) the category lists above are the only text: never add free text to closures, time off or their audit and feed entries; (3) working hours, breaks and time off are a named person's schedule: staff offboarding or erasure (a path separate from Contact erasure) must remove or anonymise them with the resource; (4) read `date` columns as `first_day::text` (the driver returns a JavaScript `Date`); (5) **the dev database `crm_dev` no longer matches the committed migrations** (`bookable_resource.location_id` is NOT NULL there; 000007 allows null): rebuild it (`npm run setup:dev` or a reset; you decide, it holds the seeded demo) before trying a floating person on dev. The test database follows the migrations and is fine.
- Not touched: `tools/checks/`, CI, `.claude/`, `infra/` (the catalog check reads the live catalog, so no entry was needed).
Reviewers: `migration-reviewer`, `isolation-auditor`.

## M2-03a Role bootstrap: a Tenant admin role (owner decision 4)
Status: done 2026-11-14 (Claude Code, branch `m2-02-scheduling-config`; the owner chose one branch for the M2 backend tasks, merged once at the end) · Depends on: M2-02 · Context: decision 4 above; `src/platform/policy/roles.ts` header; found in UI1-12/13
Steps: one idempotent function that gives a tenant a system role "Tenant admin" holding every permission of the catalogue and assigns it tenant-wide to the first admin; used by the dev seed.
- [x] `src/platform/policy/admin-role.ts` (`ensureTenantAdminRole`), `test/admin-role.test.ts` (9): gives the first admin every catalogue permission tenant-wide, one audit row (system actor, ids and codes only), safe to repeat (no second row), a permission added to the catalogue later reaches the role on the next run and nothing is removed, the role helpers work afterwards, another tenant is untouched, another tenant's Membership is refused (foreign key), the role is marked `is_system`, and a person-made role with the same name is never topped up (the function refuses) while `createRole` reserves the name (audited as `access.escalation_denied`). Review of `isolation-auditor` found the by-name lookup could be abused to escalate; fixed with the `iam.role.is_system` column (migration 000031).
- [x] Dev seed: each demo tenant gets a second person, `dev.admin@example.invalid` (UAE) and `dev.admin.india@example.invalid` (India), who holds the role. The seeded front-desk person is unchanged (`test/dev-seed.test.ts` pin intact). **Note for the owner:** this admin signs in with the ordinary e-mail code, not the stronger admin sign-in of 05f 7.2, which does not exist yet; it is a dev-only seed.
- **Deviation from what you approved (please confirm):** you chose "provisioning creates the role, no migration". The provisioning database role has no rights on the role tables or the audit log, so doing it inside `provisionTenant`'s transaction would need a privilege migration. It is a second step, run as the tenant right after provisioning (`src/app/provision.ts`, `provisionTenantWithAdmin`, below). If the second step fails, the tenant exists without an admin role; running it again repairs it. No backfill migration (no production tenants).
Reviewers: `isolation-auditor`.

## M2-03 Scheduling module and configuration routes
Status: done 2026-11-14 (Claude Code, branch `m2-02-scheduling-config`; the full `npm run ci` result is recorded below) · Depends on: M2-02, decision 4 (M2-03a) · Context: PADR-013, 007, 061
Steps: `src/modules/scheduling` (public interface `index.ts`); routes to read and manage services, resources, hours, closures, breaks, time off, rules; permissions checked per Location; contract and regenerated types.
Acceptance: [x] routes with cross-tenant 404 tests; [x] oasdiff clean; [x] the guarded Unite Location returns 422 on writes.
- [x] **Module**: `src/modules/scheduling/{config,routes,permissions,index}.ts`, wired in `src/app/compose.ts`. 30 operations under `/v1/scheduling`: resource types, services (+ eligibility), resources (+ working hours, breaks, time off), a Location's opening hours, closures and booking rules (GET and PUT, defaults when no row). All lists are cursor-paged (50, max 200). PATCH of a service or resource takes If-Match (428, 412). Every write takes an Idempotency-Key, writes the change feed (`bookable_resource`, `booking_service`, `resource_type`, `location_schedule`) and one audit row with ids, versions and codes only (never a name, time or date). Contract: `api/openapi.yaml` (valid with redocly); types regenerated; `oasdiff breaking` against `origin/main` with the CI settings: no breaking change (checked locally with docker; GitHub Actions cannot run, billing).
- [x] **Permissions**: `scheduling.view` and `scheduling.manage`, per Location where the record has one; services, resource types and a person with no fixed Location are tenant-wide. `scheduling.overbook` stays where it already was (platform catalogue). **Decision recorded for M2-06 (please confirm): creating and changing bookings uses its own `bookings.view` and `bookings.manage` (per Location), not `scheduling.manage`, so front-desk staff do not need configuration rights.**
- [x] **External Location (Unite)**: new table `platform.location_booking_connection` (migration 000031; at most one active row per Location) and `bookingSourceOfLocation` (`src/platform/booking/location-source.ts`): until now no production input said a Location was external. Every write that changes a Location's configuration answers 422 `field_owned_by_external_system` and stores nothing, including a resource fixed to such a Location, working hours at it, and a person who works only at external Locations. Reads still work.
- [x] **Migration 000031** (committed under the owner's standing authorisation): the connection table, `version` and `updated_at` on `booking_service` and `bookable_resource`, `schedule_version` on `location`, `iam.role.is_system`, and the change-feed entity types. `migration-reviewer`: two mediums (hot-table locks held through the feed check; no isolation test for the new table) fixed before the commit, plus the narrower UPDATE grant. It was reviewed again after the commit (see Review below).
- [x] **Tests** (`test/scheduling-config-api.test.ts` 32, `test/booking-connection.test.ts` 7, `test/admin-role.test.ts`): contract validation of every answer, scope (a Location manager sees only their Location's records, and a person's rows only for their Locations), cross-tenant, unknown and malformed ids answering one 404 byte for byte (services, resources, Locations, rows), 403 vs 404 ordering, If-Match, overlap and range guards named in `errors[]`, no health category (`sick` refused) and no free text, idempotent replay, feed and audit content (no name or date in it). Mutation checks: removing the external-Location guard and removing the Location scope on lists each made exactly the matching tests fail.
- [x] **Review**: `isolation-auditor` (2026-11-14): no high; two mediums (a scoped viewer could read another Location's working hours; the admin role was found by name) and lows (malformed body ids gave 500; the 422 guard skipped a person with no fixed Location and eligibility naming a resource of an external Location; 403 vs 404 order inside a tenant). All fixed with tests. Left open and recorded: (a) eligibility lists show `resource_id`s of other Locations to a scoped viewer (ids only); (b) idempotency records keep a resource name for 24 hours (staff name, tenant-isolated, same as contacts); (c) the change feed has one tenant-wide permission (gap already recorded); (d) the 422 guard reads the connection table without a lock on resource routes, so a cutover at the exact same moment can slip past (cutover is a planned operation); (e) `ensureTenantAdminRole` does not check that the Membership is an active staff Membership: add it when provisioning calls it.
- Notes for later tasks: `SUPPORTED_SCHEMA` is `{ min: 31, latest: 31 }`. Eligibility "no rows" means no restriction (every resource of the Location).
Reviewers: `isolation-auditor`, `migration-reviewer`.

## M2-04 Availability: the pure computation (two packs, daylight saving)
Status: done 2026-11-14 (Claude Code; built by a subagent, checked by the main session) · Depends on: M2-02 · Context: PADR-061 (05e:178), `src/platform/locale`
Steps: tests first: a pure function from hours, closures, breaks, time off, existing occupancy, service duration and buffers to free slots; recurring hours across a DST change for the UAE (none) and a zone that has one; holidays from the locale pack.
Acceptance: [x] A8 criterion on recurring hours across DST for two packs passes; [x] no clock reads (clock passed in).
- [x] `src/modules/scheduling/availability/{compute,types}.ts`, `test/scheduling-availability.test.ts` (33, plain, no database). One function `computeAvailability(input)`; it reuses the locale component (`expandHours`, `isHoliday`), so there is one time-zone path. Local hours stay 09:00-17:00 while the UTC offset moves: tested for Asia/Dubai (none), London, New York and Sydney across six real clock changes; the spring-forward gap gives no slot, a 23-hour and a 25-hour day give 92 and 100 slots at 15 minutes, the repeated hour counts its first occurrence. Also closures, holidays (UAE National Day), time off, breaks, buffers, notice, horizon, granularity, `maxSlots`, adjacent versus overlapping bookings, input never changed, same input same output, and `Date.now()` and `new Date()` throw inside it (a planted clock read was caught).
- Limits recorded: slots step in real elapsed time from the opening instant, which equals the local grid only while the daylight-saving shift is a multiple of the step (true for one-hour shifts with 15, 30 and 60 minute steps; not for 45 or 90). Group capacity (joining an existing session with room) is the caller's job. There is no repository rule for clock reads in `tools/checks/`; the guarantee is the test.

## M2-05 Availability search route
Status: built 2026-11-14 (Claude Code); **acceptance half proven**: a slot that is not offered is refused by the commands only when it clashes with another booking; the hours, closures, notice and grid checks move to M2-06 (below) · Depends on: M2-03, M2-04
Steps: `GET /v1/scheduling/availability` by Location, service, resource and date range, with a page cap; reservations count as occupied.
Acceptance: [~] same answer as the booking commands accept (a slot offered is bookable, one not offered is refused); [x] cross-tenant 404.
- [x] `src/modules/scheduling/availability/{load,route}.ts`, contract `getSchedulingAvailability`, `test/scheduling-availability-api.test.ts` (14). Needs `scheduling.view` for the Location (another tenant's, an unknown, a malformed and an out-of-scope Location all answer the same 404, byte for byte). Candidates: resources fixed to the Location or working there, limited by the service's eligibility rows. Occupancy is read like the commands read it: active, not overbooked; a reservation whose hold has passed does not count. Range at most 62 days; `limit` default 100, at most 500, `truncated` says more exist. Read only (a test counts occupancy rows before and after).
- [x] Proven: every slot offered for a free day is one `createBooking` accepts; after a booking, the overlapping slots (buffers on both sides) disappear and `createBooking` refuses exactly those with 409 `slot_conflict`; an active reservation blocks and a lapsed one does not; closures, holidays, breaks, time off, notice, horizon and granularity remove slots.
- [ ] **Not yet true, moves to M2-06:** `createBooking` does not check opening or working hours, closures, holidays, breaks, time off, minimum notice, the horizon or the slot grid, so a booking at 18:00, on a closure day or at 09:07 is accepted. The M2-06 create and reschedule routes will run `loadAvailability` and `computeAvailability` for the resource and day and require the exact start time (an overbook with `scheduling.overbook` and a reason may go outside the normal limit, not outside the hours).

## M2-06 Booking routes: create, reschedule, cancel with reason, confirm, attended, no_show
Status: built 2026-11-14 (Claude Code, branch `m2-02-scheduling-config`); proof re-runs by `proof-runner` are left for the M2 exit (M2-15) · Depends on: M2-03, M2-05, decision 3 · Context: PADR-061 (05e:180-182), PADR-013 amended
Steps: routes over the existing `commands.ts` (Idempotency-Key); cancel with a reason, closing A4 (i); attendance actions move the funnel (existing `reporting/funnel.ts`); reservations with a 10-minute default and the pool (b) expiry item; overbooking only with `scheduling.overbook`, a reason and a flag.
Acceptance: [~] A8 end to end on product code: two concurrent overlapping bookings (one wins), group capacity under the row lock, overbooking rules, reservation expiry, funnel moves; [x] same buttons return 422 on a Unite Location; [ ] A4 (i) passes.
- [x] `src/modules/scheduling/bookings.ts`, 13 operations in the contract (tag Bookings): list by time range (62 days, keyset paging), read with attendees, create, reschedule, cancel with reason, add attendee, confirm / attended / no-show per attendee, slot hold create and release. Every write takes an Idempotency-Key, writes the change feed (`booking`) and one audit row (ids, versions, codes; never the cancel or overbook reason). New permissions `bookings.view` and `bookings.manage` per Location (recorded in M2-03; creating bookings does not need configuration rights); `scheduling.overbook` stays the platform's.
- [x] **The M2-05 gap is closed here:** create, reschedule and slot holds run the same availability computation and require the start to be an offered slot (hours, closures, holidays, breaks, time off, notice, horizon, grid): 400 `slot_not_available`, nothing stored. Other bookings are left to the booking constraint, so two requests for one slot give one 201 and one 409 (`slot_conflict`): tested with three concurrent requests over three rounds. An overbook goes past a taken slot or a full session, never outside the hours.
- [x] **Found and fixed:** `cancelBooking` broke a table check (500) when an attendee had already attended; it now cancels only attendees still booked or confirmed (attended and no-show attendees keep their state). The route test caught it.
- [x] Tests `test/booking-api.test.ts` (21): contract validation, paging, range checks, every refusal above, buffers on both sides agreeing with the search, overbooking rules, group capacity (also three concurrent joins into one free seat: one wins), Contact rules (another tenant's or hidden Contact 404, merged 409, erased not served), the Contact id hidden from a caller who may not see the Contact, reschedule (version, same time is a no-op, a booking does not block its own move), cancel (reason required, slot free at once, attendees cancelled, second cancel changes nothing and writes no second audit row), attendance order, Unite (every write 422, reads work, nothing stored), 404 byte for byte across tenants / out-of-scope / unknown / malformed on every booking route, holds (10 minutes, block the search and bookings, release, lapse), idempotent replay, feed and audit content. Mutation checks: dropping the slot check failed four named tests; dropping the external-Location guard failed the Unite test. All proof files still pass (18 files).
- Open for M2-06: (a) **the reservation default is the constant of 10 minutes, not yet a tenant parameter** (decision 3 asked for "one tenant parameter"; the parameter registry work is left for the owner to schedule); (b) **the funnel**: attendance goes through the command that emits `attendance.changed`, which the funnel rollup listens for, but no test here reads the funnel numbers (the funnel read needs an Inquiry linked to the attendee; M2-15 demo and A6 cover it); (c) **A4 (i)** (attendee-level cancellation reason): the reason is stored per booking and every attendee of a cancelled booking is cancelled; an attendee-level reason is not modelled, so A4 (i) stays PARTIAL; (d) a reschedule of a booking that was made overbooked is checked only for hours and grid; the constraint ignores overbooked rows.
Reviewers: `isolation-auditor` (result below); A8 and A4 re-run by `proof-runner` at M2-15.

## M2-07 Overbooking report
Status: done 2026-11-14 (Claude Code) · Depends on: M2-06
Steps: a read route and rollup listing overbooked slots with reasons and who allowed them (rebuildable by the nightly rollup).
Acceptance: [x] report matches the bookings in tests; [x] revenue hidden without a finance source (05e:187).
- [x] `GET /v1/reports/overbooking` (`src/modules/scheduling/overbooking-report.ts`, `test/overbooking-report-api.test.ts` 5). Needs `reports.view` per Location. `slot` rows (a booking over a taken slot, still active) and `seat` rows (an attendee beyond capacity, on a booking that stands), each with the reason and who allowed it (`allowed_by` from the audit row of the write; `null` if that row is gone, never invented). The test compares the report with the occupancy rows in the tables; cancelled bookings drop out; a reporter of one Location sees only it, a hidden Location is the same 404 as an unknown one, another tenant sees nothing. **No revenue field exists in it** (Scheduling Locations have no invoices; `showsRevenue` is false without a finance source).
- **Deviation (say if you disagree):** the task said "read route and rollup". It is a read over the booking tables and the audit trail on every read, bounded to 62 days and 500 rows, so it is always right and there is nothing for the nightly rollup to rebuild. A stored rollup waits for a measured need (AGENTS.md: scale features only on measured triggers).
- Needed for it: the audit row of an added attendee now carries the attendee id (an id, allowed in audit data).

## M2-08 Service relationship projection and treating-doctor scope
Status: todo · Depends on: M2-06 · Context: PADR-033 (05b:416-440), PADR-040 (05c:142-167), 05e:113, 118 (read these ranges first; not read yet)
Steps: the projection of "this member treated this Contact" from bookings; a read scope so a doctor sees only treating-relationship patients; Resource-to-Membership link.
Acceptance: [ ] a doctor sees only patients they treat, in lists, details and search; [ ] other tenants and other Locations answer 404.
Reviewers: `isolation-auditor`. If the break-glass design needs a decision beyond PADR-040, `decision-recorder` first (next number PADR-076).

## M2-09 Break-glass access with audit
Status: todo · Depends on: M2-08
Steps: a time-limited, reasoned, audited access to a non-treating patient; every use writes an audit row and an alert event; no personal data in logs.
Acceptance: [ ] access without a reason is refused; [ ] every use is audited; [ ] expires.

## M2-10 Calendar screens: day and week per Location and resource
Status: todo · Depends on: M2-05, M2-06 · Context: PADR-070, `docs/ui/DESIGN_SYSTEM.md`
Steps: day and week views, colour by service, all designed states (empty, loading, error, closed day), keyboard use, light, dark and right-to-left; bundle budget watched (owner raised it before; do not raise it silently).
Acceptance: [ ] Playwright tests incl. a11y; [ ] `ui-reviewer` clean.

## M2-11 Drag to reschedule and quick booking
Status: todo · Depends on: M2-10
Steps: drag and drop with a keyboard alternative; a quick booking from a Conversation or an Inquiry; the guarded Unite Location shows the 422 as a clear message.
Acceptance: [ ] a drag onto a taken slot is refused with a clear message; [ ] quick booking links the Inquiry (existing link route).

## M2-12 Group-booking UI
Status: todo · Depends on: M2-11
Steps: add and remove attendees to a group booking within capacity; overbooking prompt for `scheduling.overbook` holders only.

## M2-13 A1 coverage and weaker other-tenant checks
Status: todo · Depends on: M2-03 to M2-09 · Context: M1-CLOSE 35, 67
Steps: every new M2 table, route, work kind and rollup has an A1 entry; the few write routes with weaker other-tenant checks (status and code only) become byte-identical checks.
Acceptance: [ ] A1 coverage table updated; [ ] `npm run ci` green.
Reviewers: `isolation-auditor`.

## M2-14 Housekeeping the owner listed for the end of M2
Status: todo · Depends on: decisions 5, 6
Steps: `max_connections` 200 in the local setup and `compose.yaml` (needs approval); `ROUTER_COLUMNS` confirmation; the `tools/orchestrate/run.ts` two-line fix (needs approval).

## M2-15 Exit: demo, reviews, proof labels, close
Status: todo · Depends on: all above
Steps: demo on a Scheduling-owned Location (book, drag, mark attended, funnel moves) and on a Unite Location (same buttons return 422); a doctor sees only treating patients plus audited break-glass; re-run A1, A4 and A8 with `proof-runner`; `independent-reviewer`; `docs/status/M2-CLOSE.md`; raise decision 8.
Acceptance: [ ] `node tools/orchestrate/run.ts milestone M2` has no FAIL; [ ] no proof is called PASS beyond what its tests show.
