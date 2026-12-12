# Tasks — M9

Status: DONE 2026-12-12 (M9-01 found already built on main from before this session; M9-02 to M9-12 built, reviewed
and merged; M9-13 closes the milestone with `docs/status/M9-CLOSE.md`). Source: `docs/status/STAGE17.md` item 38
(name a milestone for A4 gaps (a), (g), (i)) and the "Ledsak comparison gaps" item (scope IP Restrictions and
Product Catalogue into M9); `docs/status/PROOFS.md` A4 row (line 14) and A4 gap table (lines 118-140); PADR-089
(`05f` §23, already closes the at-most-once half of gap (g) — not reopened here); PADR-017 (configuration
placement, `05a` 506-554); `docs/status/LEDSAK_COMPARISON.md` lines 44, 54, 65-69. Format follows
`docs/build/TASKS-M8.md`.

## Readiness

A4 is PARTIAL. Criteria (1)-(8) all pass; gap (g)'s at-most-once question is closed by PADR-089. What is still open
and bound to M9, in the proof's own words (`PROOFS.md:14`):
- **(a)** anchors on a date field and on an attendee-status time; the "time relative to a date field" trigger; the
  fast-path exit on a new booking; the "only when field X changed" trigger filter.
- **(i)** a staff-confirmed `rebooked` for one seat of a group session that goes on; a reason code on a seat Unite
  cancelled.

Independent of A4, two minor gaps from the Ledsak comparison are scoped here as new tenant settings (PADR-017):
IP Restrictions and a Product Catalogue entity.

## What already exists (do not rebuild)

- The automation engine (`src/platform/automation/engine.ts`), its guard catalogue (`consent`, `template_usable`,
  `contact_not_erased`, `missing_in_external`, `booking_active`, `not_rebooked`, business-hours and custom-field
  `condition` steps), and the trigger registry with `onLateEvent` per trigger (M6-04, M6-05).
- `booking_attendee.cancel_reason_code` (migration 000047, M6-04a): patient/clinic/rebooked, platform-defined,
  staff-settable on cancel, cascades on a whole-booking cancel. The gap is only the attendee-level `rebooked` write
  for one seat of a group session that goes on, and a reason on a Unite-origin cancel.
- Tenant-setting precedent: `src/platform/locale/settings.ts` (a Location's editable settings, validated field by
  field through `validateSettings`, stored per Location) and `src/platform/messaging/settings.ts`,
  `src/modules/inquiry/settings.ts` — the established pattern for any new tenant-configurable value: a typed
  settings shape, a validator that never lets a bad value reach the rest of the system, and storage on the owning
  module, not a generic "settings" table (PADR-017: configuration lives with the module it configures).
- `req.ip` is already made trustworthy by `config.trustProxyHops` (`src/platform/http/server.ts:93-98`): the one
  place an IP address can be read safely. IP Restrictions builds on this, not a second IP-reading path.
- `platform.location` (branches/clinics) already exists; Products/IP ranges are tenant-wide, not Location-scoped,
  unless the owner says otherwise (open question below).

**Not built:** any date-field or attendee-status anchor for a reminder; a "time relative to field X" trigger kind;
a fast-path short-circuit on `booking.created` (today's anchors only re-evaluate at wake-up); a trigger filter that
fires only when a named field actually changed; any write path that sets `rebooked` on one attendee of an ongoing
group session; a reason code on a Unite-origin attendee cancel; any IP-restriction table, enforcement point or
settings screen; any `product` entity, table, or reference from a Deal's line items.

## Owner decisions (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Branching | One branch `m9-triggers-and-settings` for the milestone, merged once by pull request (as M8). |
| 2 | Date-field anchor scope | **Corrected 2026-12-11 (test-writer found `booking_attendee` has no `checked_in_at` or `completed_at` column — only `attended_at`):** anchor on any date-typed custom field, plus `attended_at` as the one supported attendee-status timestamp. A free-text or computed-date anchor, and any other attendee timestamp, is out of scope (no such column exists yet). |
| 3 | Attendee-level `rebooked` for a seat of an ongoing group session | Staff action on the attendee row (`PATCH` on the attendee, `scheduling.manage`), mirroring the existing whole-booking rebooking link, audited the same way. |
| 4 | Reason on a Unite-cancelled seat | Staff adds the reason after the fact (Unite never sends one); same `cancel_reason_code` enum, write restricted to staff, never overwritten by a later sync. |
| 5 | IP Restrictions scope | Tenant-wide allow-list of CIDR ranges, enforced on authenticated API requests only (not the public health-check or webhook routes, which have their own source checks). A tenant with an empty list is unrestricted (opt-in, so no tenant is locked out by default). |
| 6 | Product Catalogue scope | A `product` entity (name, SKU, price, active flag) referenced optionally from a Deal's existing line items; no new pricing engine, no inventory, no tax rules — a lookup list, not a commerce module. |
| 7 | Migration number | The next free number at commit time. The owner's `db:commit` is needed; the agent asks again if the permission system refuses. |

Facts the owner must supply: none to start M9-01.

## Rules for every M9 task

- Tenant isolation on every new table and route (`/new-tenant-table`, `isolation-auditor`); another tenant's record
  answers like an unknown one.
- IP Restrictions is security-relevant (it can lock staff out or let an unauthorized network in): per AGENTS.md
  "always test" list, this gets real tests before the task is called done, no exceptions, no "known red."
- The attendee-level `rebooked` write and the Unite-cancel reason touch booking/patient data and the A4 proof: they
  get isolation tests and an A4 proof re-run, not deferred.
- Product Catalogue is a plain CRUD entity with no security or patient-safety edge: one test that it works, one
  that it refuses the wrong tenant/caller (AGENTS.md "test once, and move on"). No test-per-field.
- Migrations expand-only in `current.sql` → `migration-reviewer` → `db:commit` (owner's decision).
- Synthetic data only. `npm run ci` before done; commits of 2-3 files, author Seeram Sandeep, no AI or Co-Authored
  lines; screenshots never committed.

---

## M9-01 Date-field and attendee-status anchors (A4 gap a, part 1) — DONE (merged PR #167, before this session)
Status: done 2026-12-10 (branch, merged PR #167) · Depends on: none · Migration: no (new trigger logic, no new column) · Decisions: PADR-051, A4 gap (a)
Steps: (1) a trigger anchor kind that reads a date-typed custom field's value (or `attended_at`, the one
attendee-status timestamp that exists on `booking_attendee`) instead of the booking's start time; (2) the timer
computes the wait from that anchor the same way it does for a booking start, including re-anchoring when the field
value changes before the timer fires; (3) a field with no value or an unreadable field fails the guard closed (no
silent skip); (4) publishing a trigger anchored on a field the publisher cannot read, or a field from another
tenant, is refused with the same `unknown_field` code the existing field conditions already use — not a generic
`unknown` anchor-kind error.
- [x] A workflow anchored on a date field fires at the field's value, not the booking time.
- [x] Changing the anchor field before the timer fires re-anchors the wait (same mechanism as a booking reschedule).
- [x] A null or unreadable anchor field blocks the run with a named reason, never crashes or fires early.
Isolation: another tenant's custom field is never readable as an anchor, and is refused with `unknown_field` at
publish, not merely unreadable at runtime. Reviewers: isolation-auditor.

**Found already built (2026-12-11):** this session discovered M9-01 was fully implemented and merged to main via
PR #167 (`src/platform/automation/engine.ts`'s `wait_anchor` step, `conditions.ts`'s `fieldAnchorValue`,
`publish-check.ts`'s `assertAnchorsPublishable`) with its own test file `test/workflow-anchor-field.test.ts` —
this checkbox update is the only thing this session did for M9-01; the code itself predates this session's work.

## M9-02 "Time relative to a date field" trigger and the field-changed filter (A4 gap a, part 2)
Status: done 2026-12-12 (branch m9-02-field-changed-filter, merged PR #181) · Depends on: M9-01 · Migration: yes — 000054, `platform.business_event.data` (nullable jsonb, ids only) ·
Decisions: PADR-051, A4 gap (a)
Steps: (1) a trigger kind that starts when a named date field is set or changes, offset by a signed duration (before
or after); (2) a trigger filter "only when field X changed" so an unrelated field update on the same record does not
re-fire a trigger meant for one field; (3) both validated at publish against the field catalogue (unreadable or
unknown fields refused, as every other condition already is).
- [x] A trigger fires when its named field changes and not when a different field on the same record changes.
- [x] The relative-offset trigger computes the same wait forward and backward from the field's value.
- [x] Publishing a trigger on a field the publisher cannot read is refused (same rule as existing field conditions).
Isolation: none beyond M9-01 (no new table). Reviewers: isolation-auditor, migration-reviewer.

**Built as (2026-12-12):** step (1) is the M9-01 field anchor (a `wait_anchor` on a date field, signed offset); the
new test in `test/workflow-anchor-field.test.ts` proves it is the same wait forward and backward. Step (2): a
definition may carry `triggerFilter: { changedField: <entity>.cf_<32 hex> }` on a `contact.field_changed` or
`inquiry.field_changed` trigger (`src/platform/automation/engine.ts`). Those events are still ONE per update and now
carry `data.changedFields` (the catalogue ids of the fields the update really changed, from
`changedCustomFields` in `src/platform/fields/index.ts`; never a value or a field key). `startRuns` skips a filtered
workflow whose field is not in that list: no run row at all, not exited, not blocked. A workflow without a filter
behaves as before. Step (3): `assertTriggerFilterPublishable` (`publish-check.ts`) uses the same `publishableField`
as conditions and anchors, at publish, publishDraft and resume: a field the publisher cannot read, one that is not
there, an archived one or another tenant's answers `unknown_field`; a field of another record type `wrong_entity`. An
unindexed field is allowed (the filter reads no value); this is safe only because readability is checked before the
index. A filter on a trigger that is not a field-changed one is refused (`triggerFilter`, `not_available`).
Migration 000054: `platform.business_event.data` (nullable jsonb, small and coded, ids only); `EventInput.data` is
typed `{ changedFields?: string[] }` so it cannot widen to free text by accident. Schema `{min: 54, latest: 54}`:
every custom-field change writes the column and the workflow consumer reads it for every event. Tests:
`test/workflow-field-filter.test.ts`.

**Deploy-ordering constraint (migration-reviewer, accepted):** for this release, deploy the WORKER copies before or
together with the API copies, never after. An older worker ignores the unknown `triggerFilter` key, so while it is
still live a filtered workflow would start on ANY field change of its record (a message meant for one field could
reach a patient). The reverse case (an older API copy writes a field-changed event without `changedFields`) makes the
new engine start no filtered workflow; it is logged as `automation.filter_no_data` (warn, with the event id and the
number of filtered workflows), never silent. Put this on the release checklist.

**Known follow-up (out of scope for M9-02 as defined):** `triggerFilter` cannot yet be set over HTTP. The route
schema in `src/platform/automation/routes.ts` and `WorkflowDefinition` in `api/openapi.yaml` both accept only `steps`
(as for `syncGraceMs` and `emits`), so the filter works through the commands but not from the API or a builder UI.
Exposing it is an optional request property (not a breaking change for oasdiff); it needs its own task.

## M9-03 Fast-path exit on a new booking (A4 gap a, part 3)
Status: done 2026-12-12 (branch m9-03-fast-path-exit, merged PR #182) · Depends on: M9-01 · Migration: no · Decisions: PADR-051, A4 gap (a)
Steps: when a `booking.created` event is the trigger that started a run, evaluate the run's exit guards immediately
at start (today they are only checked again at wake-up), so a booking cancelled or rebooked in the gap between
trigger and the first wait is caught at once instead of waiting for the timer. This is a performance/correctness
tightening, not a new guard: it reuses the existing guard catalogue.
- [x] A booking cancelled in the same transaction window as its own trigger never schedules a wait (caught at start,
  not at wake-up).
- [x] A run that is not exited at start behaves exactly as before (regression: existing A4 tests still pass unchanged).
Reviewers: isolation-auditor (regression only, no new data access).

**Built as:** the guard check runs in `startRuns` (`engine.ts:1105-1124`), scoped to `ev.type === 'booking.created'`
only, right after the run row is inserted and before its timer is enqueued; a guard failure exits the run
immediately with the same `guard_failed`/`rebooked` codes the timer already used. A missing booking is left to the
timer as before (unchanged edge case, not a new gap). isolation-auditor: SAFE TO MERGE.
**Known edge, not fixed here:** a booking cancelled then reopened (a Unite sync transition) loses its reminder,
because the fast path now exits for good at start instead of waiting to see if the booking becomes active again by
wake-up. The reopen path already emits no event today, so this is a pre-existing gap the fast path makes permanent
rather than something it introduces; left as a known limitation for a later task if reopen-and-still-remind is
wanted.

## M9-04 Attendee-level `rebooked` for one seat of a group session (A4 gap i, part 1) — BUILT 2026-12-12 (branch m9-04-attendee-rebooked, migration 000055)
Status: done 2026-12-12 (branch m9-04-attendee-rebooked, merged PR #183) · Depends on: none · Migration: yes — a link from one attendee row to its rebooked replacement (mirrors the existing
whole-booking `rebooked_booking_id`, at attendee grain) · Decisions: PADR-051, A4 gap (i), owner decision 3
Steps: (1) migration: `booking_attendee.rebooked_attendee_id` (nullable, self-referencing, same tenant); (2) a staff
action (`PATCH` on the attendee, `scheduling.manage`) that links an attendee who left an ongoing group session to
their new seat, audited like the existing booking-level link; (3) the engine's `not_rebooked` guard reads this link
at attendee grain instead of standing in with a direct write (today's A4 test fakes this state — this task makes it
real).
- [x] Linking one attendee's replacement seat stamps `rebooked` on that attendee only; the other attendees in the
  same group session are unaffected.
- [x] The engine's `not_rebooked` guard drops a send for the rebooked attendee and still sends to the others (proven
  in two halves: the route stores exactly the seat-grain state the guard reads, and the A4 proof shows the guard on
  that state; the one end-to-end test through the route is M9-06's, which replaces A4's stand-in write).
- [x] Another tenant's attendee can never be named as the replacement.
Isolation: cross-tenant link attempt answers like an unknown attendee. Reviewers: migration-reviewer, isolation-auditor.

**Built as (2026-12-12):** migration 000055 adds `platform.booking_attendee.rebooked_attendee_id` (nullable uuid,
metadata-only), a composite foreign key `(tenant_id, rebooked_attendee_id) -> (tenant_id, id)` (the same shape as
`booking.rebooked_booking_id` in 000008, so a seat can never point at another tenant's seat even when written
directly), a CHECK that a seat never names itself, and a partial index `(tenant_id, rebooked_attendee_id) where not
null`. No grant change: `crm_app` has held UPDATE on the whole table since 000007. The table is small before launch,
so the key is added NOT VALID and validated in the same transaction (as 000053); on a large table both constraints
would be validated in a later migration. Schema `{min: 55, latest: 55}`: the new route writes the column and
`addAttendee` now clears it (with `cancel_reason_code`) when a person comes back, so this build fails (42703) on 54.
Route: `PATCH /v1/bookings/{id}/attendees/{attendeeId}` with `{ rebooked_attendee_id }` only (the code is never set
by hand), in `src/modules/scheduling/bookings.ts`; command `linkAttendeeRebooking` in
`src/platform/booking/commands.ts`. It needs manage rights on the leaving seat's Scheduling-owned Location; the seat
must be cancelled; the new seat must be the same person's, still live, and at a Location the caller can see. An
unknown seat, another tenant's seat and a hidden seat all answer the same 404. Linking stamps `rebooked` on that seat
only and is audited once (`booking.attendee_rebooked`, the seat id only). Repeating the same link is a no-op only when
both the link and the code are already there, so a link left behind by an older build cannot stop the code being
stamped again. Tests: `test/booking-attendee-rebook.test.ts` (7), including a direct write of another tenant's seat
id that the database refuses (23503).

**Reviews:** migration-reviewer: COMMIT, after the renumber from 54 to 55 once M9-02 took 54. Its fixable lows were
then fixed by the same agent in `d102035f` (the no-op guard and the database-level key test), so that agent was no
longer independent on that commit. **Done:** an independent-reviewer gave `d102035f` a fresh look and found the
logic correct with no regression, but flagged a MEDIUM gap — the re-stamp, no-op and clear-on-re-add behaviours had
no test, proven by three passing mutations. A test-writer closed it with one test (`75e43104`) that fails on all
three mutations; the PR merged with that fix included. Deploy note: during the rolling deploy an older copy that re-adds a
person keeps a stale link on the seat; nothing reads the link except the route, and the engine reads only the code,
so the worst case is a send that goes, never one that is silenced.

## M9-05 Reason on a Unite-cancelled seat (A4 gap i, part 2)
Status: done 2026-12-12 (branch m9-05-unite-cancel-reason, merged PR #184) · Depends on: M9-04 · Migration: no (reuses `cancel_reason_code`) · Decisions: A4 gap (i), owner decision 4
Steps: a staff-only route to set `cancel_reason_code` on an attendee whose cancellation came from Unite (which never
supplies a reason); refuses to overwrite a reason the clinic already set; a later Unite sync never clears or
replaces a staff-set reason.
- [x] Staff can add a reason to a Unite-origin cancelled attendee; a second Unite sync of the same booking does not
  erase it.
- [x] The route refuses to change a reason that is not a Unite-origin cancel (no silent overwrite of a clinic-set one).
Isolation: another tenant's attendee answers like an unknown one. Reviewers: isolation-auditor.

**Built as:** extends M9-04's `PATCH /v1/bookings/:id/attendees/:attendeeId` with an optional `cancel_reason_code`
(`patient`/`clinic` only, never `rebooked`) instead of a new route, since both are attendee-level staff edits on the
same resource (`oneOf` in the body schema: exactly one of `rebooked_attendee_id` or `cancel_reason_code`). The real
blocker was the route's existing Unite-ownership check (422 on any Unite-bound Location) refusing the whole route;
`manageLocation` now takes an `{externalOk}` option, true only when the request is setting a reason, so a reason can
be added on a Unite-owned Location while the `rebooked_attendee_id` link (M9-04's own feature) still correctly gets
422 there (regression-tested). `setAttendeeCancelReason` (`src/platform/booking/commands.ts`) refuses a non-cancelled
seat (400) and refuses to overwrite any existing code, whether `patient`, `clinic` or `rebooked` (400 `already_set`,
never reveals which code is already set). The Unite sync side (`external.ts`) needed no change: it already only
clears a reason when the seat's status moves away from cancelled, never on a repeat poll or time change.
isolation-auditor: SAFE TO MERGE, 2 LOW findings accepted as-is (writing a reason doesn't re-check Contact
visibility, matching the existing per-seat cancel route's same gap; a body-schema edge already structurally refused
by `maxProperties` has no direct test).

## M9-06 A4 proof re-run on product code
Status: done 2026-12-12 (branch m9-06-a4-proof-rerun, merged PR #185) · Depends on: M9-01 to M9-05 · Migration: no · Decisions: PADR-073
Steps: extend `test/proofs/a4-workflow.test.ts` for the three closed gap-(a) parts and the two gap-(i) parts; re-run
A4 five times in a row; update `docs/status/PROOFS.md`'s A4 row to say which gap-(a) and gap-(i) items are now
CLOSED (none of A4's other seven criteria are touched by this milestone, so they are not expected to move).
- [x] A4 moves from PARTIAL-with-named-gaps to PARTIAL-with-fewer-gaps, honestly stated: what remains open (if
  anything beyond this scope) is named in `PROOFS.md`, not silently dropped.
- [x] Five consecutive green runs recorded as evidence.
Reviewers: proof-runner, independent-reviewer.

**Built as:** extended `test/proofs/a4-workflow.test.ts` from 66 to 71 tests, replacing the old raw-SQL stand-in
for `rebooked` with the real `linkAttendeeRebooking` call and adding real end-to-end coverage for the attended-time
anchor (M9-01), a date-field anchor plus the `triggerFilter` (M9-01+M9-02), the fast-path exit on `booking.created`
(M9-03, proven safe by switching that one trigger's fixture guards to the real production ones and confirming all
66 older tests still pass unchanged), the attendee-level rebooking link through the real HTTP PATCH route (M9-04),
and a Unite-cancelled seat's staff-set reason surviving repeat syncs (M9-05). proof-runner: PASS, 5 clean runs
(71/71 each), fixed a stale test count in `PROOFS.md`. independent-reviewer: PASS with one MEDIUM — the
attended-time test could not tell "anchored on `attended_at`" apart from "anchored on the run's start time" since
both landed on the same instant; fixed by moving the clock 10 minutes between marking attendance and draining, so
the two times genuinely diverge (re-verified: reverting the fix makes the mutation the reviewer used pass again).
Also fixed a minor test precision gap (each left seat's notice is now checked under its own run, not the first
run found for the workflow). `docs/status/PROOFS.md`'s A4 row states, item by item, what the M9 milestone closed
and what stays open (date-only fields, `triggerFilter` over HTTP, the worker-before-API deploy order, a
cancel-then-reopen losing its reminder, the funnel not yet reading the attendee-level link) — A4 stays PARTIAL,
not relabelled PASS, since criteria outside M9's scope were never touched.

## M9-07 Migration: IP allow-list table — DONE 2026-12-11 (branch m9-07-ip-allowlist)
Status: done 2026-12-11 (branch m9-07-ip-allowlist) · Depends on: none · Migration: yes · Decisions: PADR-017, owner decision 5
Steps: `platform.tenant_ip_allowlist` (tenant_id, cidr, label, created_at; RLS forced, standard policy, unique on
(tenant_id, cidr)); a small validated-settings module (`src/platform/security/ip-allowlist.ts`, following
`locale/settings.ts`'s pattern: typed shape, `validateSettings`, never a free-text CIDR reaching the enforcement
point unchecked).
- [x] `db-catalog` passes; RLS forced with the standard tenant policy; `migration-reviewer` has no open high or medium.
- [x] An invalid CIDR is refused by the validator before it reaches the table.
Reviewers: migration-reviewer, isolation-auditor.
Built as: `platform.tenant_ip_allowlist(tenant_id, id, cidr [native cidr type], label, created_at)`, primary key
(tenant_id, id), unique (tenant_id, cidr), schema_version bumped to 50. `src/platform/security/ip-allowlist.ts`
validates CIDRs with a hand-written parser (no new dependency) before any insert; errors carry only field:code pairs,
never the address. A1 proof: `test/proofs/a1-m9-ip-allowlist.test.ts`. Migration committed as **000050** (shared
with M9-08/M9-09's additions on the same table). Not wired to any route by this task — that is M9-08.

## M9-08 IP allow-list enforcement — DONE 2026-12-11 (branch m9-08-ip-enforcement, merged PR #171)
Status: done 2026-12-11 (branch m9-08-ip-enforcement, merged PR #171) · Depends on: M9-07 · Migration: no · Decisions: PADR-017, owner decision 5
Steps: a request-pipeline check, placed after `req.ip` is made trustworthy by `trustProxyHops` (`server.ts:93-98`,
not a second IP-reading path), that refuses an authenticated request from an address outside the tenant's allow-list
when the tenant has at least one entry; an empty list means unrestricted (opt-in); the health-check and webhook
routes are explicitly out of scope (they have their own source checks) and must not be covered by this gate.
- [x] A tenant with an empty allow-list is unaffected (regression: every existing auth test still passes unchanged).
- [x] A request from outside a configured allow-list is refused (403, not a silent 404 — this is a security control,
  the caller should know why, unlike a tenant-isolation 404).
- [x] A request from inside the allow-list, and from a tenant with no list at all, succeeds.
- [x] Webhook and health-check routes are provably untouched by this check (named test, not just "no complaint").
Isolation: one tenant's allow-list can never affect another tenant's requests. Reviewers: isolation-auditor
(security-relevant: per AGENTS.md "always test" list, this needs real green tests before the task is done).

Built as: the gate sits inside `db.withTenant` in `src/platform/http/auth.ts`, reads the tenant's list with
`listIpAllowlist` (M9-07's module), and refuses with a new Problem code `ip_not_allowed` (403) that leaks no
address, CIDR or label. Fails closed on any DB error. `SUPPORTED_SCHEMA.min` raised to 50, since every authenticated
request now reads `platform.tenant_ip_allowlist` (isolation-auditor H1 — a build on schema 49 would 500 on every
request, not just fail to see the feature; fixed before merge). 14 tests in `test/http-ip-allowlist.test.ts`, all
green, plus the exact-code assertion isolation-auditor asked for (L6). isolation-auditor found no isolation
problems — tenant A's list cannot affect tenant B's request, confirmed under concurrency.

Owner-decision gaps flagged by isolation-auditor, deliberately left for a later task (not required by this task's
4 criteria, no tenant-data exposure in any of them):
- Sign-in, OTP and invite redemption are not gated — a caller outside the list can still sign in and spend a
  one-use invite, then gets 403 on every call after. Confusing UX, not a security hole.
- `POST /v1/auth/switch` checks the *current* tenant's list, not the target tenant's — a user outside tenant A's
  list but inside tenant B's gets refused when trying to switch into B, and has to sign in again instead.
- Logout is itself refused from outside the list, so the session and cookie are not cleared (it stays live if the
  caller's address returns inside the list within the idle window).
- IPv4-mapped IPv6 CIDR blocks (`::ffff:a.b.c.d/nn`) never match an IPv4 peer — fails closed (locks out, not a
  security risk) but could surprise an admin who saves one.
Go-live checklist item: `CRM_HTTP_TRUST_PROXY_HOPS` must exactly match the real number of trusted proxies in front
of the app before any tenant turns this feature on — set too low, the allow-list sees the load balancer's address
for everyone; set too high, a client can spoof an allowed address via `x-forwarded-for`.

## M9-09 IP Restrictions settings screen — DONE 2026-12-11 (branch m9-09-ip-restrictions-ui)
Status: done 2026-12-11 (branch m9-09-ip-restrictions-ui, merged PR #174) · Depends on: M9-08 · Migration: no (plus one small grant, see below) · Decisions: PADR-070 staff UI
Steps: Settings > Profile > IP Restrictions (`security.manage` or the equivalent tenant-admin permission): list,
add, remove CIDR entries; a clear warning before saving a list that would exclude the current user's own address
(so an admin cannot accidentally lock themselves out); all states; strings through i18n; run `modern-web-guidance`
first.
- [x] Saving a list that excludes the caller's current address requires an explicit confirmation step.
- [x] Playwright: accessibility in light theme, keyboard; one sample screen is enough per AGENTS.md's testing budget
  (no per-theme, per-direction repeats for this screen; 11 tests, one over the usual 10-test ceiling — noted below).
Reviewers: ui-reviewer.

Built as: a new management API (M9-09's own scope gap, not a separate task — M9-08 only built read-only
enforcement) at `GET/POST/DELETE /v1/security/ip-allowlist`, permission `security.manage` registered in the
platform catalogue, new 409 Problem code `ip_lockout`. Needed one small migration addition on top of M9-07's table:
`grant delete on platform.tenant_ip_allowlist to crm_app;` plus a `lock_timeout` guard, both reviewed clean by
migration-reviewer (COMMIT verdict) — committed as migration 000050 and merged to main (PR #174).

Owner decision taken mid-build: confirmation now fires whenever a change could cut off OTHER staff, not just the
caller — adding the very first range (0→1, previously unrestricted) or removing a range while others remain
non-empty (2→1) both confirm; removing the last range, or adding to an already non-empty list, do not (these only
loosen or purely add, never reduce anyone's access). `docs/ui/DESIGN_SYSTEM.md`'s "Confirming an action" list
reflects this.

Test count is 11 for this one screen (over AGENTS.md's 10-test guideline by one) — kept an older removal test
alongside its rewritten replacement rather than delete it in this task; genuinely two different paths through the
same confirmation dialog, not padding.

ui-reviewer found 4 Medium findings (misleading post-lockout error state; an accessibility workaround that masked
a test-locator collision and opened a request race; the scope-of-confirmation gap now fixed by the owner decision
above; two gaps in the new shared `useWrite` options' test coverage and signature) — all fixed and re-verified.
Three Low findings left as follow-up, not blocking: this screen uses the bare `Table` primitive instead of the
`DataTable` every other Settings list uses; address text in RTL sentences isn't bidi-isolated; one unused export.

independent-reviewer then cross-checked M9-07/08/09 together (not required by any single task, done because the
pieces interact) and found a real self-lockout trap: the screen's confirmation for "this could cut off other staff"
was sending the change pre-acknowledged, so the server's precise per-caller check never actually ran except on a
stale list — the confirmation step was real on screen but not enforced underneath. Fixed: the "affects others"
confirm now sends unacknowledged first; only a genuine 409 `ip_lockout` from the server opens the precise
"you will lock yourself out" dialog that then needs its own confirmation.

Owner decision taken on the reviewer's wider finding — a tenant admin can still deliberately confirm their own way
into locking out the whole tenant (staff included), with no code-level escape hatch — keep that design (it is the
admin's deliberate choice, same as other destructive settings), but close the "then what" gap:
- `CRM_HTTP_TRUST_PROXY_HOPS` now must be set explicitly before the API starts in production (an unset value — not
  an explicit `0` — refuses to start), and the server also warns (`security.caller_ip_internal`, no address logged)
  whenever a caller's address looks internal in production even at hops 0, which is the most likely way a tenant
  would silently brick itself on a misconfigured load balancer.
- A new audited ops-only recovery command, `npm run ops:clear-ip-allowlist`, clears one named tenant's list (dry-run
  by default, `--yes` required, tenant name/state shown before destructive confirmation, one audit row per use, no
  personal data, not reachable via any HTTP route or permission) plus a runbook at
  `docs/runbooks/ip-allowlist-lockout.md` that requires calling back a tenant admin on file (not a contact supplied
  in the ticket) and a second operator's confirmation before clearing — the allow-list exists to stop exactly the
  kind of caller who would otherwise ask for it to be cleared.
Both the screen fix and the recovery tool were themselves isolation-audited (migration-reviewer-equivalent scrutiny
for the ops tool, since it deletes real tenant data outside the normal request path) with no remaining High or
Medium findings.

## M9-10 Migration: product entity
Status: done 2026-12-11 (branch, merged PR #177) · Depends on: none · Migration: yes · Decisions: PADR-017, owner decision 6
Steps: `platform.product` or a module-owned table (tenant_id, name, sku, price, currency, active; RLS forced,
standard policy; unique on (tenant_id, sku) when sku is set) under whichever module owns Deal line items today
(read `src/modules/deal/` first to place it correctly, per PADR-017's "configuration lives with the module it
configures" and the one-module-per-table rule — do not create a new top-level module for a lookup list unless the
existing Deal module cannot own it).
- [x] `db-catalog` passes; RLS forced with the standard tenant policy; `migration-reviewer` has no open high or medium.
- [x] A duplicate SKU inside one tenant is refused; the same SKU in two tenants is fine.
Reviewers: migration-reviewer, isolation-auditor.

**Built as (2026-12-11):** `deal.product` (tenant_id, id, name, sku nullable, price_minor, currency, active,
created_at), owned by the Deal module — same schema as `deal.deal`, `deal.deal_party`, `deal.subject_link`. This is
where M9-11 will add a `product_id` column on `deal.deal` (owner decision: single optional column, no new line-item
table — the task text's "Deal's existing line items" never existed as a built concept; `deal.deal` only carries one
flat `amount_minor`/`currency` pair). Money follows the repo's existing convention (`price_minor` bigint, not
`numeric`), not the task's literal "price" wording. `unique (tenant_id, sku)` is a plain unique index (NULLs stay
distinct, so many products can have no SKU); a CHECK refuses a blank/whitespace SKU. Grants are select+insert only
(no update/delete yet — M9-11 adds a column-level update grant for `active`). Migration committed as **000052**,
schema bumped to 52 (`SUPPORTED_SCHEMA.min` stays 51 — nothing reads this table yet). isolation-auditor's review
found the RLS policy runs before the unique index, so a cross-tenant SKU-probe insert gets 42501 (RLS), never 23505
— no side channel; a test pins this. 11 tests in `test/proofs/a1-m9-product.test.ts`. Full suite: 296 files, 4989
tests, 0 failures. PR #177.

## M9-11 Product CRUD and optional Deal line-item reference
Status: done 2026-12-11 (branch, merged PR #178) · Depends on: M9-10 · Migration: yes (corrected 2026-12-11 — see note) · Decisions: owner decision 6
Steps: create/read/update/deactivate routes for products (staff permission on the owning module); `deal.deal` gains
an optional `product_id` reference (additive column, no breaking change to the API); referencing a deactivated or
another tenant's product is refused.

**Correction (2026-12-11):** the task text's "Migration: no" is wrong — adding `deal.deal.product_id` is a schema
change, and deactivating a product needs a column-level UPDATE grant on `deal.product` (M9-10 granted select+insert
only). Also "a Deal's existing line-item shape" never existed as a built concept (`deal.deal` only ever carried one
flat `amount_minor`/`currency` pair, confirmed when M9-10 was researched) — the owner's actual decision is a single
optional `product_id` column directly on `deal.deal`, not a new line-item table.
- [x] A product can be created, listed and deactivated; a deactivated product cannot be newly referenced by a line
  item (existing references are untouched — history is not rewritten).
- [x] A line item can reference no product (free-text line, unchanged behaviour) or a product of the caller's own
  tenant only.
- [x] oasdiff: no breaking change in substance (additive field + new paths), but `Deal` has `additionalProperties:
  false` so adding `product_id` to the response trips oasdiff's literal check — 3 lines added to
  `api/oasdiff-ignore.txt`, owner-approved, same pattern as M2-08 and the pre-M9 hotfix.
Isolation: another tenant's product can never be referenced. Reviewers: isolation-auditor.

**Built as (2026-12-11):** tenant-wide (no Location) CRUD at `GET/POST /v1/products`, `PATCH /v1/products/:id` in
`src/modules/deal/products.ts` + `product-routes.ts`, reusing the existing `deals.view`/`deals.manage` permission
keys (no new permission key). `deal.deal` gains a nullable `product_id`, validated by a new `assertProduct` helper
in `commands.ts` (mirrors `assertLocation`/`assertMembership`): null skips; unknown or another tenant's product
gives `bad('product_id','unknown')` (same answer either way — RLS makes them indistinguishable, which is the point);
inactive gives `bad('product_id','inactive')`. The inactive check runs ONLY when `product_id` is newly set or
changed — an update that leaves it alone never re-validates, so a product deactivated after a Deal already named it
does not break that Deal (the "existing references are untouched" criterion). `assertProduct`'s select uses
`.forShare()` to close a race an isolation-auditor found (a deactivation landing between the check and the write).
Migration 000053: `deal.product` gains `version`/`updated_at` (for If-Match), `deal.deal` gains the nullable
`product_id` with a composite FK `(tenant_id, product_id) → deal.product (tenant_id, id)` — the DB-level backstop
below the app check, confirmed refusing a cross-tenant pointer even written directly (23503). `sku` is deliberately
excluded from `deal.product`'s update grant (immutable once set, same reasoning as `contact.tag_definition.code`).
`SUPPORTED_SCHEMA.min` moves to 53 (not just `latest`, unlike M9-10) — this build reads the new columns
unconditionally (`createDeal` always writes `product_id`; the product routes read `version`), caught by
migration-reviewer's first pass. isolation-auditor: SAFE TO MERGE, two Lows (the race, now fixed; a missing
Location-scoped-manager-refused test, now added — 10/10 in `test/product-api.test.ts`). Full suite: 297 files, 5002
tests, 0 failures. PR #178.

## M9-12 Product Catalogue settings screen
Status: done 2026-12-11 (branch, merged PR #179) · Depends on: M9-11 · Migration: no · Decisions: PADR-070 staff UI
Steps: Settings > Customization > Products: list, add, edit, deactivate; all states; strings through i18n; run
`modern-web-guidance` first.
- [x] Playwright: accessibility in light theme, keyboard (one sample screen, per the testing budget).
Reviewers: ui-reviewer.

**Built as (2026-12-11):** Settings > Customisation > Products (the app spells it "Customisation", kept consistent
with the "Words"/"Custom fields" pages already in that group) — `apps/web/src/screens/settings/products.tsx`,
modeled on `choice-list.tsx`'s list+sheet structure adapted for Products' richer shape. List, add/edit via a
FormSheet, deactivate/reactivate with no confirm dialog (reversible, matches the ChoiceList precedent), duplicate-
SKU field error, money via `formatMoney`/`parseMoneyInput` (no float math), currency as a free-typed 3-letter code.
No new component — reuses `SettingsPage`, `RecordList`, `DataTable`, `FormSheet`, `FormField`, `Badge`, `Button`.
9 Playwright tests (light theme, LTR only, under the 10-test budget): ordering, empty state, create, validation,
edit, deactivate/reactivate, forbidden state, axe (list + open sheet), keyboard.
ui-reviewer ran three passes: first found 1 High (row actions off-screen at 1280px with a long name) + 4 Medium
(hand-typed "deal" instead of `entityLabel`, two instances of copy promising an unbuilt feature or stating something
inaccurate, a 412 conflict leaving the user stuck with no recovery, lost focus after creating the first product
from the empty state) — all fixed. Second pass found the name-wrap fix didn't cover a long SKU or a no-space name,
plus two smaller gaps in the 412-recovery fix (lost focus after Reload, form-shaped wording for a one-click toggle)
— all fixed. Third pass confirmed all fixes hold with no regressions. Final verdict: SHIP. One optional polish note
left open (a short SKU can visually break at its hyphen while the 412 message is showing, cosmetic only) — not
blocking, not actioned. Full checks clean: typecheck, lint, boundaries, bundle budget (entry 139.44 kB/170 kB, all
JS 538.54 kB/550 kB). PR #179.

## M9-13 Exit: review, close
Status: done 2026-12-12 · Depends on: M9-01 to M9-12 · Migration: no · Decisions: STAGE17.md item 38, LEDSAK_COMPARISON.md items 1-2
Steps: `docs/status/M9-CLOSE.md` (readiness table, any named gaps, owner list); independent milestone review;
`/stage-close M9`.
- [x] `node tools/orchestrate/run.ts milestone M9` has no FAIL; `npm run ci` green except named known reds.

**Built as:** `docs/status/M9-CLOSE.md` (readiness, every named gap, the owner-decision list). Independent
milestone review found 2 MEDIUM findings (a missing rolling-deploy safety test for M9-02's filter; a stale
`PROOFS.md` claim), both fixed and re-verified the same day — see M9-CLOSE.md section 7 for the full verdict and
every LOW finding, including one new gap the review surfaced (`automation.filter_no_data` and the engine's other
log lines never actually reach a log in production, because `buildRuntime` has no logger wired in — the safety
skip itself is correct, only the warning is silently swallowed; named as owner item 4, not blocking). Fixed a
stale commit note in M9-07 and added per-task `Status:` lines across M9-01 to M9-12 so
`node tools/orchestrate/run.ts milestone M9` reads the milestone correctly (it originally read 0 of 13 done
because the file had no `Status:` lines at all, only header suffixes and checked boxes).

## Risks

- A fast-path exit (M9-03) that is evaluated wrong could drop a run that should have continued: it is additive to
  the existing guard check, not a replacement, and the regression test (existing A4 suite unchanged) is the main
  defence.
- IP Restrictions (M9-08) is the kind of control that fails unsafely in two different directions: too strict locks
  staff out, too loose is a false sense of security. The lock-yourself-out confirmation (M9-09) and the "empty list
  = unrestricted, opt-in" default (M9-08) are the two chosen mitigations.
- Product Catalogue scope creep: the temptation is to add pricing rules, tax, or inventory. Owner decision 6 fixes
  the scope at a lookup list; any larger request should come back as a new decision, not grow inside M9.

## Deferred (and why)

Other M9-tagged rows in `LEDSAC_COMPARISON.md` (Company Details, Notification preferences, API Configurations,
Custom Fields, Field Config, Pipeline Management, Staff Management, Lead Distribution, General Settings, Activity
Forms, Customization) are marked EXCEED or MATCH already — they are organisational "settings" mapping notes, not
gaps, and are not re-opened here. Custom Entities (Ledsak gap 3) stays a later-stage item per the comparison
document's own call. STAGE17.md item 44(a) (the Unite erasure-return bug) is a separate, more urgent item — it is
not part of M9's scope and should not wait on this milestone's build order.

## Owner judgment calls in this draft (flagged, not decided)

1. Whether IP Restrictions should be tenant-wide or per-Location — recommended tenant-wide (decision 5) since
   Ledsak's screenshot shows one list per tenant-admin account, not per branch.
2. Whether the Product entity needs a "category" or "tax code" field at launch — recommended no (decision 6, a bare
   lookup list); add later if a real tenant asks.
3. Whether the attendee-level rebooking link (M9-04) should also flow back into the funnel/rollup counts that today
   count rebookings from `booking.rebooked` — out of scope for this draft; flagging it so it is not silently missed
   when M9-04 lands (the A4 row itself already notes this limit exists today).
