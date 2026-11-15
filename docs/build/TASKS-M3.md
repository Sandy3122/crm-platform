# Tasks — M3 Unite adapter, simulator first

Status: PLANNED 2026-11-14 (plan drafted with an Opus planner from a `context-scout` brief). Built autonomously under the owner's standing instruction of 2026-11-14 ("plan milestone 3 with Opus, build at least 10 tasks, no approvals, always take the recommended option"): every owner decision below is taken as recommended, new decisions are drafted as PROPOSED PADRs (never silently accepted), and the migration commits of this milestone are attempted under that instruction (if the permission system refuses, the task stops there).
Source: claude/14 §4 M3 (lines 126-129) and gap 1 (line 374); PADR-046 and 047 (`05c` 313-373), PADR-005, 006, 015, 022, 027, 037, 061, 05e §13 (Finance); `docs/status/PROOFS.md` A9 (line 19) and lines 35-48; `docs/status/M2-CLOSE.md` §4 and §6.
Format follows `docs/build/TASKS-M2.md`. Branching: one branch for the milestone, `m3-unite-adapter` (as in M2: the owner's choice then; GitHub Actions is blocked by billing, so there are no green checks to merge on).

## What already exists (checked 2026-11-14, do not rebuild)

- `src/platform/unite/` holds the simulator, the adapter functions, the sync pipeline and the `OperationRunner`. **All in memory.** A9 is PARTIAL with 107 tests (`test/proofs/a9-unite-simulator.test.ts`).
- `platform.location_booking_connection` (migration 000031): one row per Location with `provider` and `state`; `bookingSourceOfLocation` and `assertSchedulingOwns` read it.
- The grace hold exists in `src/platform/automation/engine.ts` (about line 376) but applies only when a workflow sets `syncGraceMs` (default 0).
- First-load suppression has a mechanism: `EVENT_ORIGINS` (`src/platform/events/index.ts`) leaves out `import`; `emitBooking` returns early when no `BookingEvents` is passed.
- The scheduling 422 guard sits in the module layer (`assertSchedulingOwns` in `src/modules/scheduling/routes.ts` and `bookings.ts`); `recordAttendance` also calls `assertFieldWritable`.

## Problems found in the code (the plan fixes them)

1. `isKnownStatusCode` (adapter.ts) knows `APH, CVI, CNF, DNA, ARR, INP, COM, SCH, PND, WAI`; PADR-027 lists `AAC, YTC, CNR, ACF, APH, NSW, CVI`. Real Unite codes would be flagged unknown. (M3-02)
2. PADR-027 maps codes to `pending`; the attendee status here is only `booked | confirmed | attended | no_show | cancelled` and the booking status `booked | cancelled`. (decision 5)
3. `createBooking` needs a `service_id`, a resource, an `Access` for overbooking and writes `resource_occupancy` (exclusion constraint); Unite can hold overlapping appointments for one doctor. A sync entry is needed. (decisions 3, 4)
4. `booking_attendee.contact_id` is NOT NULL and there is no External Reference table. (M3-03)
5. One connection row per Location, but a Unite connection covers several clinics and has its own credentials and health. (decision 10)
6. Two `OperationRecord` types exist (pipeline.ts and operations.ts). (M3-02)
7. PADR-041 says the secret store is "in the UAE region"; the deployment is Mumbai. Flagged for the owner, not changed. (decision 9)

## Owner decisions (recommendation first; all taken as recommended)

| # | Decision | Recommendation (taken) | Needed by |
|---|---|---|---|
| 1 | Gap 1: how an existing Location is first loaded (new **PADR-079, PROPOSED**) | Each window of a newly bound Location runs a **first-load pass** (the first complete snapshot of that window, marked by `first_load_completed_at`; the nightly window −30..+365 d runs first). Appointments are applied through the sync entry with **feed origin `import` and no BookingEvents** (change entries, no business events). Later snapshots use origin `sync` with events. No bulk patient import (PatientSearch cannot list patients, Q-008); Contacts are created only from appointments inside the window; older patients come later through PADR-032. | M3-02 |
| 2 | First-loaded future appointments: confirmations and reminders? | None in M3 (the clinic's current process covers them); a "catch-up reminders" opt-in later, listed in PADR-079. | M3-02 |
| 3 | How sync writes get past the 422 rule | A **sync-only entry in the Scheduling module** (`applyExternalAppointment`), system actor, no Access check; only `unite.*` work kinds may call it (repo-rule test). Staff routes keep the 422. Recorded in PADR-079. | M3-02 |
| 4 | Occupancy on Unite Locations | **Skip `resource_occupancy`** (the external system owns the calendar; availability comes from the adapter, PADR-061). The A8 scan still holds: only `occupancy.ts` writes the table. Recorded in PADR-079. | M3-02 |
| 5 | Status mapping onto existing enums (PADR-027) | `AAC`, `YTC`, `CNR` → attendee `booked` (`CNR` also opens a confirmation attempt); `ACF` → `confirmed`; `APH` → `attended`; `NSW` → `no_show`; `CVI` → `cancelled` (booking cancelled too). Raw code kept on the link row. Unknown code: keep last status, needs_attention, ops alert. No new enum value. | M3-02 |
| 6 | Unmapped VisitType and doctor | One auto-created "Unmapped visit type" service per connection (never blocks, PADR-037); mapping keys on the raw value. Doctors auto-created as bookable resources from `getdoctors` on connect (key: connection + DoctorId); the tenant can rename them. | M3-02 |
| 7 | Contact matching from the PIN | Match on `contact_external_ref(connection, 'unite_pin', PIN)` only; no match creates a Contact (origin `sync`, `import` during first load) plus the ref. A phone match only feeds the existing duplicate suggestions, never an auto-merge. Same PIN at two clinics: one ref per connection. | M3-02 |
| 8 | Secret-store seam | `src/platform/secrets/`: `SecretStore { put, get, rotate, remove }`, the database holds only `credential_ref`; only the Unite HTTP client calls `get`; never logged. In-memory (tests) and local-file (dev) implementations; **AWS Secrets Manager deferred** (infra is off-limits; a go-live item). Tokens live in an in-process cache only. | M3-03 |
| 9 | PADR-041 "UAE region" against the Mumbai deployment | Flag for the owner; recommended: the secret store lives in the deployment region, as an amendment PADR at the next decision session. Nothing is built against AWS in M3. | M3 close |
| 10 | Connection shape | Tenant-level `platform.unite_connection` (name, `credential_ref`, health, last success, last contract check, pacer columns). `location_booking_connection` gains `unite_connection_id`, `external_clinic_id`, `finance_clinic_id` (expand only, nullable, a check when provider = 'unite'). One active row per Location still holds (PADR-015). | M3-03 |
| 11 | Limiter (PADR-022) | No new component: a per-connection pacer row taken with `select … for update skip locked`, `next_call_at` (2/s) and one in-flight lease (1 concurrent, 30 s timeout). Writes: pool (a), ordering key `unite:appt:<id>`. Polls: pool (b), yield (`reschedule` +2 s) while the connection has a pending or submitting write; polls reschedule themselves (as `expiry.ts` does). | M3-06 |
| 12 | Grace hold on every sync-origin cancellation (Stage 09 note) | The engine applies at least 10 minutes when `origin === 'sync'` and the event is a cancellation; a workflow's `syncGraceMs` can lengthen, not shorten. This implements an accepted rule; listed for transparency. | M3-08 |
| 13 | The PADR-046 Finance bullet | No new PADR (05e §13 already says it does not hold). M3 builds only the simulator consume-once and a windowed read shape, no table, no landed copy, pending Q-055. A test shows the HTTP client has no Finance method and nothing outside the simulator names the endpoint. | M3-11 |
| 14 | Health states | `healthy | unhealthy | paused`; `paused` by an admin or after 3 failed refreshes; a 401 triggers one refresh, then `unhealthy`, polls and writes hold until an admin reconnects. | M3-04 |

Facts the owner must supply: none for M3 (simulator data is invented). The live proofs (Q-046 B) need the clinic's written agreement and stay an owner action before go-live; they are never built or run here. **No live Unite endpoint is ever called.**

## Rules for every M3 task

- `/new-tenant-table` for every table (standard RLS, isolation test, A1 entry). `isolation-auditor` after every task with data access. Another tenant's connection, mapping or queue item answers the same 404, byte-identical.
- Every Unite effect goes through the `UniteApi` interface; the simulator and the HTTP client implement it. HTTP tests use an injected `fetch` against a local fake.
- Never log a URL (`/gateway/authorize` carries app_id and app_key in the query). No PIN, name or mobile in logs, work items, metrics or the feed.
- Every work kind declares every `WorkKind` field and is registered once in `src/platform/runtime/index.ts`; work items hold IDs only.
- Unite writes to CRM data go only through the Scheduling sync entry (origin `sync`, or `import` for first load). Time from the platform clock; zone parsing with the Location's `time_zone`, raw string kept.
- Migrations expand only, in `migrations/current.sql` → `migration-reviewer` → `db:commit`. Never more than two (000034 in M3-03, 000035 in M3-08).
- Synthetic data only. `npm run ci` before done; update this file; commits of 2-3 files, author Seeram Sandeep, no AI or Co-Authored lines; screenshots are never committed.

---

## M3-01 Search route `POST /v1/search` (Contacts first) and 40P01 mapping (M2 gaps 3 and 12)
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M2 merged · Migration: no · Decisions: PADR-040 search layer, M2-CLOSE §6 row 5
**Evidence:** done 2026-11-14 (Claude Code). `POST /v1/search` for Contacts (text in the body, 50 a page, cursor, no totals; result `{id, name, location_id, date_of_birth, phone_last4}` so two people of one name can be told apart); a Contact is written to the search index in the SAME transaction as every change (create, update, phone add/remove, merge): the index was never written before, so the route would have found nobody; held Contacts are filtered by the hold table, not by the index row; deadlock/serialization failures answer a retryable 503; the add-person picker searches through it. Tests: `contact-search-api` 23, `contact-search-treating` 11, `http-deadlock` 2; mutation checks run (indexing removed, hold check removed, Location re-check removed). `isolation-auditor` found two mediums, both fixed with tests; `ui-reviewer` found one high (names alone) and five lows, all fixed.
Steps: (1) `POST /v1/search` as the accepted PADR-013 Stage 11 note fixes it (05a:393: text in the JSON body, read-only, exempt from Idempotency-Key, 50 per page, cursor, no totals, display names under field visibility); the plan's first name `/v1/contacts/search` was wrong and is dropped. This task serves `entity_type: contact` only (other entity types answer 400 until their presenters exist); through the one search layer (`findCandidates`); (2) the add-person picker uses it; (3) map 40P01 to a retryable Problem (or one retry inside `withTenant`), reusing an existing code.
- [ ] `test/contact-search-api.test.ts`: name, phone and external-ref hits; paging; another tenant gets empty results; erased Contacts absent.
- [ ] A forced-deadlock test answers retryable instead of 500.
- [ ] oasdiff: no breaking change.
Isolation: cross-tenant search returns nothing; an injected `tenant_id` in the body is ignored. Reviewers: isolation-auditor, ui-reviewer (picker), independent-reviewer.

## M3-02 PADR-079 draft and adapter clean-up
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-01 · Migration: no · Decisions: rows 1-7, PADR-027, 046
Steps: (1) PADR-079 (PROPOSED) in `docs/decisions/05f_*.md`: first load, sync entry, occupancy skip, status mapping, unmapped fallbacks, PIN matching; (2) fix `isKnownStatusCode` and the types comment to the PADR-027 set; add `mapStatus(code)`; (3) merge the two `OperationRecord` types; (4) extract the `UniteApi` interface from the simulator.
- [x] A9 suite green (108 tests; one test changed on purpose: `known codes are recognised` asserted CNF and DNA, which are not Unite codes; it now asserts PADR-027's seven and a new test shows CNF, DNA, ARR, lower-case and empty are unknown). `test/unite-status-and-api.test.ts` 8 tests: every code mapped, only CVI cancels the booking, only CNR opens a confirmation attempt, unknown codes (incl. `__proto__`, `constructor`) keep-last and need a person. Mutation check run: deleting the ACF row fails 3 tests; restored.
- [x] PADR-079 written in `docs/decisions/05f_*.md` §13 (PROPOSED, owner list); AGENTS.md next number is PADR-080; `node tools/knowledge/build-index.ts` run (DOC_MAP current).
- [x] One `OperationRecord` type (the copy in `pipeline.ts` is gone). The async `UniteApi` interface (`src/platform/unite/api.ts`: authenticate, getClinics, getDoctors, getAllAppointments, getAvailableSlots, patientSearch, create, reschedule, updateStatus; no consume-once money endpoint and no get-by-id, which the vendor does not have) and `simulatedUniteApi` (`simulated-api.ts`) exist; the simulator gained clinics, doctors, slots and PatientSearch (one clinic only; same PIN at two clinics is two patients). The in-memory pipeline and `OperationRunner` stay synchronous (they are the A9 decision logic); M3-06 and M3-09 write the database-backed versions against `UniteApi`.
- [x] lint, typecheck, boundaries, check:repo, knowledge index: green.
Isolation: none (pure). Reviewers: independent-reviewer.

## M3-03 Secret store seam and migration 000034
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-02 · Migration: **000034** · Decisions: PADR-041, 015, 037, rows 8 and 10
**Evidence:** done 2026-11-14. Secret-store seam (`src/platform/secrets`: in memory and local file, refused in production; `reveal` called only by the Unite HTTP client, enforced by `test/secrets-boundary.test.ts`), credentials redacted in URLs and forms, migration 000034 COMMITTED (six tables; `migration-reviewer` found 2 mediums and 5 lows, all fixed: a Unite PIN is never stored without its clinic, column-level grants, index for the due scan). `test/proofs/a1-m3-coverage.test.ts` covers RLS, cross-tenant references and the constraints.
Tables: `unite_connection`; new columns on `location_booking_connection`; `unite_doctor_map`; `unite_visit_type_map`; `contact_external_ref`; `booking_external_link`; `unite_window_state`; change-entry entity types widened (the 000031 pattern).
- [ ] `db-catalog` passes; RLS isolation test per table; A1 coverage lists them.
- [ ] Partial unique index: two active bindings on one Location fail; a clinic id unique per (tenant, connection).
- [ ] `secrets.get` never called outside `src/platform/unite/http*` (repo-rule test); log-redaction test.
Isolation: tenant B cannot see or bind tenant A's connection; a cross-tenant FK insert fails. Reviewers: migration-reviewer, isolation-auditor.

## M3-04 Unite HTTP client behind `UniteApi`
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-03 · Migration: no · Decisions: R-001 (07:47-101), PADR-046 auth, row 14
**Evidence:** done 2026-11-14. `src/platform/unite/http.ts` behind `UniteApi` (token refresh at 80% of expires_in, a 401 triggers one refresh then the call once more, typed errors, 2,000 rows / 5 MB limits, no URL, key, token or vendor text in any error). One contract suite runs against the simulator and the client over a local fake that uses its OWN literal wire names. **The wire field names are the best reading of the research notes and UNVERIFIED until the daily contract check and the live proofs of Q-046 B run against the sandbox** (they are in one table, `WIRE`). `UniteApi.rescheduleAppointment` returns nothing: after any write the caller re-reads.
Steps: `src/platform/unite/http.ts` with an injected fetch; token manager (refresh at 80% of `expires_in`; 401 → one refresh → unhealthy); `dd-MM-yyyy HH:mm` parse/format with the Location zone, raw kept; body `Status: 'Failed'` → typed errors; shape validation → `UniteShapeError`; split above 2,000 rows or 5 MB.
- [ ] One contract suite runs against both the simulator and the HTTP client (local fake) with the same expectations.
- [ ] Log-capture test: no URL, app_key or token in the logger or an error message.
- [ ] The client has no Finance method.
Reviewers: independent-reviewer, isolation-auditor.

## M3-05 Connection service: bind Locations, map doctors and VisitTypes, health
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-04 · Migration: no · Decisions: PADR-015, 037, 061, rows 6 and 10
**Evidence:** done 2026-11-14. Admin routes (`src/modules/integration`): create, rotate, pause/resume, bind/unbind a Location (refused while live bookings exist in the system being left), visit-type map, doctors list; binding makes every Scheduling write answer 422 at that Location. 27 tests (a not-yours id answers the same 404 byte for byte). Deviation: "already bound" and "live bookings" answer 400 `bad_request` with an `errors[]` code, no 409 code fits. Bind enqueues the first poll of each window and the connection's watch.
Steps: admin routes and commands to create a connection (secret put), bind a Location, list and edit the VisitType and doctor maps, read health, pause and reconnect; auto-create doctors and the unmapped service on connect; change feed and audit on each write; Idempotency-Key.
- [ ] `test/unite-connection-api.test.ts`: binding makes `bookingSourceOfLocation` external (scheduling routes answer 422); a second active binding gives 409; a credential never appears in any response.
Isolation: not-yours, unknown and malformed ids answer the same 404. Reviewers: isolation-auditor, independent-reviewer.

## M3-06 Poll work kinds, pacer and snapshot persistence
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-05 · Migration: no · Decisions: PADR-046 windows, PADR-022, row 11
**Evidence:** done 2026-11-14. `unite.poll` (pool b): per (connection, Location, window); one paced call at a time (`pacer_*` columns, 2 a second); only a COMPLETE snapshot is diffed (timeout, partial, shape: window unknown, retried with a backoff); oversized windows are read in halves; mass-absence guard; first-load flag; holds while the connection is unhealthy or a write is open. The apply re-checks the binding under a row lock (audit M1). 25 poll tests + 8 window tests; mutation checks on the guard and the pacer.
Steps: `unite.poll` (pool b, ordering key `unite:poll:<conn>:<loc>:<window>`, self-rescheduling with jitter, pause hold); the pacer row; writes-first yield; complete-only diff against `booking_external_link` fingerprints; window state; nightly sweep.
- [ ] Partial, timeout or shape error → window unknown, no diff, retried (A9 case 1 on the database).
- [ ] 20 queued polls on one connection never exceed 1 in flight or 2/s (clock-driven); a pending write makes the poll yield.
- [ ] Every WorkKind field declared; A3 re-run 5 times if the claim code is touched.
Reviewers: isolation-auditor, independent-reviewer.

## M3-07 Sync apply through Scheduling (origin sync) and first load
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-06 · Migration: no · Decisions: rows 1-7, PADR-006, 027
**Evidence:** done 2026-11-14. The sync entry (`src/platform/booking/external.ts`: bookings from Unite without occupancy rows; the ONLY importer is the applier, scanned by a test) and the applier (`src/modules/integration/unite-sync.ts`): PIN as the only way to a Contact, doctors and visit types that never block, PADR-027 status map, first load = origin `import` and NO business events (200 appointments, 0 events). External References are searchable, move on a merge, are deleted by an erasure. 000035 started (`current.sql`): an external booking may change doctor; a database guard refuses to move a resource link that holds occupancy rows. PADR-079 wording corrected: Contacts carry origin `sync` even in a first load.
Steps: `applyExternalAppointment` in `src/modules/scheduling/` (create, update, cancel, attendance; explicit start and end; no occupancy; system actor); Contact by PIN ref; first-load pass (origin `import`, no events) then `sync`; external wins on owned fields (CRM patch → 422 `field_owned_by_external_system`).
- [ ] First load of 200 simulated appointments: 200 bookings, 0 `booking.created` events, change entries origin `import`; the next snapshot's new appointment emits exactly one event, origin `sync`.
- [ ] Overlapping appointments for one doctor apply without 23P01.
- [ ] Repo rule: only `unite.*` kinds import the sync entry.
Isolation: an appointment never links to another tenant's Contact even with the same PIN. Reviewers: isolation-auditor, independent-reviewer.

## M3-08 Migration 000035: absence, mass-absence, rebook linking, grace hold
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-07 · Migration: **000035** (`external_operation`, `sync_attention_item`, `sync_state` read view) · Decisions: PADR-046 absence, rebook, grace; row 12
**Evidence:** done 2026-11-14. Absence never cancels: first absence = `missing_in_external` + a "missing" attention item (due an hour before the visit) that holds reminders; a later absence in a WIDE window (nightly, sweep) = needs attention; reappearing resolves both. Rebook linking: strong match (same Contact, Location, clinic, within 30 minutes of the cancellation detected, exactly one open Inquiry linked to the cancelled booking) links and the Inquiry follows; anything less certain is a possible-rebooking item. The engine holds EVERY trigger of a sync cancellation for at least 10 minutes (A4 test + mutation check). Tables `sync_attention_item`, `external_operation` and the read view `booking_sync_state` are in the PENDING 000035 (not yet committed).
Steps: `missing_in_external` → next complete snapshot plus wide sweep → needs_attention, never cancelled; reminders held while the staff task is open; mass-absence guard (>20% and ≥5); rebook within 30 min (same connection, PIN, Location, exactly one open Inquiry) → `linkRebooking`, else possible_rebooking item; the engine's minimum grace on sync cancellations.
- [ ] Mutation checks: guard off → alert absent; grace off → automation runs early; a missing booking's status stays unchanged.
Isolation: queue items tenant-scoped; cross-tenant resolve gives 404. Reviewers: migration-reviewer, isolation-auditor.

## M3-09 Operation records and write work kinds ("saved, waiting for Unite")
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-08 · Migration: no · Decisions: PADR-047, 005
**Evidence:** done 2026-11-14. `unite.write` (pool a): operation records in the caller's transaction, `submitting` committed before the call, reconcile before any resend (clinic, doctor, start, patient; two misses then ONE retry then a person), fresh read and the three outcomes for reschedule, attended or gone is never cancelled, one active operation per appointment (index + check), writes outrank polls, no personal data in the operation row or the work item (the patient is looked up when the write runs). 24 tests; mutation checks on the fresh-read conflict and on reconcile. No staff route sends a write: PADR-061 keeps the staff buttons at 422 on a Unite Location; this is the machinery for workflows and the assistant.
Steps: `unite.write` (pool a, ordering key per appointment) for create, reschedule, cancel, status update; the operation row in the same transaction as the CRM change and the outbox entry; `submitting` committed before the call; create timeout → `outcome_unknown` → reconcile before any retry; reschedule fresh read, re-fetch, three outcomes; cancel refused on APH; patient told only after the re-fetch confirms; `sync_state` on booking reads.
- [ ] A9 cases 6-9 and 18 on the database; a second active op on one appointment fails at the unique index.
- [ ] A crash between commit and call → the next attempt reconciles and never sends twice.
Isolation: op rows and the view under RLS. Reviewers: isolation-auditor, independent-reviewer.

## M3-10 Alerts and daily contract check
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-09 · Migration: no · Decisions: PADR-046 health bullets
**Evidence:** done 2026-11-14. `unite.watch`: ONE absence-of-success alert per Location after 30 minutes without a complete snapshot, cleared on recovery (state in `success_alert_at`); the daily contract check (clinics, doctors, a one-day window; shape failures alert, an auth failure makes the connection unhealthy); alerts are log events and counters with ids and codes only. 12 tests.
Steps: absence-of-success alert per Location (no complete snapshot in 30 min); unhealthy, unknown-status and mass-absence alerts through the logger plus counters; `unite.contract_check` daily reusing M3-04's shape validators.
- [ ] Clock-driven: 31 minutes without success raises one alert per Location (not per poll); recovery clears it.
Reviewers: independent-reviewer.

## M3-11 Available slots, PatientSearch, Finance simulator read
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-09 · Migration: no · Decisions: PADR-061, Q-008, 05e §13, row 13
**Evidence:** done 2026-11-14. Deviation from the plan: no route. The staff availability route keeps answering 422 on a Unite Location (decided in M2; PADR-061 puts adapter slots on the assistant's path), so `listExternalSlots` and `searchExternalPatients` (`src/platform/unite/query.ts`) are paced services for their future callers (M9 assistant, M12 import). PatientSearch never returns another clinic's patient, whatever the client answers. The consume-once money endpoint is named only in the simulator side of the adapter (scan test). 8 tests.
Steps: the availability service branches on the booking source (a Unite Location uses the adapter's slots, paced); PatientSearch by PIN within the clinic only; the Finance simulator windowed consume-once read with no persistence.
- [ ] The availability route on a Unite Location returns adapter slots; PatientSearch at clinic A never returns clinic B; the Finance second read is empty (simulator only).
Isolation: slots and patients resolved only through the caller's own binding. Reviewers: isolation-auditor.

## M3-12 Staff UI: connection settings page
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-05, M3-10 · Migration: no
**Evidence:** done 2026-11-14 (built and reviewed; ONE RED GATE; the review lows listed below were fixed afterwards: 503 wording, Replace credentials primary on a failing sign-in, banner names the connection, Location error tied to its field, Connect disabled while loading). Settings > Integrations > Unite: connection list, create and replace credentials (write-only: never in URL, storage, logs, errors or the DOM after save), pause and resume, bind and disconnect with a confirm, visit-type mapping, doctors list; every state designed; 52 specs in four schemes and at 390 px, 11 unit tests. `ui-reviewer`: no high or medium, eight lows (stale screenshots; every 503 is blamed on secret storage because the server reuses `database_unavailable`; Replace credentials should be primary when sign-in fails; the list banner does not name the connection; the Location error is not tied to its field; Connect is enabled while Locations load; one extra request per card; Disconnect is not yet on the confirm list). **The all-JavaScript bundle is 402.04 kB against the 395 kB budget (7.04 kB over; the Unite chunk is 8.5 kB gzip). The budget is the owner's to change; it was not raised.**
Steps: connection list, health, Location bindings, VisitType and doctor maps, pause/reconnect; designed states; i18n; the credential is write-only.
- [ ] Playwright spec for both tenants: loading, empty, 403, error, unhealthy banner; axe; keyboard; RTL. Reviewers: ui-reviewer.

## M3-13 Staff UI: queues and sync badge (plus M2 gap 5)
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-08, M3-09, M3-12 · Migration: no
**Evidence:** done 2026-11-14. Settings > Needs attention: one queue with the tabs "Needs a decision", "Possible rebookings" and "Resolved", resolve actions per kind, designed states; the `sync_state` badge on every booking answer in the booking sheet ("Waiting for Unite", "Needs attention", "Missing in Unite") with a link to the queue when the person may open it (a probe of the same permission), and "Ask a manager" when not; "Mark attended" and "Mark no-show" now ask for a confirmation (`docs/ui/DESIGN_SYSTEM.md`, `apps/web/COMPONENTS.md`). `ui-reviewer`: one medium (the cancel wording hid that the CRM booking is cancelled too) and eight lows; all fixed by the builder and re-checked: attention-queue, settings-unite, calendar, calendar-people, responsive and nav specs (396 passed; the picker-states screenshot test times out under three workers and passes alone, 4/4), `npx vitest run apps/web/src` 381 passed, lint and typecheck clean. The isolation of the queue routes is covered by `test/unite-attention-api.test.ts` (16) and the isolation audit of the attention routes (2026-11-14). **The all-JavaScript bundle is now 410.54 kB against the 395 kB budget (15.54 kB over: 7.04 kB before M3-13, 8.50 kB from M3-12 and M3-13 together). The budget is the owner's to change; it was not raised. Recommendation: raise it to 420 kB for M3, or split the Unite chunk behind its route (it is already lazy; the cost is shared code).**
Steps: needs_attention, missing and possible-rebooking queue screens (resolve, link, dismiss); the `sync_state` badge on bookings ("Saved, waiting for Unite", "Needs attention"); add "Mark attended" and "Mark no-show" to the confirm list in `docs/ui/DESIGN_SYSTEM.md`.
- [ ] A spec per queue with resolve flows; the badge reads states from the view. Reviewers: ui-reviewer, isolation-auditor (queue routes).

## M3-14 A9 on product code
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-11 · Migration: no
**Evidence:** done 2026-11-14. `docs/status/PROOFS.md` section "M3 re-run": each of the 19 A9 criteria against a database-backed test; A9 stays PARTIAL because the live proofs (Q-046 B) are the owner's.
Steps: a database-backed A9 suite over the work kinds and tables (all 19 cases plus first load and grace), five consecutive runs green.
- [ ] `docs/status/PROOFS.md` A9 row updated: "PASS on simulator and product code; live proofs Q-046 B open (owner)"; never reads as fully closed. Reviewers: independent-reviewer.

## M3-15 Exit: a simulated clinic day end to end
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-14 · Migration: no
**Evidence:** done 2026-11-14. `test/unite-clinic-day.test.ts`: a simulated day (10 steps) through the real registered kinds, the real HTTP client over a local fake, the secret store and real binding; green five times in a row. First-run jitter capped at 5 minutes (the nightly window first): the 10%-of-the-interval jitter had let the nightly window wait up to 2.4 hours after a bind.
Steps: one clock-driven test file walks a synthetic day for 3 Locations: first load; front-desk edits in the simulator; cancel-and-recreate (auto link and a possible-rebooking item); a CRM write with a lost response; an outage (auth failure, unhealthy, polls paused, alert) and reconnect; a concurrent edit → staff queue; an unknown status code.
- [ ] Every step asserts database state, events, feed origin and queue items; green five times. Reviewers: independent-reviewer.

## M3-16 Re-runs, independent review, close note
Status: done 2026-11-14 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-15
**Evidence:** done 2026-11-14. Re-runs: A1, A3, A4, A8, A9 five times, green (347 tests). Independent milestone review (7 findings, all fixed with tests and mutation checks) and two isolation audits of the M3 code (the second one's two mediums, fixed in `write.ts`). Full local `npm run ci` on 2026-11-14: every gate green except the web bundle budget (410.54 kB against 395 kB: the owner's decision, not raised); one load flake in `unite-clinic-day` (the change-feed numbering wait) was widened and the whole backend suite then passed (149 files, 2365 tests). The close note: `docs/status/M3-CLOSE.md`.
Steps: re-run A1 (new tables), A3 (5×, new kinds), A4 (sync-state guard), A8 (occupancy writer scan, Unite skip); write `docs/status/M3-CLOSE.md` (gaps, owner list: PADR-079 accept, PADR-041 region, AWS secret implementation, Q-046 B live proofs, Q-055 Finance); independent review with no open high or medium finding.
- [ ] The close note says plainly: simulated exit passed, M3 not go-live ready until Q-046 B.

## M3-17 The adapter against the vendor documents and the live sandbox
Status: done 2026-11-15 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-16 · Migration: no
**Evidence:** `docs/status/UNITE-CONTRACT-GAPS.md`. The vendor documents (v0.0.5, the Explorer reference, the handover note of the e-mail thread) and read-only sandbox calls showed that most wire names in the client were guesses. Fixed and tested: names, minutes for token life, dates-only list windows (oversized windows split by day), the cancelled list read together with the live one, slots path and shape, patient search, an update that sends the EMR's own patient record, the token-environment guard (`TEST` is the sandbox), the optional `initial_token` credential field, reconcile by PIN or mobile, `Exception` as a refused request, a doctor-less appointment. New `test/unite-wire-document.test.ts` (19 tests from the document's own sample bodies, mutation-checked on token life); the real client read 143 appointments, 672 slots and patient records from the sandbox. Open: visit types have no source in the list, name search, duplicate patients on create, the first-token host, key rotation (register section "Still open"). The credential form in the settings page has no `initial_token` field yet (the API accepts it).
- [x] No write was sent to the sandbox and no money endpoint was called.

## M3-18 The simulator, the poll and the first load follow the real Unite contract; the M3 close
Status: done 2026-11-15 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-17 · Migration: no
Owner answers (standing instruction "take the recommended option"; owner asked on 2026-11-15 to finish all of M3 autonomously): first load skips appointments that are already cancelled (rule widened, see below); visit types are not needed at launch (fallback service); the poll may do two reads per window; bundle budget: **left to the owner** (a gate change is never automatic).
Steps: (1) `UniteApi.getAllAppointments` reads ONE list per call (`{ cancelled: true }` for the cancelled list), `readBothLists` merges, poll, daily check and the write runner's fresh read call it through the pacer; (2) simulator: live and cancelled lists, `vanish` only as a fault, a create without a PIN that finds the patient by name and mobile (duplicate patients possible), the `request_refused` fault (HTTP 200 `Exception`), a fault on the cancelled list only; (3) synthetic fixtures shaped like the sandbox answers (`test/support/sandbox-shapes.ts`) and the local fake built from them; (4) an appointment that arrives already cancelled and was never known is not tracked (first load and later polls); (5) a live-write switch, off by default, and a scan that no product code can request a write; (6) PADR-079 amendment (PROPOSED); (7) the `initial_token` field and a clear environment label in the credential form; (8) the close note, the layman architecture document (`docs/architecture/UNITE_INTEGRATION_EXPLAINED.md`), status files.
**Evidence:** done 2026-11-15. Two lists read as two paced calls (`readBothLists`; a failure of either leaves the window unknown); the simulator and the local fake follow the contract, built on synthetic fixtures with the sandbox's names and types (`test/support/sandbox-shapes.ts`); an appointment that arrives already cancelled and was never known is not tracked; a live-write switch (off) and a scan that no product code can request a write; PADR-079 Amendment 1, PADR-046, PADR-047 (PROPOSED); the first-token field and a neutral environment badge. Reviews: `isolation-auditor` (no high or medium; lows recorded in M3-CLOSE 5d), `independent-reviewer` (findings fixed: pacer steal between the two reads with a real competitor test, empty-window answer, reconcile ignores cancelled appointments, owner list, plain-words document), `ui-reviewer` (two passes; all fixed). Mutation checks (rule broken on purpose, named test failed, restored): skip rule, write switch, two-list read, running-poll duplicate item, rebind. Local `npm run ci` on 2026-11-15: every gate PASS (lint, types, boundaries, repo rules, knowledge index, dependency audit, migrations and catalog, backend suite 154 files and 2,484 tests, web build, bundle budget at the owner's 420 kB, telemetry privacy, OpenAPI lint); the browser step is below.

## M3-19 The sync schedule is configurable by the tenant
Status: done 2026-11-15 (Claude Code, branch `m3-unite-adapter`) · Depends on: M3-18 · Migration: **000036** (committed with the owner's yes of 2026-11-15) · Decisions: PADR-046 amendment §13.4 (PROPOSED)
Owner instruction 2026-11-15: sync at particular times, configurable from the user's dashboard, instead of calling Unite all the time. Built as: a mode per connection (`continuous` default, `scheduled` at times and weekdays in each Location's zone, `manual`), "Sync now" (once in five minutes, every mode), set by `integrations.manage`.
Steps: (1) migration 000036 (expand only); (2) `schedule.ts` (pure); (3) poll and watch honour it (alert threshold, no daily check when manual); (4) `POST .../sync-schedule` and `POST .../sync-now`, OpenAPI, types; (5) tests: pure (DST, weekdays, zones), API (both tenants, 403, 404 byte-identical), poll, watch; (6) the "When to sync" panel and a line on the list card; (7) reviewers: migration-reviewer, isolation-auditor, ui-reviewer, independent-reviewer.
**Evidence:** done 2026-11-15. Migration 000036 (four columns, four named checks, column grant; `migration-reviewer`: one required fix and two recommended ones, all applied; supported schema range now 36). `src/platform/unite/schedule.ts` (pure): next planned run in each Location's own zone, daylight saving exact (a skipped hour is skipped, a repeated hour runs once; `parseZonedTime` was wrong at the clock changes and is fixed), the alert limit (longest planned gap plus 90 minutes; none for manual), what an administrator may send. The poll and the watch follow it; two routes (`sync-schedule`, `sync-now`) with OpenAPI. Tests: 21 pure, 11 API on the database (both tenants, 403, the same 404, running poll, rebind), 4 poll (incl. a schedule committed mid-poll), 4 watch, constraint tests in the A1 file. `isolation-auditor`: one HIGH (a schedule change or Sync now during a running poll queued a second item and could loop the poll), two mediums (the lock order, rebind under manual) and lows, all fixed with tests; mutation checks failed the named tests. `ui-reviewer`: three mediums and the lows, all fixed; the last re-check says ship (four small lows N1 to N4 are listed in M3-CLOSE 5d). Local `npm run ci`: backend and every other gate PASS; the browser step failed once on environmental stalls of the local dev server (connection resets and 30-second timeouts on different tests each run, a single spec took 10 minutes in one run and 6 seconds in the next); every failed test passes when run alone (see M3-CLOSE 5d for the reruns).

## Risks

- The sync entry bypasses the 422 rule and occupancy: the repo rule (only `unite.*` kinds) keeps it from becoming a back door.
- A wrong first-load marker would send years of reminders to real patients: A9 and the exit test assert zero events.
- The pacer under several workers depends on `for update skip locked` timing: test with a fake clock and real concurrency.
- The simulator's choices on the contradicted vendor behaviours (CVI vs vanish, partial vs full update) are guesses until Q-046 B.
- Doctor auto-create could duplicate resources on reconnect: the key is (connection, DoctorId).

## Deferred (and why)

The AWS secret implementation (infra off-limits), Finance persistence or a landed copy (Q-055), a staff "write to Unite" screen (PADR-061 makes those buttons 422), a PatientSearch UI, a full alerting component. M2-CLOSE gaps left out: break-glass step-up, export and screen (before the first real tenant), parameters for N and the hold, resource change on reschedule, quick booking from a Conversation (M4), ar/hi strings, erased free text, pen drag and clock changes, the Location selector.
