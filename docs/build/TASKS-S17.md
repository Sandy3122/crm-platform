# Tasks — Stage 17: Foundation and Proofs (remaining work)

Active task file for Stage 17. Use `/next-task` (or `/next-task S17-NN`). Status values: `todo`, `in progress (<tool>)`,
`done (<date>)`, `blocked (<reason>)`. A task is done only when every acceptance criterion has evidence written under it.
Proof criteria come from `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §2(a); look them up there, they govern.

Owner inputs for this stage: none blocking until S17-18 (GitHub repository, Q-054). Synthetic data only.

---

## S17-01 Run proof A5 and commit the pending migration
Status: done 2026-10-21 (Claude Code; evidence in docs/status/PROOFS.md A5; migration 000002 committed) · Depends on: — · Context: PADR-043, 049, 016 (locator); `src/platform/feed`, `src/platform/events`
Steps: run `npx vitest run test/proofs/a5-change-feed.test.ts` five times; fix failures (code or test, never weaken a
criterion); `migration-reviewer` on `migrations/current.sql` (parts 2–4); `npm run db:commit -- --message "..."`.
Acceptance:
- [ ] A5 criteria proven: late commit delivered with no gap; restore- and migration-origin entries appear; no personal
      data in entries; expired cursor → cursor_expired (410 at the API in S17-07); sequencer runs while paused.
- [ ] Outbox: event and consumer items commit or roll back with the change; consumers run once.
- [ ] Five consecutive green runs; `docs/status/PROOFS.md` A5 row updated with evidence.
- [ ] Migration committed (hash), catalog check OK, `migrations/current.sql` empty.

First-run evidence (2026-10-17, Claude in the Stage 17 workspace): 4 of 7 tests pass and 3 fail — details and leads in
the A5 row of `docs/status/PROOFS.md`. Start with the late-commit test: it fails at exactly the 10 s
idle-in-transaction limit, so check whether the slow transaction waits on something that only happens after it
commits.

## S17-02 Own-words check: Observability
Status: done 2026-10-21, score 3/4 · Depends on: — · gate for S17-03, S17-04
Run `/own-words-check Observability` (topic: what the platform must log and measure, and what must never appear,
for one booking reminder that silently never went out). Record the score in `docs/status/STAGE17.md`.

## S17-03 Platform logger, metrics and traces
Status: done 2026-10-22 (Claude Code; npm run ci green except the known dependency audit, S17-20) · Depends on: S17-02 · gate: own-words Observability · Context: PADR-059 A (Part 2), 05e §2.7 fix 4,
PADR-020, blueprint section on observability (DOC_MAP)
Acceptance:
- [x] `src/platform/log`: event codes instead of free-text messages; field names from an allow-list (type-level and
      runtime); `tenant_id` and `correlation_id` on every line; central redaction of phone, e-mail and token patterns;
      JSON output via pino.
- [x] Metric helper (counters, histograms) with a label allow-list (no personal data or free text in labels); trace
      helper with an attribute allow-list.
- [x] Work queue `onOutcome` emits metrics: outcome per kind and pool, claim latency, oldest due item age per pool.
- [x] A lint/repo rule forbids `console.*` and direct `pino` use outside `src/platform/log`.
- [x] Tests for redaction and allow-lists; `npm run ci` green.

Evidence: `src/platform/log/log.test.ts` (redaction, allow-lists, event codes, metrics, traces), `test/work-telemetry.test.ts` (outcome, claim latency, oldest due age on real PostgreSQL), `test/repo-rules.test.ts` (console and pino rules fail on purpose). A3 run 5 times after the claim SQL gained `not_before`: 12/12 each time.

## S17-04 Telemetry privacy scan and proof A11
Status: done with partial A11 2026-10-22 (Claude Code; Keycloak events and load-balancer/WAF logs not yet scannable, see PROOFS.md A11) · Depends on: S17-03 · Context: PADR-057 A6 (amended), 059 A, 05e §2.7 fix 4
Acceptance:
- [~] `tools/checks/privacy-scan.ts` scans (app logs, metrics, traces, errors, PostgreSQL log: done; Keycloak: scanner ready, no event source in CI yet), after the test suite: application logs, metric labels, trace attributes,
      error reports, PostgreSQL logs (test cluster with `log_error_verbosity = terse`, JSON log output) and Keycloak
      events (CI) — for phone and e-mail patterns, synthetic patient names from the fixtures, message text and search
      text.
- [x] Mutation cases: planting each kind of personal data in each channel makes the scan fail.
- [x] Wired into `npm run ci` and the CI `database` job; A11 recorded in PROOFS.md.

## S17-05 Own-words check: liveness
Status: done 2026-10-22, score 3/4 (Claude Code) · Depends on: — · gate for S17-06
Run `/own-words-check liveness` (topic: liveness vs readiness when Unite or the database is slow). Record it.

## S17-06 HTTP server, liveness and readiness
Status: done 2026-10-22 (Claude Code; npm run ci green except the known dependency audit, S17-20; migration 000003 committed) · Depends on: S17-05, S17-03 · gate: own-words liveness · Context: PADR-055 F, 059, 025; 06b Stage 16
check 5
Acceptance:
- [x] Fastify server in `src/platform/http` with graceful shutdown (stop accepting, finish in-flight, close pools).
- [x] Liveness answers from the process only (event loop responsive); never checks the database or a vendor.
- [x] Readiness: database reachable through the app pool and schema version in the supported range (latest committed
      migration known to this build); never a vendor.
- [x] Tests: liveness stays up while the database is down; readiness goes down; a simulated vendor outage changes
      neither.

Evidence: `test/http-health.test.ts` (9 tests, real PostgreSQL 18). Decisions made here (no PADR needed):
- Paths `/livez` and `/readyz`, outside `/v1`, no tenant, token or cookie. No HTTP shutdown endpoint. Default bind
  `127.0.0.1`; deployments set `CRM_HTTP_HOST`, and the load balancer must expose only these two paths internally,
  never through the public listener once `/v1` exists.
- Schema version: `platform.schema_version()` (migration 000003, pending commit) instead of reading graphile-migrate's
  table (absent in test databases, couples the app to the migrator). Range = `version >= min` (`src/platform/db/schema-version.ts`);
  min = 3 because a database without the function cannot report a version. Raise `min` only when a build needs a migration.
- Shutdown: readiness 503, listener stops, in-flight finish (25 s bound), keep-alive closed, pools closed.
Open follow-ups: (1) every migration must replace `schema_version()`; a test checks a pending migration does, but
generating it after each migrate run (`tools/db/migrate.ts`) would remove the convention. (2) Readiness queries can pile
up on a slow database (bounded by the statement timeout); add a short cache if probes show it. (3) The vendor-outage
test is by construction only.


## S17-07 Request pipeline, errors, OpenAPI, A1 API part
Status: done 2026-10-22 (Claude Code; npm run ci green except the known dependency audit, S17-20) · Depends on: S17-06 · Context: PADR-013 (Stage 06 contract), 019, 039, 044; `.claude/rules/api-and-privacy.md`
Acceptance:
- [x] `api/openapi.yaml` (OpenAPI 3.1) with the first resources (Locations read/list, enough for the proofs); Redocly
      lint passes; types generated with `npm run api:types`; request and response validation from the schemas.
- [x] Pipeline: session cookie `s1.<tenant>.<secret>` (hash looked up under that tenant's RLS) or bearer token (jose,
      Keycloak issuer, one tenant and one client per token) → tenant transaction → Membership or service-client check
      inside it → handler. Tenant never from the requested record; a tenant header or host that disagrees → 400;
      credentials in the query string → 400.
- [x] RFC 9457 problem details with stable codes; a registry of codes.
- [x] A1 API part: another tenant's ID returns a 404 byte-identical to an unknown ID (status, headers, body; timing
      within noise). PROOFS.md A1 updated.

Result (2026-10-22, Claude Code): contract `api/openapi.yaml` (Locations list/read, Problem schema; Redocly lint passes,
types in `src/platform/http/api-types.gen.ts`); `problems.ts` registry pinned to the spec's code enum; `auth.ts` pipeline
(cookie or bearer → tenant transaction → Membership or service-client check → handler); `identity.ts` bearer seam (jose).
Tests: `test/http-pipeline.test.ts` (13), `test/proofs/a1-api.test.ts` (4). Decisions taken (owner approved the plan):
correlation id travels in the `X-Correlation-Id` header, not the body, so a cross-tenant 404 stays byte-identical
(wording amendment to PADR-013 still to record); bearer verifier sits behind a seam (PADR-071 direction), tested with
locally signed tokens; no `version`/`updated_at` on Location until the first write endpoint; request validation is
Fastify's built-in ajv, response shapes are checked against the spec in a contract test. Not yet: CSRF (no state-changing
route), 410 `cursor_expired` route mapping (no feed endpoint yet), host-based tenant check (no host mapping exists).
Isolation audit (independent subagent): no critical or high findings. Fixed: bearer audience now required; cursor decoded
after authentication; added tests for cross-tenant cookie replay, identical 401s (unknown tenant, wrong secret, replay)
and a log-capture check. Accepted limits, to pick up later: no permission check beyond an active Membership or service
client (Locations are base-visible; the single permission point arrives with S17-11, before any other resource route);
query-schema 400s still precede the 401 (no tenant data leaks); unauthenticated requests with a well-formed cookie open
a tenant transaction (needs the pre-DB limiter in S17-08); no `WWW-Authenticate` header yet; the cursor is a plain id
(make it opaque before a sensitive resource uses it); the timing assertion is noise-bound and is not a gate by itself.


## S17-08 Idempotency and rate limits
Status: done 2026-10-22 (Claude Code; npm run ci green except the known dependency audit, S17-20; migration committed as 000004) · Depends on: S17-07 · Context: PADR-013 Stage 06 testing additions, 022, 044
Acceptance:
- [x] Idempotency-Key stored in the write's own transaction (insert first, complete with the response); same key and
      body replays the stored response and creates nothing (no event, no work item); different body → 422; concurrent
      duplicate → 409 `request_in_progress` (short lock timeout); a crash before commit leaves no key; 24 h expiry with
      a housekeeping work kind.
- [x] Rate limits per tenant and per client with a reserved share for the staff UI; in memory per API copy (a shared
      store only on the PADR-055 E trigger); 429 with Retry-After.

Result (2026-10-22, Claude Code): `src/platform/http/idempotency.ts` (key row inserted first in the write's tenant transaction,
completed with the response; fingerprint = method + URL + canonical body; 422/409 as specified; the 409 waits `lock_timeout`
2 s, configurable; expired record counts as absent; housekeeping kind `platform.idempotency_expire`, pool d, priority 3, one
coalesced item per tenant, reschedules itself for the next expiry); `rate-limit.ts` (token buckets in memory per copy,
divided by `CRM_API_COPIES`; partner 60/min per tenant and 50% per client, staff UI 600/min reserved, values from config until
plan data exists; bearer limited before the database; session cookies limited per source address + tenant selector before
the database; hard cap on the bucket map; both buckets checked before either is spent); `Pipeline.runWrite`; four new
problem codes (`idempotency_key_required`, `idempotency_key_reused`, `request_in_progress`, `rate_limited`) in registry and
OpenAPI; request ids are now UUIDv7 (`genReqId`) and double as the correlation id. Tests: `test/http-idempotency.test.ts` (17);
whole suite 162 passed, three more full runs green. Migration (current.sql): index on `(tenant_id, expires_at)` and
`schema_version()` = 4 (`SUPPORTED_SCHEMA.latest` = 4).
Isolation audit (independent subagent): no critical/high. Fixed: pre-auth bucket map hard cap; pre-auth key now includes the
source address so one address cannot lock a tenant's sign-in for others; the client token is not spent when the tenant bucket
refuses; the server refuses a registry without the clean-up kind and `main.ts` registers it. Accepted/for later: replayed
bodies are stored verbatim 24 h, so write handlers must return identifiers and minimal fields (comment in code, rule for
S17-11 onward); behind a load balancer all requests share one source address until `trustProxy` is configured with the
infrastructure, which makes the pre-auth bucket per tenant again (the WAF holds the real per-IP limit); invalid bearer tokens
cost signature-verification CPU with no limiter before it (WAF); no worker process starts pools yet, so the clean-up items
wait in the queue until one does; plan-based limits wait for plan data (config values for now); concurrency cap for
expensive endpoints waits for the first such endpoint. Found: proof A5 is flaky on its own (1 failure in 8 runs without
this task's tests) because feed numbering waits on any open transaction in the cluster, so a long transaction in another
parallel test file can fail it; the idempotency concurrency test keeps its held transaction to ~0.2 s.

## S17-09 Identity, sessions and proof A2
Status: done with partial A2 2026-10-23 (Claude Code; C3 waits for the first real e-mailed link; PADR-071 accepted by the owner 2026-10-23; migration committed as 000004) · Depends on: S17-07 · Context: PADR-010, 039, 044, 019, 023, 071; replaces the Keycloak version of this task
Acceptance (rewritten for PADR-071; no `realm-ci.json`, no Keycloak container):
- [x] `src/platform/identity`: `IdentityProvider` seam, `VerifiedIdentity`, own e-mail one-time-code provider (6 digits, HMAC at rest, single use,
      10 min, 5 wrong tries, new request voids the old, limits 5 requests and 10 failures per account / 20 and 30 per source in 15 min, counters in PostgreSQL,
      enumeration-safe), `addStaffMember`, `removeMembership`, `isMembershipActive`. Mail helper `src/platform/mail` (fake outbox in tests; no SES yet).
- [x] Routes `/v1/auth/code|session|logout|switch` (OpenAPI updated); server-side session bound to one tenant, 24 h / 1 h on `TestClock`; tenant switch re-checks the target Membership.
- [x] Platform worker re-checks the Membership of user-started work before any handler runs (`membership_removed` drop).
- [x] Migration (in `current.sql`, version 4 with S17-08): `iam.identity_email`, `identity_tenant`, `login_challenge`, `login_attempt`; catalog entries (owner approved).
- [~] A2: C1, C2, C4, C5, C6 proven (mutation-tested); C3 (e-mailed link) is exercised only through the shared check, no link feature exists yet. See PROOFS.md.
Evidence: `test/proofs/a2-identity.test.ts` 12 tests, `test/identity-signin.test.ts` 14 tests; `npm test` 188 passed. Reviews: isolation-auditor, migration-reviewer, independent-reviewer (findings below).
Follow-ups (not done, recorded for later tasks):
- Key service: `IdentityKeys` are passed in; nothing constructs the provider in `main.ts` yet (needs PADR-041 key source and the SES sender). Set `CRM_HTTP_TRUST_PROXY_HOPS` to the load-balancer hop count at deployment.
- Audit rows for `addStaffMember` / `removeMembership` (need an actor, so with the first invite/removal route); `addStaffMember` race on a new address (unique violation).
- `choose_tenant` lists tenants the person was removed from (ids only, after a valid code); CSRF token and `__Host-` cookie prefix; request-limit count-then-insert is not locked.
- Front-desk PIN, new-device notice and step-up (PADR-071 decisions 3-4) are deferred by the owner's choice; the third-party PKCE client is out of launch scope.
- A5 is flaky on this machine in the full parallel run (5 of 8 runs fail at the unchanged baseline, 4 of 8 with this change; green alone). Cause: the change-feed watermark is cluster-wide (known). Worth a look at the stage close.

## S17-10 Locale component and country packs (India, UAE)
Status: done 2026-10-23 (Claude Code; migration committed as 000005; A5 flakes as on main, see findings) · Depends on: — · Context: PADR-060, 053 (amended), 028, 061, 054; Q-053 (accepted); claude/14 principle 4
Design (owner's change, 2026-10-23): packs are STARTING VALUES in code, not rules. Onboarding copies the Location country's
pack into the tenant's own settings (`platform.location_locale`, one row per Location, jsonb); the tenant's admins edit them.
Time zone and phone country stay on `platform.location`. Review status: `reviewed | draft | owner-confirm`.
Acceptance:
- [x] `src/platform/locale`: packs (`packs.ts`) with version, per-value source and review status; settings validated on
      every save (`settings.ts`); seeded at provisioning (`tenancy`). Evidence: `test/locale.test.ts`, `test/locale-settings.test.ts`.
- [x] India and UAE packs, every value with a source. Age of majority `owner-confirm`; business hours and WhatsApp region
      `draft`; moving holidays (festivals, Islamic dates) left out on purpose: each tenant adds its own.
- [x] Phone to E.164 with the Location's default country (`libphonenumber-js` 1.13.15, exact), reversed digits and last-digits key (>= 6).
- [x] Wall-clock hours expanded with the IANA zone; two test-only packs (New York, Sydney) cover both changes of clocks,
      a skipped hour and a repeated hour (`test/support/locale-packs.ts`).
- [x] Tenant isolation of `platform.location_locale`: other tenant answers like unknown, no context sees nothing, composite FK.
Not in this task (follow-up): the admin dashboard screen and the `/v1/locations/{id}/locale` routes (need the permission
rules and UI0); pack version upgrades for existing tenants; operator-activated packs for other countries.

## S17-11 Minimal shared components the remaining proofs need
Status: done 2026-10-23 (Claude Code; npm run ci green except the known dependency audit, S17-20, and the A5 flake; migration 000006 committed) · Depends on: S17-07 · Context: claude/14 §3 rows 7, 8, 12, 13, 14, 15, 16; PADR-007, 036, 040, 022,
020, 053, 051, 052, 061
Acceptance (each with its registry CI check where claude/14 says so):
- [x] Permission catalogue (`src/platform/policy`, `test/policy.test.ts`) and the single enforcement point (scope types incl. Location), field catalogue with
      classification (normal / sensitive / health) and field visibility.
- [x] Plan-limit (`src/platform/limits`, `test/limits.test.ts`; plan table and folding `http/rate-limit.ts` under it are follow-ups) check component (caps, allowances, rate) with transactional categories protected.
- [x] Cache-key (`src/platform/cache`, `test/cache-key.test.ts`) helper that cannot build a key without a tenant.
- [x] Search-table (`src/platform/search`, `platform.search_entry`, `test/search-table.test.ts`) interface (rows per visibility tier, held flag, written in the owner's transaction).
- [x] Trigger and action (`src/platform/automation`, `reporting/rollups.ts`, `booking/source.ts`, `test/registries.test.ts`) registry (guard, expiry, idempotency key; no export or HTTP actions); rollup-kind registry
      (dirtying events, pool d, definition versions); booking system-of-record selector per Location.

Step 1 done (permissions, field catalogue, enforcement point, role tables; isolation-auditor: no blocking finding). Follow-ups from it:
- Bootstrap: nothing yet grants the first admin an owner role (provisioner path + isolation test); until then every new
  Membership gets 403 on `/v1/locations`. Needed before any real tenant is onboarded.
- Every route must declare its permission (pipeline option + a test over all routes); only `src/platform/policy` may touch
  `iam.role*` (repo rule; `tools/checks/` change needs the owner's approval).
- Helpers to remove a permission, delete a role, revoke or extend an assignment, with the same escalation checks; forbid
  `roles.manage` for service clients; tell the other admins about denied attempts (needs messaging).
- Move `ProblemError` below `http` so `policy` does not import `http`.

Review findings fixed: search hold now survives a re-index (held is set only by `setHeld`, new tier rows of a held record start
held); the search `Viewer` is built only from grants; cursor is composite and validated; limits reject bad numbers and need an
explicit grace flag. More follow-ups: cache `tenant_shared` scope should be limited to listed namespaces and phone-like parts
need an HMAC key; empty `location_ids` rows are hidden from Location-scoped viewers (decide if tenant-wide records should show);
unique assignment index on `role_assignment`; trigger/action and rollup registries have no real entries yet (modules add them).

## S17-12 Proof A8 — double-booking constraint under concurrency
Status: done 2026-10-23 (Claude Code; A8 PASS at command and database level; migration committed as 000007; no HTTP routes, see follow-ups) · Depends on: S17-10, S17-11 · Context: PADR-061 (+ 05e §11.1 resource-occupancy amendment), 027, 013
Acceptance: every A8 criterion in claude/14 §2(a), including two concurrent overlapping bookings (one wins, the other
gets a clear conflict), group capacity under a row lock, overbooking only with `scheduling.overbook` and a reason,
reservations counted and expired by a pool (b) item, recurring hours across DST for two packs, attendance actions on
owned vs external Locations (422 `field_owned_by_external_system`). Five green runs.

- [x] Concurrent overlapping bookings: one wins, others `slot_conflict`; buffers both ways; mutation check without the constraint.
- [x] Group capacity under a row lock (10 joins, capacity 3: exactly 3).
- [x] Overbooking needs `scheduling.overbook` and a reason; reason stored; flag only where really over.
- [x] Reservations counted in the same constraint; pool (b) `booking.reservation_expire` frees the slot; lapsed holds stop counting at once.
- [x] Recurring hours across four real daylight-saving changes in two packs (and India/UAE constant).
- [~] Attendance: Scheduling Location moves the `attended_at` marker; external source gives `field_owned_by_external_system`.
      Command level only (see follow-ups).
- [x] Five green runs (50 before the last additions, 6 after); `npm run ci` green except the known dependency audit.

Design as built (PADR-061 + 05e §11.1 item 2, no new decision): seven tables in `platform` (`bookable_resource`,
`booking_service`, `booking`, `booking_resource`, `booking_attendee`, `slot_reservation`, `resource_occupancy`);
the exclusion constraint `resource_occupancy_no_overlap` on `(tenant_id, resource_id, occupied tstzrange)` where
`active and not overbooked`; `bookable_resource.location_id` is null for a person who works at several Locations and
set for a thing fixed to one Location. `src/platform/booking/{commands,expiry}.ts`.

Findings and follow-ups:
- **Deadlock found by the proof**: concurrent inserters into a gist exclusion constraint deadlock (40P01). Every writer
  to `resource_occupancy` must take `lockResources` (resources in id order) first. Routes and imports must do the same.
- **Real bug found in S17-10 code**: `zonedToUtc` mis-resolved a repeated or skipped local hour east of UTC. Fixed with
  a brute-force check; India and the UAE have no daylight saving, so no live impact.
- **Routes deferred**: `POST /v1/bookings`, `/bookings/{id}/cancel`, attendee `confirm|attended|no-show`,
  `/slot-reservations` (+ release) need the Location-to-booking-connection lookup (integrations milestone) to derive
  the booking source; until then a route would let attendance edits through on Unite Locations. Routes also need the
  scheduling permissions (only `scheduling.overbook` exists), `access.require` per Location, Idempotency-Key and
  OpenAPI entries. `recordAttendance` takes the source as `sourceOf(locationId)` on purpose.
- Contact id has no foreign key until the contact module exists (add `(tenant_id, contact_id)` FK then).
- Free-text `cancel_reason` and `overbook_reason` may hold personal details: keep them out of logs, the change feed,
  webhooks and audit data (routes must not echo them into events); consider coded reasons.
- Reminder items to add with the routes: the service-to-resource eligibility table, working hours / time off tables,
  a scheduling `recordChange` entry per write, `SUPPORTED_SCHEMA.min` review (new build needs schema 7).
- Funnel read view ("attended" step) comes with A6; the marker is `booking_attendee.attended_at`.

## S17-13 Proof A4 — workflow on a controllable clock
Status: done with partial A4 2026-10-23 (Claude Code; migration committed as 000008; gaps in PROOFS.md A4) · Depends on: S17-11, S17-01 · Context: PADR-051 (+ 05e §12.1), 009, 046, 027, 016, 062, 065
Acceptance: every A4 criterion — anchored reminder follows a reschedule (one reminder, new slot); cancel-and-recreate
(grace hold, rebook link, reason `rebooked`) starts nothing; restore-, migration-, import-origin writes and replayed
requests start nothing; mutually feeding workflows stop at the origin rule; opted-in chains stop at depth 3; circuit
breaker pauses a runaway workflow; a retried step sends once; registry declarations checked.

- [x] Reschedule moves the anchored reminder (one reminder, new slot), by CRM or sync origin. Evidence: A4.1, A4.1b, A4.1c tests.
- [x] Cancel-and-recreate (grace hold, rebook link, reason `rebooked`) sends nothing. Evidence: A4.2 tests.
- [x] Restore, migration, import writes and replayed requests start nothing. Evidence: A4.3 tests (HTTP replay included).
- [x] Mutually feeding workflows stop at the origin rule; opted-in chains stop at depth 3. Evidence: A4.4, A4.5.
- [x] Circuit breaker pauses a runaway workflow (soft limit, see PROOFS.md). Evidence: A4.6.
- [x] A retried step sends once. Evidence: A4.7. Registry declarations checked: A4.8.
- [ ] A4 PASS: not claimed. The independent reviewer found gaps against PADR-051 (PROOFS.md A4 "Missing", items a-k).

Follow-ups for the next workflow task: guard catalogue, pause hold/resume and versions, `blocked` state for chain depth,
breaker audit and alert, per-conversation caps, own-pool actions, publisher Membership re-check (owner decision), retention
job for runs and log, `workflow_action_log` in the catalog append-only list (owner approval), `recordChange` entries for
booking writes and `linkRebooking` (still missing, as in the S17-12 follow-ups).

## S17-14 Proof A6 — reporting in primary-read mode
Status: done with partial A6 2026-10-23 (Claude Code; migration committed as 000009; gaps in PROOFS.md A6) · Depends on: S17-11, S17-01 · Context: PADR-052 (amended; 05e §7 and §11.1), 034, 018, 038
Acceptance: every A6 criterion — recomputes on the primary in pool (d) only, concurrency 1 per tenant and 2 per copy,
30 s statement limit, "data as of" = transaction time; 300 changes to one key → one recompute; unchanged re-read
dirties nothing; restore + rebuild reproduces the funnel without events; late rebook link moves revenue between
periods; revenue omitted (never 0) without revenue.view; a closed referral month never changes.

- [x] Recomputes on the primary in pool (d) only, 1 per tenant and 2 per copy, 30 s limit, data as of = transaction time. Evidence: A6.1.
- [x] 300 changes to one key give one recompute; an unchanged re-read dirties nothing. Evidence: A6.2, A6.3.
- [x] Restore + rebuild reproduces the funnel without events. Evidence: A6.4 (restore simulated).
- [x] A late rebook link moves revenue between periods. Evidence: A6.5, A6.5b.
- [x] Revenue omitted (never 0) without revenue.view: dashboard, drill-down, portfolio. Evidence: A6.6.
- [x] A closed referral month never changes (+1 and -1 adjustment lines). Evidence: A6.7. Rollup kinds declare their events (CI): A6.8.
- [ ] A6 PASS: not claimed. The independent reviewer found gaps against PADR-052 (PROOFS.md A6 "Open", items a-j).

Follow-ups: real list-API drill-down, cache key with data watermark, cohort view and reversals, schedule the nightly rebuild
and its alerts, old-key coverage (attendance undo, invoice move, referrer change), replace the proof stubs with the Inquiry,
Finance and Referrer modules (keep event names and the read views), scheduling `recordChange` entries for booking writes.

## S17-15 Proof A7 — search
Status: done (2026-10-23, Claude Code) · Depends on: S17-10, S17-11 · Context: PADR-053 (amended), 036, 060, 029, 042
Acceptance: every A7 criterion — tiers (no health result, count, snippet or suggestion without the permission; named
filter → 403); out-of-scope and other-tenant records never appear or count; held records only in the audited held
search; erased people not found after erasure or after restore + rebuild, with the name sweep; name variants (Arabic
and Indian names in English letters); phone formats for UAE and India packs; Arabic and one Indic script as word
characters within script; no search text in logs, URLs or telemetry.

## S17-16 Proof A9 — Unite simulator scenarios
Status: done (2026-10-23) · Depends on: S17-01, S17-11 · Context: PADR-046, 047, 006, 027, 063; 05e §13 (Finance consume-once:
never call the live Finance API; the simulator models consume-once)
Acceptance: every A9 criterion in claude/14 §2(a) on the simulator, including both versions of the contradicted
vendor behaviours; the adapter core built for it is the M3 starting point.
Result: 73 tests, all 16 criteria passing. Files: `src/platform/unite/` (types, simulator, adapter, index),
`test/proofs/a9-unite-simulator.test.ts`. No live endpoint called; synthetic data only.

## S17-17 Proof A10 — inbound pipeline
Status: done (2026-10-23) · Depends on: S17-03, S17-07, S17-11 · Context: PADR-045, 048, 037, 035, 052; router role `crm_router`
Acceptance: every A10 criterion — invalid signature rejected before storage; unknown Page or number parked with
identifiers only; a second tenant cannot connect a routed Page; duplicate lead or message ID creates nothing; lost
webhook recovered by the sweep; paused tenant's notifications stored; hosted form origin and limits; WhatsApp
re-categorized template, consent on the effective category, 24 h window, opt-out, click-to-WhatsApp referral.

## S17-17b Inbound migration hardening and commit
Status: done 2026-10-24 (Claude Code; migration committed as 000010; A10 PARTIAL, see PROOFS.md) · Depends on: S17-17
Found by `isolation-auditor` and `migration-reviewer`: migration 10 was merged to main uncommitted (CI red); id-only links
between tenant tables; the app could rewrite what a route points at and revive a disconnected route; hosted-form entries
could not be stored; templates defaulted to APPROVED; forms accepted every origin; wide update grants.
Result: `(tenant_id, id)` keys and two-column links, column-level grants, a trigger that keeps a disconnected route
disconnected, inbox/route system match, checks and limits, re-runnable block; 49 → 54 tests in the A10 file, 534 in all.
Open (owner list item 11): route-write role, router allowlist in the catalog, PostgreSQL 16 allowance, public form key lookup.

## S17-20 Dependency audit: new advisory in a development-only tool
Status: done 2026-10-24 (Claude Code; closed as obsolete: `npm audit` reports 0 vulnerabilities and `npm run ci` passes the audit gate; no exception needed; owner decision 9 withdrawn) · Depends on: — · Found: 2026-10-17
`npm run security:audit` (part of `npm run ci`) fails: GHSA-vfj7-8cjw-p6xm (high), braces ≤ 3.0.3, stack exhaustion
from deeply nested patterns. Path: graphile-migrate 1.4.1 (development dependency) → chokidar 3.6.0 → braces 3.0.3.
No fixed braces version is published. Production code does not depend on it; graphile-migrate reads only our own
migration file paths.
Steps once the owner decides: apply the chosen gate change in `package.json` and CI (both need the owner's approval);
recheck each week for a fixed braces or chokidar 4+ in graphile-migrate and remove the exception then.
Acceptance:
- [x] `npm run ci` green (audit gate passes, no exception needed); the exception (if any) is written down with its review date.

## S17-18 GitHub repository and first green CI
Status: done with two open items 2026-10-24 (Claude Code; main run 40070548246 green on Node 24 and 26; CodeQL skipped until `CODEQL_ENABLED`; branch protection needs GitHub Pro or a public repository) · Depends on: — · Prompt: MASTER_PROMPTS §5 "Connect GitHub"
Acceptance:
- [x] (open: CodeQL is off until a code-security plan or a public repository; `release gates` cannot be marked required on `main` while the repository is private on a free plan — GitHub returns 403; Keycloak service not in the job list) History pushed; GitHub Actions green on Node 24 and 26 with the postgres:18 and Keycloak services; gitleaks,
      CodeQL and (once `api/openapi.yaml` exists) oasdiff running; `release gates` required on `main`.

## S17-19 Stage close
Status: done 2026-10-24 (Claude Code; Stage 17 closed as BUILT, NOT READY; independent review downgraded A3, A5, A8, A9; gaps are S17-21 to S17-26; owner decisions and /sync-knowledge still to do) · Depends on: all above · Command: `/stage-close 17`
Acceptance: `independent-reviewer` confirms every list (a) proof; readiness evaluation; gaps; decisions (PADR-069
confirmation and corrections, anything new); documents to update prepared with `/sync-knowledge`; one owner-decision
list; the next prompt (Stage 17b AWS proofs and/or M1 planning with `/plan-milestone M1`).

## S17-21 Wire the work queue; fix A5 expired cursor
Status: done 2026-10-24 (Claude Code) · Depends on: S17-19 review
Result: `CursorExpired` is a `ProblemError` (HTTP 410, tested through a real route, fails without the fix); sequencer runs
while suspended (tested). `src/platform/runtime` registers all 8 work kinds for the API and the worker (`npm run start:worker`,
one pool per pool letter, queue metrics); `test/runtime.test.ts` checks every declaration and runs enqueued items through the pools.

## S17-22 Rebuild proof A9 as pipeline tests
Status: done (Claude Code, 2026-10-29) · Depends on: S17-21 · Context: claude/14 §2(a) A9; PADR-046, 047, 006, 027, 063
Acceptance: sync, diff, held reminder and staff task, `missing_in_external`, mass-disappearance alert, rebooked link and grace
hold, `needs_attention`, conflict refused, cancel not sent, no blind retry, request splitting; simulator "full mode" differs
from partial; tautological tests removed (a9:378-379, 564-565). Each key assertion has a mutation check.
Done: 103 tests (was 73). New modules: `pipeline.ts` (runSyncCycle, isAutomationAllowed, confirmMissing), `operations.ts`
(OperationRunner: create/reconcile, reschedule, cancel with APH guard). Simulator full/partial bug fixed (lines 105-115).
Tautologies replaced with real pipeline tests. Mutation checks on mass-absence guard, grace hold, full-vs-partial mode.

## S17-23 A3 gaps
Status: done (Claude Code, 2026-10-27) · Depends on: S17-21
Acceptance: platform `outcome_unknown` state (or reword the criterion with the owner); webhook bulkhead measured from enqueue to
start with the real 15 s timeout and 25 s window; a second endpoint proves "no other endpoint" is unaffected.

## S17-24 A8, A7, A2, A1 gaps
Status: done (Claude Code, 2026-10-27) · Depends on: —
Acceptance: A8 funnel read for attendance and HTTP-level 409/422; A7 phone cross-format and a phone test that cannot pass on the
name; A2 a job already running when the Membership is removed; A1 router role reads routing identifiers only (catalog check;
a change under `tools/checks/` needs the owner's approval).

## S17-25 A4, A6, A11 gaps
Status: done (2026-10-27) · Depends on: —
Acceptance: the "Missing" lists for A4, A6 and A11 in `docs/status/PROOFS.md`, each with a test.
Done: A4 — tests 5b (version-compare gap) and 5e (depth-limit silent skip); A6 — tests gap (d) enqueueRebuild wired through pool D, gap (f) 30 s cancellation proven via 57014, gap (g) closed-month rollup recomputation; A11 — `capture-pg-log.sh` falls back to local PG log in no-Docker workspace. 36 A4 tests, 27 A6 tests, all pass.

## S17-26 A10 features and tests
Status: done in part 2026-10-30 (Claude Code; webhook route, sweep, paused-tenant processing, re-categorization and opt-out built with tests; A10 stays PARTIAL, see the list below) · Depends on: S17-22 not required
Acceptance: webhook route (rejected before storage), sweep of lost webhooks with a vendor-listing seam, template
re-categorization (migration for `meta_category`), deadline tasks, paused-tenant consumer; see the gap list in STAGE17.md.

Result (2026-10-30, branch `s17-26-a10-features`; evidence: `npm run ci` all 13 gates, 34 test files, 651 tests):
- [x] Webhook route `POST /webhooks/meta`: signature over raw bytes before storage (`a10-webhook`, `a10-hardening`).
- [x] Sweep with a vendor-listing seam (`src/platform/inbound/sweep.ts`, `a10-sweep`). The real Meta lister and the
      production registration wait for M11.
- [x] Template re-categorization: `applyMetaCategory`, `meta_category` update grant (pending in `migrations/current.sql`),
      `canSendTemplate` hold (`a10-recategorization`).
- [ ] Deadline tasks and the one admin alert for affected bookings: need the task model (not built). Open.
- [x] Paused-tenant consumer: `inbound.process_inbox` held while suspended or in maintenance (`a10-pause-and-optout`).
- [x] Opt-out blocks marketing without a revocation row (A10 k).
- Reviews: `migration-reviewer` (fixed: build needs schema 11, one ALTER with lock_timeout and NOT VALID; still to do: a
  later migration validates `work_item_state_check`), `isolation-auditor` (fixed: bad-event isolation, empty body,
  weak secret, sweep never dead, isolation tests; open: wamid in the parked table, rate limit/event cap, sweep alert).

## S17-27 Proof gap triage before M1
Status: done 2026-11-02 (Claude Code; triage below; tasks S17-28 to S17-40; decision draft PADR-073 on the owner-decision list) · Depends on: S17-26 (merged 2026-11-02), UI0-09 (merged 2026-11-02) · Context: `docs/status/PROOFS.md`
(A1–A11), claude/14 §2(a) list (a) proofs, `.claude/skills/plan-milestone/SKILL.md` step 1 (M1 starts only when every
list (a) proof is PASS); owner decision 2026-11-02: triage first.
Steps:
1. For every PARTIAL proof (A1–A4, A6–A11), list each open gap with its source line in PROOFS.md or the task file.
2. Sort each gap: **close now** (platform code or tests only), **needs an M1 feature** (name the feature, e.g. the task
   model for A10 deadline tasks), or **needs outside input** (e.g. A2 C3: the first real e-mailed link; Keycloak or
   load-balancer logs for A11). Use `independent-reviewer` for a second opinion on the sort.
3. Write each "close now" gap as its own task (S17-28 onward) with acceptance criteria a test can prove.
4. Draft the decision for the owner (`decision-recorder`): M1 may start once every "close now" gap is closed; the
   "needs an M1 feature" gaps become named M1 tasks that must close before M1 exit; "outside input" gaps get an owner
   and a date.
Acceptance:
- [x] A triage table in this task (proof, gap, class, reason, follow-up id) covering every PARTIAL proof.
- [x] Tasks S17-28 onward written for every "close now" gap.
- [x] Decision draft on the owner-decision list in `docs/status/STAGE17.md` (item 16, PADR-073 draft).

### Triage (2026-11-02)

Sources: `docs/status/PROOFS.md` row of each proof ("Missing" column and the notes in "Evidence"), claude/14 §2(a)
lines 41-53 (criteria) and §4 lines 116-160 (milestone scope and exits). Classes: **now** = platform code or tests
only, no new product feature; **feature** = needs a product feature, named with its milestone (claude/14 §4 already
re-runs A1, A4, A6, A7, A8, A9 and A10 on product code at those exits); **outside** = needs an owner decision, vendor
facts or infrastructure. "Beyond the criterion" marks gaps against the full decision, not against the §2(a) text.

| Proof | Gap (source) | Class | Reason | Follow-up |
|---|---|---|---|---|
| A1 | Coverage grows with each feature: routes, background items, webhooks, search, exports, rollups, feed, AI retrieval (PROOFS A1 Missing) | feature | The criterion itself says coverage grows; M1 exit "A1 covers every new table" | Every milestone exit |
| A1 | `crm_router` column allowlist in `tools/checks/db-catalog.ts` is built but the release-gate change still needs approval (PROOFS A1 Evidence; STAGE17 owner list 11b) | outside | `tools/checks/` changes need the owner | Owner, next review |
| A2 | C3: an e-mailed link used after removal is refused; no real e-mailed link exists (PROOFS A2 Missing) | feature | Needs the first real e-mailed link (staff invite, PADR-071 sign-in mail) | Staff invite feature (M1 or M9; owner picks) |
| A2 | Keycloak channel not built (PROOFS A2 Missing) | outside | PADR-071 removed Keycloak at launch; 05f still shows PADR-071 as PROPOSED while STAGE17 says accepted | Owner: mark PADR-071 accepted in 05f |
| A3 | Ordering-keys test flakes (PROOFS A3 Evidence, "pre-existing on main") | now | A flaky release gate hides real failures | S17-29 |
| A3 | Product re-runs: Unite operations, webhook endpoint marked failing (PROOFS A3 Missing) | feature | Unite operations M3; outbound webhooks (PADR-050) later milestone | M3, outbound-webhook milestone |
| A3 | `outcome_unknown` items have no view or alert (PROOFS A10 "Still open") | now | Terminal state nobody sees is a silent failure | S17-33 |
| A3/A10 | Migration for `outcome_unknown` and `meta_category` not committed; `current.sql` not empty on `main` (PROOFS A10; STAGE17 S17-26 lessons) | now | Every later migration task needs a clean `current.sql` | S17-28 |
| A4 | (a) guard catalogue: consent, retention hold, merge, erasure (PROOFS A4 Missing) | feature | Those records come with M1 Contact; sync state with M3 | M1, M3, M6 |
| A4 | (b) version compare, (c) pause hold and resume, versions, (d) per-step drop_after, (g) actions in their own pool, (k) run retention (PROOFS A4 Missing) | feature | Beyond the criterion; M6 scope "versions, guards, drop_after, run history" | M6 |
| A4 | (e) a run over the depth limit is skipped silently; (f) breaker trips not audited; (h) publish not audited (PROOFS A4 Missing) | now | Silent failure and missing audit in platform code that exists today | S17-34 |
| A4 | (h) publisher Membership re-check at delivery (PROOFS A4 Missing) | outside | Owner decision: engine acts as the system or as the publisher | Owner, before M6 |
| A4 | (i) attendee-level cancellation reason; (j) real messaging, task and field actions (PROOFS A4 Missing) | feature | Attendees M2; task model M1; messaging M4 | M1, M2, M4 |
| A6 | (a) drill-down through the list API, shared dashboards; (b) cached reads with watermark; (c) cohort, unattributed, LTV and other views; (j) portfolio viewer list from the route (PROOFS A6 Missing) | feature | List API with record authorization is M1; dashboards and portfolio are M7 | M1, M7 |
| A6 | (d) nightly rebuild has no scheduler; no stale-key alert (PROOFS A6 Missing) | now | Platform work kind and metric only | S17-37 |
| A6 | (e) old-value keys and (h) proof stubs instead of module sources (PROOFS A6 Missing) | feature | Real sources come with M1 (Inquiry), M2 (Booking), invoices with M3 | M1-M3, M7 |
| A6 | (i) criterion 8 is a Vitest test, not a `tools/checks` gate (PROOFS A6 Missing) | outside | The test runs in the `npm test` release gate; moving it needs owner approval for `tools/checks/` | Owner (recommend: keep as test) |
| A7 | (a) `namedFieldFilter` never applied inside `findCandidates`; (b) `findHeld` writes no audit record (PROOFS A7 Missing) | now | Criterion text ("named-field filter returns 403", "audited held search") in platform code | S17-31 |
| A7 | (e) Abdul Rahman variant test vacuous; multi-word queries OR across tokens; spaced groups never match; (i) particles in `nameSweep` (PROOFS A7 Missing) | now | Variant and query logic in platform code | S17-30 |
| A7 | (c) erased people found after restore plus rebuild (PROOFS A7 Missing) | feature | Needs the M1 erasure ledger ("erasure with UUID-only ledger") | M1 (erasure), M8 |
| A7 | (f) telemetry and URL coverage, (g) route tests, (h) Indian variants from a language pack (PROOFS A7 Missing) | feature | M8 scope: `POST /v1/search`, script and language packs | M8 |
| A8 | End-to-end 409/422 through a booking route; availability search; funnel read for attendance (PROOFS A8 Missing) | feature | Booking routes, availability and the funnel demo are M2 | M2 |
| A8 | Deadlock-free ordering is a convention (`lockResources` first) (PROOFS A8 Missing) | outside | Enforcing it needs a repo-rule change in `tools/checks/` (owner approval) | Owner |
| A9 | Reschedule timeout x three outcomes proven at simulator level only, not through `OperationRunner` with fault injection (PROOFS A9 Missing) | now | Test-only change on existing code | S17-35 |
| A9 | Persistence of pipeline and operations (PROOFS A9 Missing) | feature | M3 | M3 |
| A9 | Live Unite endpoint and Finance consume-once (PROOFS A9 Missing) | outside | Unite sandbox access (Q-046 B); live proofs are a go-live prerequisite | Owner, before M3 exit |
| A10 | No rate limit or event cap on `/webhooks/meta` (PROOFS A10 Still open) | now | Platform route code | S17-32 |
| A10 | 1 MiB body limit unchecked against Meta's maximum; wamid in the tenant-less parked table (PROOFS A10 Still open) | outside | Vendor facts from Meta documentation (owner question on wamid) | Owner, before M4 |
| A10 | Sweep failures raise no alert (PROOFS A10 Still open) | now | Logger event and metric in an existing kind | S17-33 |
| A10 | (h) deadline tasks and admin alert for re-categorized templates (PROOFS A10 Still open) | feature | Needs the M1 task model; the re-categorization flow is M4 | M1, M4 |
| A10 | Real Meta lister, sweep registration and `scheduleSweep` caller; WhatsApp absence-of-traffic alert (PROOFS A10 Still open) | feature | M5 (lead ads, sweep), M4 (WhatsApp) | M4, M5 |
| A10 | (g) hosted-form rate-limit enforcement, bot check, public key lookup; vendor sign-in proof before `connectRoute`; app role can insert routes (PROOFS A10 Open; STAGE17 owner list 11) | feature / outside | Hosted form endpoint is M5; route-write role is an owner decision (11a) | M5; owner 11a |
| A11 | Residual risk (1): capture fed only by logger and work-telemetry tests, not HTTP or worker tests (PROOFS A11 Evidence) | now | Test wiring only | S17-36 |
| A11 | Keycloak events (PROOFS A11 Missing) | outside | No Keycloak at launch (PADR-071); the source stays ready | Owner: accept PADR-071 wording for A11 |
| A11 | Load-balancer and WAF logs (PROOFS A11 Missing) | outside | Needs the AWS accounts (list (b)) | Owner, AWS accounts |
| A5 | "PASS (platform level)" is not a documented result; the Missing text "HTTP 410 mapping" is out of date (closed by S17-21) | now | Independent check, then correct the wording | S17-38 |
| A4 | (g)/(j) "a step retried after a crash sends once" passes only because the test vendor dedupes by key; the attempt is not recorded before the provider call (PROOFS A4 Missing g) | now | Engine code; this is the criterion itself, not only M6 scope | S17-34 |
| A4 | (e) the cycle check trusts the declared `emits`; (f) breaker limit is soft, 05e §12.1 per-conversation caps not built (PROOFS A4 Missing) | feature | Beyond the criterion; message caps need M4 conversations | M6, M4 |
| A6 | (d) "no successful recompute in 30 minutes" alert; rebuild runbook (PROOFS A6 Missing d) | now | Metric, log event and a document | S17-37 |
| A6 | (d) a definition-version change keeps serving old rows (PROOFS A6 Missing d) | feature | Definition versions come with M7 dashboards | M7 |
| A6 | (j) booking commands take `events` as optional, so a route can leave them out (PROOFS A6 Missing j) | now | Platform code: make it required | S17-40 |
| A6 | (f) restore simulated; concurrency proven through claim rules, not separate worker processes (PROOFS A6 Missing f) | feature | Real restore drill is list (b) (AWS); separate workers come with the M7 product re-run | M7, list (b) |
| A7 | Count, snippet and suggestion leak without the health permission untested (PROOFS A7 Evidence) | feature | No counts, snippets or suggestions exist; autocomplete is M8 scope | M8 |
| A7 | (f) part: the telemetry test swallows search errors and asserts nothing when the capture file is missing (`a7-search.test.ts` ~600-620) | now | A test that cannot fail | S17-36 |
| A8 | The 422 on a Unite Location uses a source the test injects (PROOFS A8 Evidence) | feature | The real Location-to-connection binding is M3 | M3 |
| A8 | Lock order: every `resource_occupancy` write must call `lockResources` first (PROOFS A8 Missing) | now | One write helper that always locks, with a test; no `tools/checks` change needed | S17-39 |

The A8 lock-order row above it ("outside") is superseded by S17-39; the repo-rule version stays an owner option.

### Review (independent-reviewer, 2026-11-02)

Verdict: mostly sound; it found missed gaps, closable items parked under later milestones and weak acceptance
criteria. All applied: rows added above (A4 g/j attempt record, A4 e/f, A6 d/j/f, A7 counts and telemetry test, A8 Unite
source and lock order, A5 wording); acceptance criteria of S17-31/32/33/36/37 tightened; A5 moved to its own task S17-38.
Two points go to the owner via PADR-073: (1) claude/14 never re-runs A2, A3, A5 or A11 at a milestone exit, so their
milestone-bound gaps (A2 C3 staff invite; A3 webhook marked failing, M11) must be written into that milestone's exit;
(2) dropping Keycloak events from A2/A11 changes an accepted pass criterion and needs a recorded amendment, not only
PADR-071's wording. PROOFS A10 says M11 for the sweep and lister while claude/14 puts them in M5: PROOFS follows the
triage (fixed in S17-38).

---

## S17-28 Commit the pending migration (000011)
Status: done 2026-11-02 (Claude Code; committed as 000011; `current.sql` empty) · Depends on: S17-27 · Context: `.claude/rules/migrations.md`, PROOFS A3 (S17-23) and A10 (S17-26)
Steps: `migration-reviewer` on `migrations/current.sql`; `npm run db:commit`; check `SUPPORTED_SCHEMA` and the template
database; record in PROOFS.md and STAGE17.md.
Acceptance:
- [x] `migrations/committed/000011-outcome_unknown-work-item-state-and-meta_category-grant-sche.sql` exists (via
      `npm run db:commit`, shadow and dev databases both ran it), `current.sql` holds only its placeholder comment,
      `npm run ci` green (all 13 gates).
- [x] `migration-reviewer` verdict: COMMIT. Applies from empty and twice in a row (ran on `crm_shadow` and `crm_dev`
      inside a rolled-back transaction); the constraint name matches the one 000001 created, so `drop ... if exists`
      really removes it; rolling deploy safe both ways (old build `min: 9` accepts 11, new build on 10 reports
      not-ready); NOT VALID keeps the ACCESS EXCLUSIVE lock short. Follow-ups: VALIDATE goes in its own later
      migration (in the same file it would scan under the exclusive lock; alone it needs only SHARE UPDATE EXCLUSIVE);
      `outcome_unknown` rows are outside the `work_item_finished` clean-up index, so they need the S17-33 list/alert.
- Found: running several test suites at once exhausts PostgreSQL's connection slots ("remaining connection slots are
  reserved"); the pools then wait with no timeout, and one A3 file run hung for 606 s. Run one suite at a time.

## S17-29 A3 ordering-keys flake
Status: done 2026-11-02 (Claude Code; the flake was the webhook-bulkhead test, not ordering keys; test-only fix) · Depends on: — · Context: `test/proofs/a3-work-queue.test.ts`, `src/platform/work`
Acceptance:
- [x] Cause found. The ordering-keys test is not flaky: 20 of 20 alone. The failing test under load was the webhook
      bulkhead (S17-23): (1) after the 15 s timeout an item goes back to `ready` with the kind's 1 s base retry delay
      and full jitter (0-1 s), and the test stopped the pools only after a fixed 15.5 s sleep, so pool c sometimes
      claimed the item again first and the check saw `claimed` or 2 failures; (2) pool c's default per-tenant in-flight
      cap is `ceil(4/2) = 2`, so only 2 of the "4 saturating" items ran at once and items 3-4 started at ~15 s. No bug
      in `src/platform/work`: retry with jitter and the per-tenant cap behave as designed. Fix (test only): the slow kind
      retries after 60 s, pool c allows 4 in flight, the test waits until all 4 items have recorded `timeout` instead
      of sleeping, and asserts all 4 started and nothing timed out before 15 s. Mutation: a 2 s timeout fails with
      "expected 2068 to be greater than or equal to 15000". Criterion unchanged (real 15 s timeout, other pool < 1 s).
- [x] `a3-work-queue.test.ts` green 20 runs in a row (all 15 tests each run; fairness same-class wait ~0.6 s, other
      endpoint max 287 ms); `npm run ci` green. The other A3 failures seen on 2026-11-02 came from running several
      suites at once (connection slots exhausted, a 97 s fairness wait, a 606 s hang), not from the code.

## S17-30 A7 name matching: multi-word, compound and spaced variants, sweep particles
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-053 (amended), claude/14 A7 line 49, `src/platform/search/variants.ts`
Acceptance:
- [x] A multi-word query ("mohammed ali") matches only records holding both names (every token must match).
- [x] "Abdul Rahman", "Abdulrahman", "Abdel Rahman", "Abd al-Rahman" find each other, and a plain "Rahman" record is
      not returned for "Abdulrahman"; each with a test that fails without the variant logic.
- [x] `nameSweep` ignores particles (al, el, bin, ibn, abu, bint) as stand-alone terms; a sweep for "Al Noor" does not
      list every "Al" record.
Result: `variants.ts` folds Abd compounds (`foldCompounds`) and `PARTICLES`; `search/index.ts` joins name words with AND
(`nameCondition`) and refuses a name with no word. Tests in `a7-search.test.ts` ("A7 name matching (S17-30)"); mutations
AND→OR, no compound folding, no particle filter each fail a named test. 690 tests, ci green.

## S17-31 A7 named-field filter and audited held search
Status: done 2026-11-02 (Claude Code; migration committed as 000012, schema 12) · Depends on: — · Context: PADR-053, 036; claude/14 A7 line 49; `src/platform/audit`, `src/platform/policy`
Acceptance:
- [x] `findCandidates` with a `namedFieldFilter` the viewer cannot read throws 403 `filter_not_permitted` itself
      (no caller-side helper needed); a permitted filter is applied.
- [x] `findHeld` writes an audit entry (actor, action, counts, no search text) in the same transaction; a test reads it,
      and a second test proves the entry rolls back with the transaction.
Result: `Viewer.canFilterField` (fails closed; a Location-scoped viewer needs the field permission in every searched
Location); permitted filters match the new `search_entry.field_values` column, apart from `external_refs` so a typed
reference cannot reach them. Held search writes `search.held_read` (actor, result count). Migration 000012 (reviewer: add
`lock_timeout`, done). 8 new tests, mutation-checked (no 403, filter not applied, no audit). Open: nothing writes
`fieldValues` yet; when a module starts, existing rows need a reindex.

## S17-32 A10 webhook rate limit and event cap
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-045, 022; `src/platform/http/rate-limit.ts`, `/webhooks/meta`
Acceptance:
- [x] `/webhooks/meta` has a cap on entries per request (rejected before storage) and a rate limit keyed by the
      vendor app plus the source address (429 with Retry-After before storage); tests prove nothing is stored when either
      trips. Meta retries non-2xx deliveries and the sweep recovers leads, but nothing recovers WhatsApp messages: the
      limit must sit far above normal traffic and its trip must log an event code (documented in the task).
Result: after the signature check, `RateLimiter.webhook(source)` (default 6000 a minute per source address,
`CRM_RATE_WEBHOOK_PER_MINUTE`) answers 429 + Retry-After and logs `inbound.webhook_rate_limited`; more than 2000 events
in one request answers 400 (`MAX_EVENTS_PER_REQUEST`, not checked against Meta's real batch size: owner question).
Bad signatures never spend the limit. `a10-webhook-limits.test.ts` (5 tests), 3 mutations caught.

## S17-33 Alerts: repeated sweep failures and `outcome_unknown` items
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-059 A, 049; `src/platform/log`, `src/platform/work/telemetry.ts`
Acceptance:
- [x] "Keeps failing" = 3 consecutive failed sweeps for one Page: the kind logs a defined alert event code and
      increments a metric (no personal data); a success resets the count; tested.
- [x] A read and a metric give the count of `outcome_unknown` items per kind (IDs only), and any item older than 15
      minutes logs an alert event code; tested on TestClock.
Result: `sweepAlert` (event `inbound.sweep_failing`, counter, route id + count only) from the third failed try; reads
`outcomeUnknownSummary` / `listOutcomeUnknown`, gauge `work_outcome_unknown_items`, alert `work.outcome_unknown_stale`,
sampled by the worker. `test/alerts.test.ts` (4 tests), 5 mutations caught. The sweep kind is still registered in
`buildRuntime` only with M11 (pass `sweepAlert(log, metrics)` then).

## S17-34 A4 visibility: depth-limit block, breaker and publish audit
Status: done in part 2026-11-02 (Claude Code; the third point waits for an owner decision) · Depends on: — · Context: PADR-051 (+05e §12.1), 016; `src/platform/automation/engine.ts`
Acceptance:
- [x] A run over the chain-depth limit is recorded (state `blocked` or an action-log row) and logged with an event code,
      not skipped silently; test A4.5e changes from "proves silence" to "proves the record".
- [x] A breaker trip and a publish each write an audit entry; tests read them.
- [ ] The action attempt (execution key, attempt number) is recorded before the provider call, so a vendor that does
      not dedupe still gets one delivery after a crash; the test vendor stops deduping in that test.
      OPEN, owner decision: recording the attempt before the call would make a crash mid-call an unknown outcome that
      must be reconciled, not resent (PADR-005, 047). That changes the delivery guarantee for vendors that do not
      dedupe on our key (at-most-once with reconcile, instead of the current at-least-once). Recommendation: decide
      with M6 when the first real messaging action exists.
Result: a depth stop is a run (`exited`, `chain_depth_exceeded`) + `automation.run_blocked`; breaker trip audits once
(`workflow.breaker_tripped`) + `automation.breaker_tripped`; `publishWorkflow` audits `workflow.published` and now takes
the actor and a correlation id. A4 37 tests; 5 mutations caught.

## S17-35 A9 reschedule timeout through OperationRunner
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: claude/14 A9 line 51; `src/platform/unite/operations.ts`
Acceptance:
- [x] With a timeout injected on the reschedule call, `executeReschedule` reaches each of the three outcomes (landed →
      applied, old values → pending, something else changed → needs_attention), with no blind second write.
Result: simulator gained `timeout_after_apply`, `injectWriteFault` (reads no longer eat the one-shot fault) and a
`writes` log; 4 tests in `a9-unite-simulator.test.ts`, 3 mutations caught (incl. a blind retry). A9 107 tests.

## S17-36 A11 telemetry capture from HTTP and worker tests
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PROOFS A11 residual risk 1; `test/support/telemetry-capture.ts`
Acceptance:
- [x] `test/http-pipeline.test.ts` and `test/runtime.test.ts` feed the capture; the privacy scan reads their output;
      a planted leak there fails the scan.
- [x] The A7 telemetry test fails when its capture is missing and no longer swallows search errors.
Result: `startApi` records every log line (all HTTP tests), `runtime.test.ts` records the worker's logger and metrics;
the scan read 130 real log lines and passed; a planted e-mail in the capture fails it (`app-log:131 email`). A7 gained a
canary, a no-swallow search and a planted-term test.

## S17-37 A6 nightly rebuild schedule and stale-key alert
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-052 (amended), 05e §7; `src/platform/reporting`
Acceptance:
- [x] A scheduled kind enqueues the nightly scope rebuild per tenant once a day (tested on TestClock).
- [x] A read/metric reports the oldest dirty key age; above 15 minutes it logs an alert event code (tested).
- [x] No successful recompute for a tenant with dirty keys in 30 minutes logs an alert event code (tested).
- [x] A short rebuild runbook (`docs/runbooks/reporting-rebuild.md`). Definition-version change: deferred to M7 (triage).
Result: `reporting.nightly_rebuild` (perpetual per tenant, 02:00 UTC, re-arms itself; `ensureNightlyRebuild` is race-free
with an advisory lock and runs from the worker at start and hourly); `reportingHealth` (gauge + `reporting.dirty_stale`,
`reporting.recompute_stalled`) counted from the work queue through the dispatcher's own columns (it may read
`claimed_at`, not `finished_at`). `test/reporting-schedule.test.ts` (7 tests), 5 mutations caught.

## S17-38 A5 independent check and PROOFS clean-up
Status: done 2026-11-02 (Claude Code; independent-reviewer: A5 is not a plain PASS, recorded as PARTIAL with two product-bound gaps) · Depends on: — · Context: claude/14 A5 line 47; PROOFS A5, A10
Acceptance:
- [x] `independent-reviewer` checks every A5 criterion against a passing test; the result reads PASS (no "platform
      level") or lists the gap.
- [x] Out-of-date "Missing" text corrected: A5 "HTTP 410 mapping"; A10 (a), (f), (k) closed by S17-26; A10 sweep and
      lister milestone M5 (not M11).
Result: reviewer per criterion - late commit PASS (no mutation was on record: added, the filter removal fails the test),
restore/migration entries WEAK (origin labels written by the test; no real writer), no personal data PASS (columns), 410
PASS (test-only route), sequencer while paused PASS (maintenance and suspension). A5 now reads PARTIAL; 5 fresh green runs.
PROOFS: A5 "HTTP 410 mapping" and "7 of 7" corrected; A10 list (a), (f), (k) already closed by S17-26 and the sweep/lister
milestone is M5 in the A10 text above.

## S17-39 A8 one occupancy-write helper that always locks
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-061; `src/platform/booking/commands.ts` (`lockResources`)
Acceptance:
- [x] Every insert or update of `resource_occupancy` goes through one helper that calls `lockResources` first; a test
      (source scan or behaviour) fails if a write bypasses it.
Result: `booking/occupancy.ts` is the only writer; `occupy` and `moveOccupancy` need the `LockedResources` that only
`lockResources` returns (same transaction, same resources). 3 tests in `a8-double-booking.test.ts`; 4 mutations caught,
including removing the row lock (the race tests fail). A8 38 tests.

## S17-40 Booking commands require the event bus
Status: done 2026-11-02 (Claude Code) · Depends on: — · Context: PADR-052 (A6 gap j), 051; `src/platform/booking/commands.ts`
Acceptance:
- [x] `events` is a required argument of the booking commands (type error if missing); existing callers pass it.
Result: required on create, reschedule, cancel, rebook and attendance; 54 test call sites now pass `testEvents()`
(`test/support/events.ts`). A4, A6, A8 green.

---

## Ledsak comparison gaps (added 2026-10-25, for M1/M9 planning)

These three gaps were found in the Ledsak comparison (`docs/status/LEDSAK_COMPARISON.md`). They are
not Stage 17 tasks but are recorded here so `/plan-milestone` picks them up.

- **IP Restrictions**: tenant setting under PADR-017. Scope into M9. Admin configures allowed IP
  ranges; enforcement on every request. No migration or architectural change needed.
- **Product Catalogue**: add a `product` entity. Scope into M1 (core entities) or M9 (settings).
  Field catalogue (PADR-004) and RLS patterns already support it. Needs a migration, routes,
  and a Settings > Products UI.
- **Custom Entities**: the vertical-extension seam (PADR-026) exists. A tenant-facing "create your
  own entity type" UI is later-stage. Not needed at launch.

Owner decision needed: scope IP restrictions and product catalogue into M1 or M9. Recommendation:
M9 for both (they are settings features, not core CRM entities).

