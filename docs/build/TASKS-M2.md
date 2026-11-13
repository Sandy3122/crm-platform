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
Status: built 2026-11-13 (Claude Code, branch `m2-02-scheduling-config`); **waits for the owner's `npm run db:commit`** (migration 000030 is in `migrations/current.sql`, reviewed) · Depends on: M2-01 · Context: PADR-061 (05e:173-179), blueprint 09:243-250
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

## M2-03 Scheduling module and configuration routes
Status: todo · Depends on: M2-02, decision 4 · Context: PADR-013, 007
Steps: `src/modules/scheduling` (public interface `index.ts`); routes to read and manage services, resources, hours, closures, breaks, time off, rules; new permissions `scheduling.manage`, `scheduling.overbook`, `scheduling.view` checked per Location; contract and regenerated types.
Acceptance: [ ] routes with cross-tenant 404 tests; [ ] oasdiff clean; [ ] the guarded Unite Location returns 422 on writes.
Reviewers: `isolation-auditor`.

## M2-04 Availability: the pure computation (two packs, daylight saving)
Status: todo · Depends on: M2-02 · Context: PADR-061 (05e:178), `src/platform/locale`
Steps: tests first: a pure function from hours, closures, breaks, time off, existing occupancy, service duration and buffers to free slots; recurring hours across a DST change for the UAE (none) and a zone that has one; holidays from the locale pack.
Acceptance: [ ] A8 criterion on recurring hours across DST for two packs passes; [ ] no clock reads (clock passed in).

## M2-05 Availability search route
Status: todo · Depends on: M2-03, M2-04
Steps: `GET /v1/scheduling/availability` by Location, service, resource and date range, with a page cap; reservations count as occupied.
Acceptance: [ ] same answer as the booking commands accept (a slot offered is bookable, one not offered is refused); [ ] cross-tenant 404.

## M2-06 Booking routes: create, reschedule, cancel with reason, confirm, attended, no_show
Status: todo · Depends on: M2-03, M2-05, decision 3 · Context: PADR-061 (05e:180-182), PADR-013 amended
Steps: routes over the existing `commands.ts` (Idempotency-Key); cancel with a reason, closing A4 (i); attendance actions move the funnel (existing `reporting/funnel.ts`); reservations with a 10-minute default and the pool (b) expiry item; overbooking only with `scheduling.overbook`, a reason and a flag.
Acceptance: [ ] A8 end to end on product code: two concurrent overlapping bookings (one wins), group capacity under the row lock, overbooking rules, reservation expiry, funnel moves; [ ] same buttons return 422 on a Unite Location; [ ] A4 (i) passes.
Reviewers: `isolation-auditor`; A8 and A4 re-run by `proof-runner`.

## M2-07 Overbooking report
Status: todo · Depends on: M2-06
Steps: a read route and rollup listing overbooked slots with reasons and who allowed them (rebuildable by the nightly rollup).
Acceptance: [ ] report matches the bookings in tests; [ ] revenue hidden without a finance source (05e:187).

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
