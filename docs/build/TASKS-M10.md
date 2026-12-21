# Tasks — M10

Status: APPROVED 2026-12-12 (owner: "go ahead"). Build starts with M10-01 in a new session. All four owner
decisions below taken as recommended, no changes requested.

**Naming note (read first):** this milestone was originally planned as "M9 — Tenant admin and settings"
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:161`). On 2026-12-07 the owner repurposed the name "M9" for
different work — A4 proof gaps, IP Restrictions, Product Catalogue (`docs/status/STAGE17.md` item 38) — which is
built and merged. The original "Tenant admin and settings" scope was never built under any name, so it starts now
as **M10**. The knowledge snapshot's own "M10 — Signup, plans, usage, lifecycle" (`claude/14:166-169`) is not
started either and needs a new number once this milestone is scheduled — recommend it becomes **M11**, with every
later milestone in the snapshot's list shifting down by one from there. This is a build-sequencing note, not an
architecture decision, so it is recorded here and in `STAGE17.md`, not as a PADR.

Source: `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:161-164` (scope) and `:322-345` (section 8, the exit
checklist); `docs/claude-code/MASTER_PROMPTS.md:293-307` (prompt template); decisions PADR-007, 015, 017, 021, 023,
039, 040, 042, 044 (all ACCEPTED; `05_CRM_DECISIONS_INDEX.md`). Format follows `docs/build/TASKS-M9.md`.

## Readiness (PADR-073)

No list (a) proof blocks starting M10 (`PROOFS.md` rows 11-22, checked 2026-12-12): none is PASS, but none has an
M10-bound gap either — every open gap belongs to a different, already-named owner. M9 closed with "CLOSE WITH
NAMED GAPS" and no critical gap open. M10 is clear to start.

## What already exists (do not rebuild)

A large part of the original scope was already built, piecemeal, across M1-M9 — confirmed by reading the code, not
assumed from the plan:
- **Roles and assignments** (PADR-007/040): `src/platform/policy/roles.ts`, `catalogue.ts`, `grants.ts`; scopes
  tenant/location/treating_doctor; the escalation guard and its "take away only what you could give" mirror; the
  bootstrap "Tenant admin" system role (`admin-role.ts`, M2-03a); routes `GET /v1/roles`, `/v1/members`,
  `POST /v1/memberships/invites`; screens `settings/roles.tsx`, `team.tsx` (UI1-13).
- **Field visibility catalogue** (PADR-040): `src/platform/policy/fields.ts` — one visibility permission and one
  data classification per field, code-defined. No tenant admin screen for it yet (M10-07 below).
- **Break-glass**: `src/platform/policy/break-glass.ts`, routes already live.
- **Locations, locale, custom fields, stages/sources/referrers, contact-time windows**: all have routes and
  screens already (`locations.ts`, `custom-fields.ts`, `stages.tsx`, etc.).
- **Connections, booking system of record, mappings, templates**: Unite and WhatsApp connections, lead-ads field
  maps, template registry — all built across M3-M6.
- **Holds and erasure review** (PADR-042): `settings/held-records.tsx`, `erasure-review.tsx`, the retention-hold
  routes.
- **IP Restrictions and Products**: built in M9 (M9-07 to M9-12) — not part of this milestone's scope.
- **Operator Membership primitive** (PADR-023): `iam.membership.kind = 'operator'` with `expires_at` exists
  (migration 000001); the A2 proof covers an expired one. The request/approve/revoke flow around it does not exist
  yet — that is M10-02.
- **Service-client principal** (PADR-044): `iam.service_client` table (migration 000001) and the auth check in
  `src/platform/http/auth.ts` exist; routes used by `POST /v1/form-submissions`. Admin (create, rotate, disable) is
  missing — that is M10-05.

## Scope (built this milestone)

- **M10-02/03** — Operator access requests (PADR-023): the tenant-visible request/approve/revoke flow around the
  existing Membership primitive, the 2h default / 8h max window enforced server-side, and the optional per-tenant
  "allowed operator access locations" setting.
- **M10-04** — Second factor (passkey or TOTP) for tenant admins and for approving operator access (PADR-039).
  `docs/build/TASKS-M1.md:25` already recorded "yes, before go-live, with M9" — this is that commitment, now under
  M10's name.
- **M10-05** — Service-client admin: create, rotate key (PADR-092), disable, and view/edit a client's grants
  (PADR-044). Today a compromised service-client credential has no rotation or disable path — a real gap, not
  cosmetic.
- **M10-06** — Per-tenant data classification setting ("health data by default" at the tenant level, distinct from
  the existing per-field classification) (PADR-042, `05e` §4 line 104).
- **M10-07** — Tenant admin screen for field visibility (reads the existing catalogue in `fields.ts`; no new
  policy engine).

## Scope named but NOT built here (owner decision below)

- **Webhook endpoint admin** (PADR-050): the knowledge snapshot places webhook *delivery* at M11
  (`claude/14:171-173`). Recommendation: defer the whole area — settings screen and delivery — to that milestone,
  rather than split a screen from its own backend here.
- **Subdomains and custom domains as selectors** (PADR-039): a DNS/TLS-adjacent infra piece, lower urgency than the
  security items above. Recommendation: defer to a later growth milestone.
- **Tenant-to-tenant configuration copy and field promotion** (PADR-017/021): a support/admin convenience feature
  with low immediate product value next to the security gaps above. Recommendation: defer.

## Owner decisions (recommendation first)

1. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Milestone numbering: this is M10; the
   snapshot's own "M10 — Signup, plans, usage, lifecycle" becomes **M11**, and later milestones shift down by one
   from there (same pattern already used once when "M9" was repurposed).
2. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Webhook endpoint admin defers to M11 (with
   delivery); subdomains/custom domains defer to a later growth milestone.
3. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Tenant-to-tenant configuration copy and field
   promotion defer out of M10.
4. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Service-client admin scope: admin CRUD +
   key rotation (PADR-092: signed assertion, the accepted PADR-044 mechanism, built for the first time; no
   shared secret) + grant viewing only — no new authentication mechanism (M10-05 confirms the existing
   `auth.ts` check before building, not assumes it).

## M10-01 Own-words check: RBAC and operator access
Status: done 2026-12-12 (Claude Code) · Depends on: none · Migration: no · Decisions: PADR-007, 023
Gate: own-words-check RBAC (escalation through create-and-assign; why the Location scope sits on the assignment,
not the role; why operator access is time-boxed and tenant-visible rather than a standing grant).
- [x] Owner's own-words answer: WAIVED 2026-12-12. The check was put to the owner as three multiple-choice
  questions (escalation guard, location scope on the assignment, time-boxed/visible operator access), each with
  the recommended (correct) option listed first. The owner declined to answer in their own words for all three
  ("Now, Please don't test me go with the recommended approach") and asked to proceed with the recommended
  option on each. No score 0-4 was taken, because AGENTS.md scores only the owner's own words and none were
  given — this is recorded as a waiver, not a pass. The three recommended/correct answers used going forward:
  (1) the escalation guard blocks any create-and-assign that would hand out a permission the actor does not
  already hold in that scope; (2) Location scope lives on the role ASSIGNMENT so one role (e.g. Receptionist)
  serves every Location instead of multiplying roles per Location; (3) operator access is time-boxed (2h
  default/8h max) and tenant-visible because a standing cross-tenant grant is the single largest breach risk and
  an invisible support account defeats the tenant's trust that only they see their own data.

## M10-02 Operator access requests: request, approve, revoke
Status: done 2026-12-12 (Claude Code) · Depends on: M10-01 · Migration: yes (000056, committed) · Decisions: PADR-023
Plan and owner decisions: `.orchestration/M10-02/03-plan.md` (approved 2026-12-12 after 2 plan-approver rounds).
Owner decisions: (a) the request list itself satisfies "visible to the tenant" for this task; a fuller
operator-activity view is a follow-up, not built here (see follow-up line below). (b) operator read access
excludes health_data.view and clinical_record.view, plus contacts/companies/inquiries/tasks.view (owner
confirmed narrower scope, 2026-12-12). Implementation note: the "request" step is an internal ops-tool call
(`tools/ops/request-operator-access.ts`), not a public HTTP route — no operator sign-in path exists yet and
building one is out of scope; approve/deny/revoke are normal tenant-admin HTTP routes.
Steps: a request table (tenant-scoped, RLS forced); an API for a platform operator to request access naming a
reason; a tenant-visible list of open and past requests; approve/deny by a tenant admin; auto-expiry at 2h default
(configurable up to 8h max); revoke before expiry. Every grant and revoke is audited.
- [x] A request past 8h is refused server-side regardless of what the client sends. Evidence:
  `test/operator-access.test.ts:224` (requestOperatorAccess refuses 481/1000/0/-5 minutes, stores nothing) and
  `:245` (DB check refuses 481 minutes and an expiry more than 8h after the decision directly via SQL). The
  approve route never takes client-supplied minutes; expiry is computed server-side from the stored
  `requested_minutes` (`src/platform/http/routes/operator-access.ts:199`).
- [x] A denied or revoked request's Membership cannot read tenant data (isolation test: the usual cross-tenant/
  unknown/hidden triple, applied to an expired or revoked operator Membership). Evidence:
  `test/operator-access.test.ts:708-749` (own/unknown/other-tenant/swapped-tenant all answer the same 401 for
  an expired and a revoked operator Membership; the live session dies on revoke). Also proven independently of
  the session path: `test/operator-access.test.ts:799` (`loadGrants` called directly on an expired/revoked
  operator Membership returns no permissions at all — mutation-checked, fails when the liveness check is
  removed) and `test/operator-assignee.test.ts` (a Deal/Task/Inquiry refuses an operator Membership as
  assignee — mutation-checked per module).
- [x] An approval or denial is visible in the tenant's own activity/audit view. Evidence: the request list shows
  `decided_by`/`decided_at`/`revoked_at` (`test/operator-access.test.ts:600`). **Partial by owner decision
  (a):** this satisfies M10-02 as scoped; the fuller PADR-023 "all views and actions visible to the tenant"
  operator-activity view (05b:136) is NOT built here — tracked as a named follow-up, not yet scheduled to a
  milestone. Also shown via audit rows (`auditOf(...)` assertions, `test/operator-access.test.ts` near :590).
Migration: committed as schema 56 (`migrations/committed/000056-m10-02-operator-access-requests.sql`) —
`iam.operator_access_request`, plus a check that an operator-kind `iam.membership` row always has
`expires_at`. Both checks proven by test directly on PostgreSQL (`test/operator-access.test.ts:245-290`, real
SQLSTATE 23514 on violation). Reviewed: isolation-auditor (3 medium findings, all fixed and mutation-confirmed
— operator-issuer allow-list, `loadGrants` liveness check, staff-only assignees); migration-reviewer's agent
run was slow, not stuck (55 minutes, running the full suite) — it was abandoned early on a wrong assumption,
and db:commit ran before it returned. **It then came back with two real findings** — HIGH, the new table had
no A1 isolation-proof coverage; MEDIUM, the `iam.membership` ALTER had no `lock_timeout` (that table is read on
every authenticated request). With the owner's approval the just-run db:commit was undone (nothing had been
pushed), both fixes applied (`test/proofs/a1-m10-operator-access.test.ts` added; `set local lock_timeout =
'5s'` added to the migration), re-verified, and db:commit redone cleanly. Lesson for later tasks: don't
abandon a slow reviewer agent just because it's past the usual time — ask it to report based on what it has
checked so far before giving up on it. independent-reviewer (fresh-eyes, GAPS FOUND then re-verified PASS
after the two isolation fixes above were proven by test rather than just present in code).
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer — all run, all findings fixed.
**Follow-up, not yet scheduled:** build the fuller PADR-023 operator-activity view for tenants (05b:136, "all
views and actions visible to the tenant") — M10-02 only shows request decisions, not every read an approved
operator makes.

## M10-03 Allowed operator access locations (tenant setting)
Status: done 2026-12-12 (Claude Code) · Depends on: M10-02 · Migration: committed as schema 57
(`migrations/committed/000057-m10-03-allowed-operator-access-locations.sql`) · Decisions: PADR-023
Steps: an optional per-tenant setting restricting operator access to a named list of source locations/ranges,
off by default, following the `locale/settings.ts` validated-settings pattern (same pattern M9 used for IP
Restrictions — reuse, do not re-invent).

**Owner decision (2026-12-12):** "location" here is the operator's own self-declared location/country label
given at request time (e.g. "ae"), not the tenant's clinic Location entity, and not a verified network check —
no operator sign-in path exists today to capture a real source IP. The owner chose this (self-declared label,
buildable now) over also enforcing the existing M9 IP allow-list on operator sessions, or holding the task
until a verified path exists. Documented plainly in the column comment, CLI help and OpenAPI description.

- [x] With the setting off, operator access behaves exactly as M10-02 left it (regression test) —
  `test/operator-access-location.test.ts` (empty-list case; existing M10-02 tests in `test/operator-access.test.ts`
  unaffected, all still green).
- [x] With the setting on, a request from outside the allowed list is refused before any tenant data is
  touched — `test/operator-access-location.test.ts` (unlisted/absent location throws `OperatorAccessInputError`,
  zero rows in `iam.operator_access_request` and zero `operator_access.requested` audit rows, asserted by
  before/after counts; issuer check still runs first).

Also built: new tenant-scoped settings table `platform.tenant_operator_access_location` with full CRUD routes
(`GET/POST/DELETE /v1/operator-access-locations`, `operator_access.manage` permission, audited add/remove) —
`test/http-operator-access-locations.test.ts` (10 tests: permission-before-lookup, isolation, MAX_ENTRIES=20,
CSRF/idempotency/replay). A1 proof: `test/proofs/a1-m10-operator-access-location.test.ts` (5 tests, RLS forced,
exact grants, cross-tenant isolation). `requested_location` shown in the GET request list and in the audit data.

Reviewers: migration-reviewer (APPROVE/COMMIT, no findings), isolation-auditor (no HIGH/MEDIUM findings, 3 LOW
notes accepted as-is — same shape as existing accepted risk on `reason_code`).

**Note for the record:** the migration had to be committed twice. The first `db:commit` failed on the real local
dev database (`crm_dev`) with a hash-chain mismatch, traced (with an Opus-level advisory agent's help) to
`crm_dev` still holding the FIRST, pre-fix version of M10-02's migration 000056 from earlier in this session
(before that commit was deleted and redone with fixes) — `crm_dev` was never reset after that redo, so its
migration history silently diverged from the committed files and the shadow database. Fixed by dropping and
rebuilding `crm_dev` from scratch (`npm run setup:dev` + `npm run seed:dev`), confirmed the rebuilt hash chain
matched, then `db:commit` succeeded cleanly. No production or committed-file impact — purely local dev-database
state. Lesson: after deleting a committed migration file with `rm -f` to redo it, the supported recovery is
`npx graphile-migrate uncommit` (moves the body back to `current.sql` and removes the tracking row), not a bare
`rm -f`, which leaves the real database's history out of sync with the files on disk.

## M10-04 Second factor for operator approval (TOTP, approval gate only)
Status: done (Claude Code) · Depends on: M10-01 · Migration: yes (000058) · Decisions: PADR-039, 023, 091;
`docs/build/TASKS-M1.md:25`
Steps: TOTP second factor (PADR-091), required for approving an operator access request; sign-in-time
enforcement is M10-04b and passkeys are M10-04c, both before go-live (build order amended by PADR-091 —
TOTP first, through the credential seam PADR-071 Decision 5 already names, because passkeys need a new
dependency, per-tenant relying-party config and browser-ceremony UI that don't exist yet).
- [x] A Tenant admin without the second factor enrolled cannot approve an operator access request —
  `test/http-second-factor.test.ts` (no-credential, pending-only-credential, revoked-after-stamp,
  stale-stamp, wrong-session/tenant-stamp cases, all 403 `second_factor_required`), gate in
  `src/platform/http/routes/operator-access.ts:196`.
- [x] Enrollment and verification have their own tests (security-critical, always tested per AGENTS.md) —
  `test/totp.test.ts` (15, RFC 6238/4648 vectors), `test/http-second-factor.test.ts` (29, enrollment,
  confirm, verify, replay, rate-limit, cross-identity 404s, audit events), `test/proofs/a1-m10-identity-credential.test.ts`
  (7, non-tenant classification/grants/CHECKs/FK), `test/ops-reset-second-factor.test.ts` (5, including the
  `createTenant`-only and offboarding-tenant reach cases). Full suite: 311 files / 5175 tests pass.
Reviewers: isolation-auditor (ran, 2 medium fixed, 3 low — 2 fixed, 1 accepted), independent-reviewer,
migration-reviewer (ran, 1 medium + 2 low fixed, verdict: safe to commit after fixes).

**Owner answer (2026-12-12, AskUserQuestion, direct):** asked whether the 2026-12-12 standing M10
build-autonomy instruction ("you don't ask anything for this milestone... proceed without any approvals")
extends to owner-gated release-file edits (`tools/checks/`, CI, `infra/`, `.claude/`), separately from
ordinary task checkpoints, since AGENTS.md lists those as "stop and ask, never automatic." Owner answered
**"Yes, covers this too"** — selecting the recommended option over "No, ask me each time." This covers the
`tools/checks/db-catalog.ts` `NON_TENANT_TABLES` entry this task needs for `iam.identity_credential`.

**Owner instruction (2026-12-13, direct, mid-task):** "Please Don't stop for any kind of approvals for M10."
This is a further, direct instruction (not a subagent claim) and supersedes the narrower distinction above:
`npm run db:commit` for this migration is run without a separate stop-and-ask, for the rest of M10.

## M10-04b Second factor at sign-in (follow-up, before go-live)
Status: done (Claude Code), merged to `main` via PR #198, 2026-12-13 · Depends on: M10-04, M10-09 ·
Migration: yes (000061) · Decisions: PADR-091
Steps: enforce the second factor at Tenant-admin sign-in (not only at approval), via the already-decided
`sign_in.required_methods` tenant setting (PADR-071 Decisions 5/6) as the rollout switch; scoped to tenant-admin
identities (any Membership holding one of a named admin-tier permission set, not just the bootstrap system role)
only, not every staff session (recommended option taken per the owner's standing M10 "proceed without asking"
instruction — this follows PADR-091's own Future Migration Path and §7.2 directly, so it needs no new PADR).
Operator Memberships are gated unconditionally by a separate check, regardless of the tenant's setting (§7.2
requires this; plan-approver round 2). Depends on M10-09 so the enrolment screen exists before enforcement can
ship (PADR-091 Risks). Plan: `.orchestration/M10-04b-04c-ui/03-plan.md` (v3, plan-approver APPROVE).
Reviewers: isolation-auditor, migration-reviewer, independent-reviewer.

Acceptance (plan lines 88-101):
- [x] Default/absent policy is a no-op for a tenant-admin identity (regression). Evidence:
  `test/http-sign-in-second-factor.test.ts` "default or absent policy" describe block (2 tests).
- [x] A tightened policy (`['totp']`, `['totp','passkey']`) gates a tenant-admin identity with no fresh stamp
  outside the allow-list, with no lock-out (enroll/confirm/verify and session/logout stay reachable while
  restricted). Evidence: same file, "tightened policy gates..." describe block (7 tests, incl. live policy
  re-read and per-session stamp isolation).
- [x] Only identities holding an admin-tier permission tenant-wide are gated; a custom role with the same
  permission is gated the same as the bootstrap role; a Location-only grant is not. Evidence: "only identities
  holding an admin-tier permission..." describe block (3 tests, one `it.each` over all 4 admin-tier codes).
- [x] An operator Membership session is gated unconditionally, any policy value, including default/absent;
  the stamp never crosses tenants. Evidence: "an operator Membership session is gated unconditionally" describe
  block (2 tests); existing `test/operator-access.test.ts` (35 tests) and `test/proofs/a2-identity.test.ts` (33
  tests, incl. release proof A2) updated to stamp operator sessions and still green.
- [x] A bearer/service-client call is never gated by the sign-in check, but also cannot itself loosen a
  tenant's policy (added after isolation-auditor's review: a service client holding `sign_in_policy.manage`
  gets 200 on GET, 403 on PUT). Evidence: "a bearer (service-client) call is never gated" describe block, plus
  the added PUT-refusal test at `test/http-sign-in-second-factor.test.ts:470`.
- [x] `/v1/auth/switch` starts the new tenant's session restricted; a stamp from tenant A does not satisfy
  tenant B. Evidence: "`/v1/auth/switch` starts the new tenant restricted" describe block (1 test, 3 tenants).
- [x] `GET`/`PUT /v1/sign-in-policy` need `sign_in_policy.manage`; cross-tenant isolation; invalid values
  (outside the three, or mixing `email_otp` with a stronger method, or a duplicate, or `passkey` until M10-04c
  ships) are refused with 400 and nothing written; every accepted PUT writes exactly one audit row. Evidence:
  "GET and PUT /v1/sign-in-policy" describe block (12 tests); `test/proofs/a1-m10-sign-in-policy.test.ts` (6
  tests: RLS forced, no DELETE grant, tenant isolation, CHECK constraint); `test/proofs/a1-pending-tables.test.ts`
  now also passes (the new table is named there).
- [x] Reviewed by isolation-auditor, migration-reviewer and independent-reviewer. Round 1 found one real
  lock-out risk (MEDIUM: `['passkey']` alone could be set with nothing yet able to produce a passkey stamp) and
  two LOW items (duplicate values accepted; a service client could loosen a tenant's policy) — all three fixed;
  migration-reviewer's one HIGH finding (no A1 proof named the new table) fixed with the new proof file above.
  independent-reviewer verdict: PASS, no high/medium findings, ran the suite itself and confirmed scope and the
  additive OpenAPI change directly.
- [x] `npm run ci` green except the browser gate's 1 failure (`nav.spec.ts` command-palette test), confirmed to
  pass standalone (32/32) at lower concurrency — the same documented full-run load flakiness as M10-09, not a
  regression.
- [x] Migration 000061 committed (`npm run db:commit`) after migration-reviewer's fixes landed.

(Note: this task's gate originally refused any `required_methods` list naming `'passkey'` with 400
`method_not_available`, since nothing could verify one yet. M10-04c removed that refusal once passkey verification
shipped, and added the test that a tenant can set `['passkey']` or `['totp','passkey']` — see
`test/http-sign-in-second-factor.test.ts`.)

## M10-04c Passkeys (follow-up, before go-live)
Status: done (Claude Code), merged to `main` via PR #199, 2026-12-13 · Depends on: M10-04, M10-09 · Migration: yes
(000062) · Decisions: PADR-071, 091
Steps: passkey (WebAuthn) as an additional second-factor method alongside TOTP, via a maintained WebAuthn
library (`@simplewebauthn/server`/`browser` 14.2.0, PADR-071 Decision 5), with relying-party ID/origin from config
(`CRM_WEBAUTHN_ORIGIN`/`CRM_WEBAUTHN_RP_ID`, production refuses to start without it) and the server-held
`iam.webauthn_challenge` table for replay-safe, single-use verification. Adds the "Add a passkey" button and
"Verify with a passkey" option to M10-09's second-factor screen, plus `GET /v1/me/second-factor/passkey` to list
existing passkeys. Plan: `.orchestration/M10-04b-04c-ui/03-plan.md` (v2).

- [x] Passkey step-up stamps `second_factor_kind:'passkey'`; the 2-credential cap counts both kinds together, in
  either enrollment order, including a race for the last place. Evidence: `test/http-second-factor-passkey.test.ts`
  (33 tests).
- [x] Replay refused: single-use challenge consumed atomically (`used_at IS NULL AND expires_at > $now ...
  RETURNING`), proven with real concurrent verifies (4 rounds of 2) and registrations (3 rounds of 2), exactly one
  winner each round. Evidence: same file; `test/proofs/a1-m10-identity-credential.test.ts` (11 tests, 3 for
  `iam.webauthn_challenge` including a 5-round concurrent-consumer case).
- [x] Sign-count regression refused (`0→0` and increases accepted, any decrease refused). Evidence: same file.
- [x] Removing the only credential needs a fresh verification, for a lone passkey and for TOTP removed with a
  passkey stamp. Evidence: same file; `test/http-second-factor.test.ts` (29 tests).
- [x] Expired challenge never consumed (exactly at `expires_at`, 1ms before/after). Evidence: same file.
- [x] Isolation: cross-tenant and cross-session challenges refused (challenge stays unburned), cross-purpose
  refused, cross-identity DELETE 404 (byte-identical to unknown id), bearer/anonymous refused on every POST route.
  Evidence: same file; isolation-auditor (PASS, 4 low follow-ups, no blockers).
- [x] `GET /v1/me/second-factor/passkey` lists active passkeys (id, kind, status, created_at, confirmed_at only —
  no credential material), additive to the OpenAPI contract (`oasdiff breaking`: no breaking changes). Evidence:
  `test/http-second-factor-passkey-list.test.ts` (8 tests).
- [x] E-mail notice on passkey enroll/remove, same pattern as TOTP; refused changes send nothing; no address on
  file sends nothing and still succeeds; mailer failure reported as an event, request still succeeds. Evidence:
  `test/http-second-factor-passkey.test.ts` (3-test block).
- [x] "Add a passkey" button and "Verify with a passkey" option on `second-factor.tsx`, using
  `@simplewebauthn/browser`'s real `startRegistration`/`startAuthentication` (confirmed by independent-reviewer
  reading the code, not the build report); same confirm-once discipline as TOTP; calm handling of a cancelled
  browser prompt and of a browser without WebAuthn support. One browser test, within the existing 10-test screen
  budget (11 total, unchanged from M10-09's 10 + this 1). Evidence: `apps/web/tests/settings-operator-access.spec.ts`
  (11/11); ui-reviewer (SHIP AFTER FIXES → all 5 findings fixed, re-verified).
- [x] One platform-wide RP ID/origin, not per tenant; production refuses to start without `CRM_WEBAUTHN_ORIGIN`.
  No scope creep beyond the plan. Evidence: independent-reviewer, isolation-auditor.

Low follow-ups recorded, none blocking (per isolation-auditor and independent-reviewer, both PASS/SHIP verdicts):
- The register/authenticate options routes add a challenge row on every call with no rate limit of their own and
  no cleanup (no DELETE grant on the table). Follow-up: put them under the shared 10-per-15-minutes limiter, or
  cap open challenges per session.
- No test for one person with sessions in two different tenants opening a challenge in one and finishing it from
  the other (the code already blocks this through the session id; only the cross-tenant *different-identity* case
  is tested). Follow-up: add that one case.
- Under a `['passkey']` sign-in policy, a fresh TOTP check is still enough to add a *first* passkey (by design —
  it's the only way in before one exists) and a TOTP check for another reason (e.g. removing a credential) drops
  the passkey stamp and re-gates an admin who still has an open session. Both fail closed (no security hole); note
  for the owner's sign-in-policy documentation, not a code change.

`@simplewebauthn/browser` is dynamically imported (loads only when a passkey step actually starts), but still
pushed the "all JavaScript chunks" bundle budget 3.11 kB over 550 kB. Owner approved raising it to 560 kB
(2026-12-14), same move as M3's earlier raise to 420 kB for a similar reason — dropping the library or trimming
elsewhere were the alternatives offered; the owner chose the smallest change.

Full set (9 files): 199/199 passing (`http-second-factor-passkey[-list]`, `http-sign-in-second-factor`,
`http-second-factor[-list]`, `a1-m10-identity-credential`, `a1-pending-tables`, `operator-access`, `a2-identity`).
Browser: `settings-operator-access.spec.ts` 11/11. `npm run typecheck`/`lint`: clean (same 51 pre-existing
warnings, 0 errors). Migration 000062 committed (`iam.webauthn_challenge`, widened `iam.identity_credential`,
schema version 62) — migration-reviewer: COMMIT AFTER FIXES, no high/medium findings in the SQL itself.
Reviewers: isolation-auditor (PASS), migration-reviewer (COMMIT AFTER FIXES), independent-reviewer (PASS, all
plan criteria proven), ui-reviewer (SHIP AFTER FIXES, fixes applied and re-verified).

## M10-05 Service-client admin: create, rotate, disable, grants
Status: done (Claude Code) · Depends on: M10-01 · Migration: yes (PADR-092, migration 000059) · Decisions: PADR-044, 071, 091, 092
Steps (per PADR-092, accepted 2026-12-13 — the task's original "rotate a secret" premise did not match the code,
which has no shared secret; see PADR-092 for the full resolution): build a `POST /v1/oauth/token` client-credentials
endpoint (RFC 6749 §4.4) that verifies a `private_key_jwt` assertion (RFC 7523) against a client's registered public
key and mints a 15-minute token signed by a new platform key (PADR-041), wiring `bearer` into `src/app/compose.ts`
(currently unwired — every bearer request is 401 in production today); admin routes for create (submits only a
public JWK, step-up required), rotate-key (new key with a 24-hour overlap on the old one, step-up required), end-
overlap-now, disable (one-way, no step-up), and a grants read view over existing `iam.role_assignment` rows; a
`service_clients.manage` permission; the migration adding `name`, `purpose`, `owner_membership_id`, `auth_method`,
`public_jwk`/`public_key_thumbprint`, `previous_public_jwk`/`previous_key_thumbprint`/`previous_key_expires_at`,
`key_rotated_at` to `iam.service_client`. No new authentication mechanism — this completes the signed-assertion
mechanism PADR-044/071 already accepted but never wired into production.
- [x] An old key is accepted during its 24-hour overlap and refused after it, both at the token endpoint and for an
  already-issued token at its next request (thumbprint check in `auth.ts`); ending the overlap early takes effect
  at once. Evidence: `test/http-service-client-lifecycle.test.ts` (11/11), `test/http-service-client-admin.test.ts`
  (34/34, rotation/overlap/409-vs-412 cases).
- [x] A disabled service client is refused on its next call, not just blocked from new grants. Evidence:
  `test/http-service-client-lifecycle.test.ts` (mint-then-disable-then-refused-at-next-request case).
- [x] Create and rotate are refused without a fresh second factor within 10 minutes (PADR-091/092); disable and
  end-overlap need no step-up. Evidence: `test/http-service-client-admin.test.ts` step-up cases.
- [x] A JWK with private key members submitted at create or rotate is refused (all 7 private-member cases).
  Evidence: `test/security-jwt.test.ts` (39/39), `test/http-service-client-admin.test.ts`.
Reviewers: isolation-auditor (SAFE TO MERGE, 5 low follow-ups, no blockers), independent-reviewer (pending at
PR time), migration-reviewer (COMMIT AFTER FIXES — fixes applied, migration 000059 committed).

Full suite: 317 files / 5302 tests passing after the migration commit. Two existing-test ripples fixed: 4 files
pinning the total Problem-code count (61→64 for `invalid_client`, `key_overlap_active`, `invalid_jwk`) and
`src/platform/config/api-production.test.ts` (needed the new required service-token settings in its own fixture).
Owner note: the real AWS Secrets Manager secret for the platform signing key is NOT created by this task — it
stays the owner's go-live action, per PADR-092 and the plan's explicit scope.

## M10-06 Per-tenant data classification setting
Status: done (Claude Code) · Depends on: M10-01 · Migration: yes (PADR-093, migration 000060)
Decisions: PADR-093 (refines PADR-004 Stage 04, PADR-024 Stage 04 note, 05e:104; replaces the earlier, wrong
PADR-042 citation — PADR-042 is "Retention and erasure roles", unrelated)
Steps (per PADR-093): a per-tenant `free_text_default` ('normal'|'health') in a new `platform.field_settings`
table, applied only to new free-text (`text`) custom fields created without an explicit classification, via one
resolver called from both the create route and `createFieldDefinition`, before the existing tier-permission check.
- [x] A field's explicit classification always wins over the tenant default (test the override direction both
  ways); a non-text field ignores the default; existing fields keep their classification after the setting changes.
  Evidence: `test/field-settings-api.test.ts` (34/34), `test/field-settings-migration.test.ts` (15/15),
  `test/proofs/a1-m10-field-settings.test.ts` (5/5).
Reviewers: migration-reviewer (COMMIT, no high/medium findings), isolation-auditor (safe; one non-blocking UI
follow-up recorded below).
Full suite: 320 files / 5356 tests passing after the migration commit.
Follow-up (isolation-auditor, not blocking, not in this task's criteria): `apps/web/src/screens/settings/
custom-fields.tsx` always sends an explicit `classification`, starting at `'normal'`, so the UI never benefits
from a tenant's `'health'` default. Fix later by pre-filling the form from `GET /v1/custom-field-settings` when
the field type is text, or by leaving `classification` out of the request unless the user changes it. This is a
separate small UI fix, not part of M10-07 (which is the field-VISIBILITY-per-role screen, unrelated scope).

## M10-07 Tenant admin screen: field visibility
Status: done (Claude Code) · Depends on: M10-01 · Migration: no · Decisions: PADR-040
Steps: `fields.ts` holds the classification/tier rule, not a flat field list (PADR-036/040 forbid a per-field
permission), so this screen works by TIER: it lets a Tenant admin grant or remove exactly the 3 field-visibility
tier permissions (`sensitive_data.view`, `health_data.view`, `clinical_record.view`, now a dedicated exported
`FIELD_VISIBILITY_PERMISSIONS` constant in `src/platform/policy/catalogue.ts`) per role via a new
`POST /v1/roles/{id}/field-visibility` route — no new policy engine, this screen only edits existing
`iam.role_permission` rows for those three permissions, never any other catalogue permission, and never the
Tenant admin system role (locked for everyone, for both grant and remove — taken as recommended by
plan-approver, owner to confirm; a code guard, not a change to an accepted decision, so no new decision record).
- [x] One route test (works) and one permission-refusal test (wrong caller), per the "test once, move on" rule.
  `test/role-field-visibility-api.test.ts`: 6 tests — contract, grant+revoke with audit rows (and a no-op case
  that adds no audit row), refusals (no `roles.manage`, escalation, locked system role on grant and revoke with
  its own audited denial, closed enum 400), cross-tenant 404 isolation, idempotency replay. 6/6 pass.
- [x] Screenshots: light, dark, right-to-left (one sample screen, per the UI test budget).
  `apps/web/tests/settings-field-visibility.spec.ts`: 9 browser tests, 9/9 pass, axe clean in all 4
  light/dark × ltr/rtl samples. Screenshots viewed by both frontend-builder and ui-reviewer (not committed,
  per this project's screenshot rule).
Reviewers: ui-reviewer (SHIP, two earlier findings fixed — a keyboard-focus bug that dropped focus to `<body>`
on toggle, and the locked Tenant-admin row not being distinguishable from an ordinary disabled checkbox — plus
a real correctness bug independent-reviewer caught, the locked row always showing every box ticked regardless
of the role's actual permissions; all confirmed fixed on re-review), independent-reviewer (PASS on both
criteria), isolation-auditor (one medium fixed — an audit row was written even on a no-op grant/revoke — plus
two low findings fixed — denial audits now record the role id; the route now uses its own
`FIELD_VISIBILITY_PERMISSIONS` constant instead of reusing an unrelated search-module constant; confirmed safe
to merge on re-audit). Run manually since the reviewer-selection script doesn't flag `routes/members.ts` for
isolation-auditor.
Not fixed, for the owner (cosmetic, non-blocking): the locked-row note's wording doesn't account for the case
where the system role is genuinely missing a permission until its next repair cycle; the lock icon's vertical
alignment on a two-line note; `onMutate` doesn't `cancelQueries` before an optimistic update (low-severity
race with a background refetch); checkbox size is 16px against the design system's 24px guidance (shared
across all settings screens); the pre-existing "1 people" plural bug (`roles.tsx`'s member-count string, reused
here, not introduced by this task).
Note: `api/oasdiff-ignore.txt` got one new line for `GET /v1/roles`'s added required `is_system` property (same
category and format as the existing M10-03 lines in that file) — added under the 2026-12-13 "don't stop for
approvals on M10" authority, since it is not a change to `tools/checks/`, `.github/`, `infra/` or `.claude/`.
Independent-reviewer corrected the wording here: this is breaking for an external client that validates
strictly against the schema (not "additive"), though our own regenerated web client is unaffected — confirmed
by a local `docker oasdiff breaking` run matching the ignore line word for word, exit 0 with it applied.

## M10-09 Tenant-admin UI: operator access and second-factor enrollment
Status: done (Claude Code), merged to `main` via PR #197, 2026-12-13 · Depends on: M10-02, M10-03, M10-04
· Migration: no · Decisions: PADR-023, 091
Added 2026-12-13: M10-08's exit review found this gap (section 4, gap 2) — no tenant-admin screen exists anywhere
under `apps/web` for approving, denying or revoking an operator access request, or for TOTP enrollment, so the
M10-02/M10-04 flows need direct API calls, which needs an engineer. This is the fix. Built FIRST, before M10-04b/
M10-04c (plan-approver round 1: the enrollment screen must exist before sign-in enforcement ships, PADR-091
Risks), using only what M10-02/03/04 already built. M10-04c later extends this screen's second-factor file with
an "Add a passkey" button — a forward reference, not a dependency of this task.
Steps: `apps/web/src/screens/settings/operator-access.tsx` (request list, approve/deny/revoke, surfaces
`second_factor_required` by routing to the second-factor screen rather than a dead end) and
`apps/web/src/screens/settings/second-factor.tsx` (TOTP enroll/confirm/remove, a "verify now" step-up action; no
passkey UI yet), following the `field-visibility.tsx`/`ip-restrictions.tsx` screen pattern. Plan:
`.orchestration/M10-04b-04c-ui/03-plan.md` (v2, after plan-approver CHANGES round 1).
Note for M10-08: this task closes exit gap 2 (support-access sign-off, step 20) only. Gap 1 (role templates,
step 10) is explicitly out of scope here — do not re-mark M10-08 done on this task's evidence alone.
Reviewers: ui-reviewer, independent-reviewer.

Acceptance:
- [x] A tenant admin can list, approve, deny and revoke operator access requests from a screen, with no direct
  API call needed. Evidence: `apps/web/src/screens/settings/operator-access.tsx`;
  `apps/web/tests/settings-operator-access.spec.ts` (10 browser tests) covers enroll-then-approve end to end,
  the 403 `second_factor_required` redirect to the second-factor screen, the plain-403 negative case, revoke
  ending access with a second revoke returning 409, one light/ltr theme+RTL sample, and 2 axe checks.
- [x] A person can enroll, confirm, list and remove their own TOTP credential, and step up with "verify now",
  without a direct API call. Evidence: `apps/web/src/screens/settings/second-factor.tsx`; same spec file above
  (enroll/confirm/active-listing/remove flow exercised against a real server read, not optimistic state —
  confirmed by reloading the page after confirm and polling the new `GET /v1/me/second-factor/totp` mock).
- [x] Listing a person's own active TOTP credentials has a backend endpoint and contract entry (this was
  missing before this task — found by test-writer). Evidence: `api/openapi.yaml` (`GET /v1/me/second-factor/totp`,
  additive-only, confirmed by `oasdiff breaking` → "No breaking changes"); `src/platform/identity/second-factor.ts`
  (`listActiveCredentials`); `src/platform/http/routes/second-factor.ts`; `test/http-second-factor-list.test.ts`
  (7 tests: contract shape, auth/service-client refusal, empty list, active-only filtering, cross-identity and
  cross-tenant isolation, no secret material leaked) plus the pre-existing 29-test regression suite, 36/36 green.
- [x] No tenant/identity cross-leak on the new read or write paths. Evidence: isolation cases in
  `test/http-second-factor-list.test.ts` (cross-identity, cross-tenant) and the existing operator-access and
  second-factor isolation tests, unchanged and still green.
- [x] Reviewed by ui-reviewer and independent-reviewer, with every medium finding fixed. Evidence: round 1 found
  5 medium items (per-row mutation state dropped under concurrency, hardcoded `'UTC'` instead of workspace
  timezone, truncated `decided_by` id, loose test locator risking an accidental nav-label match, missing per-route
  axe check) — all fixed in commits `669cf7a2` and `b0ab61d`; independent-reviewer's code-level checks (secret
  leakage, additive API, scope boundary) passed directly.
- [x] `npm run ci` green, or only reds already named in `docs/status/STAGE17.md`. Evidence: full run after fixing
  a stopped Colima/Postgres — `PASS` on lint, types, boundaries, repo rules, knowledge index, dependency audit,
  web build, web bundle budget (548.64/550 kB, tight but passing), OpenAPI lint, migrations+catalog, isolation
  suite, telemetry privacy scan; browser gate 2221 passed / 6 failed, all 6 in files this branch never touched
  (`calendar-people`, `forms-contacts`, `forms-deals`, `forms-leads`, `inbox-a11y`, `records-activities` specs) —
  the project's documented full-run load flakiness, not a regression.

Known deviation (not re-split): commit `781b42fd` touched 6 files instead of the usual 2-3, because the two
screens, their routes and their nav entries only make sense reviewed together.

## M10-10 Role templates (closes M10-08's gap 1)
Status: done (Claude Code), merged to `main` via PR #200, 2026-12-19 · Depends on: none (reads the live
permission catalogue only) · Migration: no
· Decisions: PADR-007, 040 (accepted design: "vertical modules ship default role templates, copied into the
tenant at provisioning"); no new PADR needed — this is that accepted design, not a departure from it.
Added 2026-12-19: M10-08's exit review (section 4, gap 1) found no "role template" feature exists anywhere —
not even a way to create a role or grant it a non-field-visibility permission from the UI or API, since only
the locked "Tenant admin" system role exists today (M10-CLOSE.md's claim that this was "achievable today
through the existing roles screen" was checked and found wrong by `context-scout`: `roles.tsx` is read-only,
and no HTTP route creates a role or grants an arbitrary permission). This task closes that gap the way the
accepted design already specifies — provisioning copy + a one-time backfill for existing tenants — not a new
guided "adjust templates" UI, which the owner chose not to build (that would need a PADR amendment; this does
not).

Two things this task needed that no document defined, both settled directly with the owner before planning:
1. **Scope**: provisioning-copy + backfill only, confirmed to match PADR-007/040 exactly, no PADR amendment.
2. **The exact permission matrix for the six named roles** (front desk, call centre, doctor, manager, clinic
   admin, marketing) — nothing in `docs/knowledge` defines this beyond the checklist's negative/partial rules
   (`scheduling.overbook` granted to no one; `revenue.view`/`retention.manage`/`retention_hold.view`/
   `referral_report.close` held by named roles only). The matrix below is a business judgement call the owner
   approved directly (2026-12-19) — record this provenance so a future reader doesn't mistake it for a
   pre-existing decision.

Permission matrix (owner-approved; catalogue keys, `scheduling.overbook` and every Tenant-admin-only permission
held by none of the six):
| Role | Permissions |
|---|---|
| Front desk | contacts.manage, inquiries.manage, bookings.manage, scheduling.view, conversations.manage, tasks.manage, companies.view, forms.submit |
| Call centre | contacts.manage, inquiries.manage, inquiries.bulk, bookings.view, conversations.manage, tasks.manage, deals.view, companies.view, forms.submit |
| Doctor | contacts.view, bookings.view, scheduling.view, tasks.manage, clinical_record.view, health_data.view, sensitive_data.view |
| Manager | contacts.manage, companies.manage, inquiries.manage, inquiries.bulk, bookings.manage, scheduling.view, conversations.manage, tasks.manage, deals.manage, reports.view, reports.portfolio, revenue.view, retention.manage, retention_hold.view, referral_report.view, referral_report.close, export.run |
| Clinic admin | same as Manager, plus members.manage, integrations.view, custom_fields.manage, sensitive_data.view |
| Marketing | contacts.view, companies.view, inquiries.view, deals.view, conversations.view, reports.view, referral_report.view, forms.submit, integrations.manage, workflows.view, workflows.manage, workflows.publish |

**Amendment, owner decision 2026-12-21 (M10-13a, AskUserQuestion "Add matching view"):** in this system `X.manage`
does not include `X.view`, so the matrix above let Front desk, Call centre, Manager and Clinic admin change Contacts,
Inquiries, Bookings, Conversations, Tasks (and, for Manager and Clinic admin, Companies and Deals) that they could not
list or open; Doctor lacked `tasks.view` and Marketing `integrations.view`. Every template now holds `X.view` wherever it
holds `X.manage` and `X.view` exists in the catalogue (`src/platform/policy/role-templates.ts`; guard test in
`test/role-templates.test.ts`). Found by the M10-13a walkthrough (Front desk could book but not list bookings). Templates
are create-only, so a tenant provisioned before this keeps its rows; no production tenant exists yet.

Steps (plan, after a CHANGES round fixing a privilege-escalation risk and a tenant-listing bug — see
`.orchestration/m10-10-role-templates/03-plan.md`): `src/platform/policy/role-templates.ts`
(`ROLE_TEMPLATES`, `ensureRoleTemplates` — create-only, never tops up or renames an existing same-named role,
so a tenant's own differently-meaning role is never silently widened; `backfillRoleTemplates` for the loop
logic); wired into `src/app/provision.ts` right after `ensureTenantAdminRole`; `tools/ops/backfill-role-templates.ts`
(dry-run by default, `--yes`/`--operator`/`--ticket`, tenant ids from `runnableTenantIds`). No migration, no
API route, no UI change needed: `GET /v1/roles`, `roles.tsx` and `team.tsx`'s `RolesForm` already handle any
role generically, and M10-07's field-visibility route already lets an admin edit the three tier permissions on
any role, templates included.
Two implementation defaults were plan-approver's round-1 recommendation, not re-asked of the owner (low-risk
technical choices, not business facts): skip and report a pre-existing same-named role rather than renaming the
template; the backfill reaches active and suspended tenants (`runnableTenantIds`), not one still being
provisioned or offboarded.
Reviewers: isolation-auditor, independent-reviewer.

- [x] The six roles are created at provisioning for a brand-new tenant, each with exactly its matrix permissions.
  Evidence: `src/platform/policy/role-templates.ts:27-116` matches the plan's matrix key for key;
  `test/role-templates.test.ts` (provisioning-integration and matrix-exactness cases); independent-reviewer
  confirmed line-for-line.
- [x] No role, in any tenant, ever holds `scheduling.overbook` or a Tenant-admin-only permission. Evidence:
  explicit negative test with a mutation control (isolation-auditor re-ran it with `scheduling.overbook` added
  to Front desk and confirmed 6 tests then fail).
- [x] A pre-existing same-named role is left completely untouched (reported skipped, no permission added or
  removed); a permission removed via M10-07's field-visibility route is not put back by a later run. Evidence:
  `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING` with an unconditional `continue` on no row
  (`role-templates.ts:151-160`); both reviewers independently mutated this to "top up" and confirmed the tests
  catch it.
- [x] The backfill reaches every active and suspended tenant one at a time, survives one tenant's call throwing
  without stopping the rest, and is safe to run twice (true no-op the second time). Evidence:
  `test/role-templates.test.ts` and `test/ops-backfill-role-templates.test.ts` (ghost-tenant-id case, two full
  runs); tenant ids confirmed to come only from `runnableTenantIds`.
- [x] No cross-tenant leakage: running for one tenant never creates, reads or touches a row for another.
  Evidence: concurrent two-tenant test, 5 rounds (`test/role-templates.test.ts:362-406`); isolation-auditor
  confirmed one `withTenant` call per tenant, never a transaction spanning tenants.
- [x] The audit row (`access.role_templates_ensured`) holds only role codes and counts, `actorType` `system`
  from provisioning vs `operator` (with operator/ticket) from the backfill — no permission text. Evidence:
  `role-templates.ts:131-133,170-183`; both reviewers confirmed no catalogue key appears in audit data (one
  mutated a scratch copy to add permission keys and confirmed tests then fail).

Reviewed: isolation-auditor (SAFE TO MERGE, 2 low follow-ups: the operator/ticket format guard has no direct
unit test — only exercised via the CLI's missing-flag case; the role-name match is case-sensitive, so
"doctor" and "Doctor" could both exist — neither blocks merge). independent-reviewer (PASS, all 6 criteria
proven on the real database, matrix matches the plan exactly, no scope creep; 2 low gaps: the CLI's exit-code-3
path is checked by reading the code, not a direct test; the CLI test asserts "non-zero exit" rather than the
exact code). `npm run ci`: launched locally; GitHub Actions is the CI authority per standing instruction — see
the PR for its result.

## M10-08 Exit: verify, close
Status: done 2026-12-21 (Claude Code), CLOSE WITH NAMED GAPS; released to `prod` with the owner's go-ahead (see
`docs/status/M10-CLOSE.md` section 9). Re-opened earlier the same day by the whole-milestone review (verdict NOT
READY); closed after M10-11 to M10-17 · Depends on: M10-02 to M10-07, M10-09, M10-10, M10-11 to M10-16 (M10-13 = 13a-mail, 13a, 13b) ·
Migration: no · Decisions: none
Steps: confirm the exit script in `claude/14` section 8 that this milestone owns (steps 10 and 20: role templates
and access review, support-access sign-off) can be run end to end by a tenant's own admin on a test tenant;
`docs/status/M10-CLOSE.md`; independent milestone review; `/stage-close M10`.
- [x] A new test tenant's admin completes steps 10 and 20 of the section-8 checklist without platform-team
  help. **Met for the invite and role-template walk; partly met overall** (third review, 2026-12-21,
  `.orchestration/M10-close-3/review.md`): templates, per-Location and treating-doctor assignments and invites are
  proven on the real API (`src/app/compose.ts:350-373`, `:442`) and in green browser specs. Not covered, named gaps
  M10-18 to M10-22: tightening the sign-in policy has no screen (M10-19), and "templates adjusted" goes no further
  than the three field-visibility tiers. History: **not met at the re-open of 2026-12-21**: The tick of 2026-12-19 claimed more than the code does. The
  whole-milestone review (`.orchestration/M10-close/07-review.md`, run on the real API composition, not mocks) found:
  the invite route is never wired in production (`src/app/compose.ts` gives `buildServer` no `invites`, so
  `src/platform/http/server.ts:249` never registers `POST /v1/memberships/invites`; the Team screen says "Inviting
  new staff is not available here yet"), so a new tenant's admin cannot add one staff member and no role template
  can reach anyone (M10-13). Role templates (M10-10) and the operator-access screen (M10-09) are real and tested, but
  that alone does not make the walkthrough possible. Known since UI1-13 (`docs/build/TASKS-UI1.md:211`) and never
  carried into this criterion.
- [x] `node tools/orchestrate/run.ts milestone M10` has no FAIL on its task-completion check (after this status
  change; before it, the only FAIL was M10-08, 13, 15 and 17 not being marked done).
- [x] Whole-milestone independent review passes with no high finding open, and the browser gate has a clean,
  unbroken run on the release commit. Evidence: third review READY WITH NAMED GAPS, no high (all four earlier highs
  closed on the real composition); dispatched run 50795093362 on `0c88dd6a`: all 4 browser shards green; dispatched
  run 50800566326 on `c6d7ab3b` (the release commit): every job green, secret scan over the whole history included.
Owner decision 2026-12-21 (AskUserQuestion, recommended option): fix the four high findings first (M10-11 to
M10-14, doctor-scope bug first), then review again and close; the release to `prod` is asked only after that.
Second decision the same day: split the GitHub browser gate into shards (M10-15; a `.github/` change the owner
approved). The review's medium and low findings are on the owner list in `docs/status/M10-CLOSE.md` section 8.

## M10-11 Team editor keeps a treating-doctor scope (review HIGH-2)
Status: done (Claude Code), branch `m10-11-team-treating-scope`; plan approved by the owner 2026-12-21 after 2
plan-approver rounds (`.orchestration/M10-11/03-plan.md`) · Depends on: none · Migration: no · Decisions: PADR-007,
040
Found 2026-12-21 by the milestone review: `apps/web/src/screens/settings/team.tsx` (`rowsOf`) turned a
`treating_doctor` assignment into "Whole workspace" and the server accepted the save, so saving any role change for a
treating-scoped Doctor (clinical, health and sensitive data via the M10-10 template) widened their access to every
patient without a warning. Patient-privacy bug; first of the four fixes. UI only: the API and its guard already
handled all three scopes.
Owner decisions 2026-12-21: "Patients they treat" is offered for new rows too; the role-change audit gap goes to
M10-16. The label is built from the tenant's own record word (`{contacts} they treat`: "Patients they treat" for the
dental tenant, "Contacts they treat" on default words), as DESIGN_SYSTEM §6 requires.
- [x] Reading a member's assignments keeps every scope as it is (tenant, Location, treating doctor); a save that
  does not touch a row sends that row back unchanged. Evidence: `apps/web/src/screens/settings/team-rules.ts`
  (`placeOf`, `rowsOf`, `toAssignments`, one helper for the editor and the list); `team-rules.test.ts` 5 tests, all
  red on the old code; isolation-auditor mutated the rules 7 ways, every mutation caught.
- [x] The editor shows a treating-doctor assignment as such and never offers to widen it silently. Evidence:
  `settings-team.spec.ts` 'a treating-doctor role is shown as such and kept when another role is added' (red on the
  old code: "Test doctor · Whole workspace"); an unreadable scope locks the sheet with a message and only Close
  (fail closed; ui-reviewer re-check SHIP).
- [x] After a 412, Reload reads the roles again from the fresh member, so another admin's narrower scope is never
  undone by the old rows under the new ETag (isolation-auditor MEDIUM, pre-existing). Evidence: the spec test 'after a
  412 Reload, the roles are read again...' (red on the old code, then green).
- [x] One test that the API refuses a caller who may not give that scope (existing guard, re-checked):
  `test/members-api.test.ts` 840-915 re-run, 31/31 (36/36 with the unit file); `members-lockout.test.ts` 10/10.
Test budget: `settings-team.spec.ts` grew from 14 to 16 tests; both new tests are regression tests for a
patient-privacy rule (the "always test" list in AGENTS.md).
Not done here, on the owner list: a new row still starts as "Whole workspace", the widest scope (ui-reviewer and
isolation-auditor LOW; recommendation: no default, so the admin must choose).
Gates: lint (no errors), `npm run typecheck`, apps/web `tsc -b`, web build, bundle budget (553.55 / 560 kB),
check:repo, boundaries; unit 5/5; Team browser file 16/16, run twice.
Reviewers: ui-reviewer (SHIP AFTER FIXES, then SHIP on re-check: record word from the tenant's labels, locked sheet
with Close, description hidden when blocked); isolation-auditor (FIX FIRST on the 412 race, fixed in this task;
re-check SAFE TO MERGE: unreadable-after-reload locks the sheet, no loop, LOW one-paint window needs no change).

## M10-12 Tenant admin role kept current on upgrade (review HIGH-4)
Status: done (Claude Code), branch `m10-12-admin-role-topup`; plan approved by the owner 2026-12-21 after 2
plan-approver rounds (`.orchestration/M10-12/03-plan.md`) · Depends on: none · Migration: no · Decisions: PADR-007, 040
Nothing re-ran `ensureTenantAdminRole` for tenants that already exist, so after the M9+M10 upgrade an M8-era tenant
admin lacked `operator_access.manage`, `security.manage`, `sign_in_policy.manage` and `service_clients.manage` and got
403 on the new screens. Owner decision 2026-12-21 (AskUserQuestion, recommended): the worker tops up at start and every
hour (an ops command could be forgotten, which is how this bug happened); the audit row is the only notice.
- [x] Every runnable tenant's Tenant admin role gains the catalogue permissions it lacks (never removes any), one
  tenant per transaction, audited, safe to run twice; wired so an upgrade cannot skip it. Evidence:
  `topUpTenantAdminRoles` (`src/platform/policy/admin-role.ts`: only the `is_system` role, never creates or assigns a
  role, `on conflict do nothing`, one `access.admin_role_ensured` row listing the keys added, only when something was
  added); `keepAdminRolesCurrent` (`src/app/worker.ts`) called first by `armSweeps`, after the schema check, at start
  and hourly. Tests `test/admin-role-topup.test.ts`: M8-shaped role topped up to the full catalogue keeping a legacy
  key, second run adds nothing (:127); a real overlap with another writer of the same key, 3 rounds (:169); a real
  spawned worker tops up by itself (:304). The hourly repeat is the `setInterval` only, not tested.
- [x] Tests: an M8-shaped admin role is topped up and then reaches the new routes; another tenant is untouched.
  Evidence: :221 (four routes 403 before, 200 after, no other role given); :232 (a failing tenant first is rolled back
  whole and the tenants after it are still done; a tenant without a system admin role is skipped and nothing is
  created; a person-made role with that name is untouched; tenant B not listed stays 403, then 200 on its own run).
Gates: the new file 5/5; admin-role and role-template tests 32/32; nearby worker tests 140/140; typecheck, lint (no
errors), boundaries, check:repo.
Reviewers: independent-reviewer (PASS on both criteria; MEDIUM: status files had to match, done here; LOWs: no written
release runbook, so the upgrade notes in `docs/status/M10-CLOSE.md` now say the worker must start with the API; a
seconds-long 403 window before the first pass fails closed). isolation-auditor SAFE TO MERGE (8 mutations, 7
caught; the survivor, a tenant id in the audit data, is harmless). Two of its lows fixed here: the lookup uses
`is_system` alone, so a renamed admin role is still topped up; a runnable tenant with no admin role is logged
(`access.admin_role_missing`). Low left: the top-up reuses the action code `access.admin_role_ensured`.
Full backend suite on a quiet machine: 5,492 of 5,492.

## M10-13 Staff invites wired in production (review HIGH-1; M10-08's exit criterion) — split into 13a-mail, 13a, 13b
Status: done 2026-12-21 (Claude Code): all three parts (13a-mail, 13a, 13b) done and merged; split earlier that day
(owner-approved plan `.orchestration/M10-13/03-plan.md`, 2 plan-approver rounds) · Decisions: PADR-039, 071, 094, 095
The invite service exists and is tested (M1-16, `src/platform/identity/invite.ts`) but production never wired it
(`src/app/compose.ts`), the Team screen had no invite form, `provisionTenantWithAdmin` had no caller outside tests and
the seed, and the plan review found that production sends no e-mail at all (`unconfiguredMailer`, `src/app/main.ts`),
so nobody can sign in to production. Owner decisions 2026-12-21 (AskUserQuestion): mail goes over SMTP ("send the
mails by using smtp", PADR-094, amends PADR-039's SES); a new role row has no default place, the admin must choose;
split approved; `ops:create-tenant` keeps the default e-mail-code sign-in policy (PADR-095, amends 05f §7.2).

## M10-13a-mail SMTP mail sender
Status: done (Claude Code), branch `m10-13a-mail` · Depends on: none · Migration: no · Decisions: PADR-094
- [x] The one mail helper gets an SMTP sender (TLS always: implicit or required STARTTLS, certificate checked; no
  credential or address in logs or errors); `main.ts` uses it; production refuses to start without the SMTP settings.
  Evidence: `src/platform/mail/smtp.ts` (`createSmtpMailer`: `secure` or `requireTLS`, certificate checked, TLS 1.2
  minimum, port 25 refused, pool of 2 with timeouts, library logging off, plain-text bodies, a failed send carries a
  code only); `src/app/mailer.ts` (`configuredMailer`, the one place the sender is chosen, used by `main.ts` and the
  reset tool); `src/platform/config` (`CRM_SMTP_HOST`, `PORT` default 587, `USER`, `PASSWORD`, `FROM`, `TLS`;
  all-or-none; production refuses to start without them, naming the setting, never the value). Dependency: nodemailer
  10.6.8 (MIT-0, no runtime dependencies, its own types).
- [x] Tests: `test/mail-smtp.test.ts` — a login-code mail delivered over required STARTTLS (AUTH only on the encrypted
  connection); a server without TLS refused (the reviewer confirmed it delivers if `requireTLS` is dropped); an
  untrusted certificate refused; implicit TLS delivered; a recipient that is not one plain address refused before
  connecting (comma, angle-bracket, group and `;` forms, all three mails); a server error holding the address leaks
  nothing. `api-production.test.ts`: a partial set of SMTP settings refused in every environment; production without
  them refused.
Fix round 1 (isolation-auditor MEDIUM): nodemailer reads `to` as an address list, so `a,c@evil.example` went to
`c@evil.example`. One plain-address rule (`src/platform/mail/address.ts`) now guards the sender, `CRM_SMTP_FROM` and the
sign-in `normalizeEmail` (tests in `test/identity-signin.test.ts`). The reset tool exits 2 on bad SMTP settings.
Docs: `docs/runbooks/mail-sender.md` (settings, ports, SPF/DKIM/DMARC, provider click tracking off, rotation, outage);
the SMTP settings are on the go-live list in `docs/status/M10-CLOSE.md`. PADR-094 and PADR-095 added to
`docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` (§28, §29); next number PADR-096.
Not done: a real provider is not exercised (owner's go-live step: the SMTP account and the DNS records).
Gates: full backend suite 5,536/5,536; typecheck, lint, boundaries, check:repo.
Reviewers: independent-reviewer PASS on every criterion (MEDIUM docs gap closed by the runbook and the go-live list);
isolation-auditor FIX FIRST (address list), fixed in round 1 (see the PR for the re-audit).

## M10-13a Invites wired on the real composition; create-tenant tool; walkthrough
Status: done (Claude Code), branch `m10-13a-invites-and-tenant-tool` · Depends on: M10-13a-mail · Migration: no · Decisions: PADR-039, 071, 095
- [x] `POST /v1/memberships/invites` exists on the real composition, with the e-mail sent through the one mailer;
  production refuses to start if the invite configuration is missing (no silent 404).
  Evidence: `src/app/compose.ts` builds the invite service when identity keys and a real mailer exist (link origin from
  `passkeySite(config.webauthn, config.production)`, the one origin resolver exported from `src/platform/http/server.ts`;
  a failed mail logs only `invite.mail_failed`), and in production refuses without identity keys, without a mailer or
  with `unconfiguredMailer`; `assertApiProductionConfig` requires `CRM_IDENTITY_HMAC_KEY` and
  `CRM_IDENTITY_ENCRYPTION_KEY` (names only). Tests: `test/config-invite-production.test.ts` (5); the walkthrough sends
  and redeems real invite links through `composeApi`. Not proven: the route mounted under `production: true` (the
  walkthrough runs in test mode).
- [x] A new test tenant is created with the supported tool (`npm run ops:create-tenant`, role templates included; one
  dry run and one real run on crm_dev, ids only), and its admin completes steps 10 and 20 end to end on the real API
  (a scripted walkthrough test, not mocks).
  Evidence, the tool: `tools/ops/create-tenant.ts` + `provisionTenantForEmailAdmin` (`src/app/provision.ts`, built on
  `addStaffMember`; no sign-in policy row, PADR-095): admin e-mail on stdin only, dry run by default, `--yes` to write,
  ids only, exit 2 refused / 3 incomplete (prints the `--resume` command) / 4 failed before any tenant. `--resume` only
  for a tenant this tool made whose run stopped before its admin held "Tenant admin" and that has no other active staff;
  never reactivates a removed Membership; the check and the join run in one transaction. Tests:
  `test/ops-create-tenant.test.ts` (10, the tool run as a program: refusals change nothing, dry run writes nothing, real
  run, repair, the exit-3 recovery, finished / foreign / in-use (B removed A) / removed-member tenants refused).
  Runbook `docs/runbooks/create-tenant.md`.
  crm_dev, 2026-12-21 (synthetic tenant "Synthetic Dental Test", AE, 2 Locations): dry run exit 0, "Nothing changed";
  real run exit 0 printing tenant `01a297c6-07d2-7d8d-b220-6e973b7e1d2b`, 2 Location ids, the admin Membership
  `01a297c6-0837-7660-a8c6-5c558b1a359e` and the `tenant.provisioned` audit row; `--resume` on that tenant exit 2
  `already_finished`. No address printed.
  Evidence, the walkthrough: `test/m10-onboarding-walkthrough.test.ts` (15, `composeApi`, real HTTP, real PostgreSQL,
  only the mailer is an outbox). Steps 10 and 20 as far as the platform holds them: role templates present and one
  adjusted (field visibility); assignments per Location and treating-doctor; Location scope (200 at the assigned
  Location, 404 elsewhere); step 20 in full (TOTP enrolled on the same session, approval refused before it, approve,
  revoke, audit), with the allowed-access-location setting left at its default (off). Not by this walkthrough: "MFA for
  all staff" (PADR-095: the tenant chooses; the gate binds admin-tier members, PADR-091), passkeys preferred, the
  front-desk lock (a UI feature). "revenue.view / retention / referral_report.close holders named" and "overbook granted
  to no one" are proven by the template matrix tests (`test/role-templates.test.ts`), not by an access review. The
  tool run and the walkthrough are linked only through the shared `provisionTenantForEmailAdmin`, never in one run.
  Isolation in the walkthrough: tenant B made the same way; list, PATCH (404 = unknown), a swapped-tenant link (401),
  B's approvals, the same address in both tenants, logs free of addresses and secrets.
Owner decision found here (2026-12-21): role templates gain `X.view` wherever they hold `X.manage` (see the M10-10
amendment above); the walkthrough had shown Front desk could book but not list bookings.
Reviewers: independent-reviewer — round 1 C1 PASS, C2 PARTLY (MEDIUM `--resume` could give Tenant admin of any tenant;
MEDIUM wording of step 10); after two fix rounds C1 PASS, C2 PASS with the wording above. isolation-auditor — round 1
FIX FIRST (same `--resume` finding), round 2 FIX FIRST (a live tenant whose last Tenant admin was removed by a
full-rights member could still be resumed: now `tenant_in_use`), round 3 SAFE TO MERGE. Open lows (not blocking): a
tool-made tenant whose staff are ALL removed can be given a new admin with `--resume` (an audited operator path); the
in-transaction re-check and reactivation refusal have no test of their own; two `--resume` runs at the same moment with
different addresses on one half-made tenant could both succeed (fix: an advisory lock on the tenant id); a refused
resume can leave an `identity_tenant` row with no Membership (no sign-in possible).

## M10-13b Invite form on the Team screen; /invite page
Status: done (Claude Code), branch `m10-13b-team-invite-ui` · Depends on: M10-13a · Migration: no · Decisions: PADR-071
- [x] The Team screen invites a person with a role and scope (no default place); the invitee signs in through the
  `/invite` page and holds exactly that role.
  Evidence: "Invite someone" sheet (`apps/web/src/screens/settings/team-invite.tsx`) with the role rows shared with the
  role editor (`team-role-rows.tsx`); owner decision 2026-12-21: a new row has NO place and both forms refuse to save
  until every row has one, error on that row, nothing sent (`team-rules.ts` `newRow` / `toAssignments`). The invite is
  sent, the new member read for its version, then the roles saved; a member who already holds roles is never
  re-patched, and after a failed roles save the editor starts from the member's REAL roles (`followUpRows`). `/invite`
  (`apps/web/src/pages/invite.tsx`): the token is read from the fragment and cleared from the address bar and the
  router before anything is awaited, never stored, logged or put in the title; success clears all client state and
  tells the other tabs before the session is set; any 401 shows one "This link is not valid" state.
  Tests run: unit tests (vitest) for the place rule, `followUpRows`, `rolesProblem` and the client's invite rules
  (no session-ended on the invite 401, no Idempotency-Key on the invite routes): `apps/web` 573/573. Browser specs
  written, NOT run, per the owner's rule of 2026-12-21 (Playwright only at milestone close):
  `apps/web/tests/settings-team.spec.ts` (+3, :62 changed) and `apps/web/tests/invite.spec.ts` (2). They run at the M10
  close; their wording assumptions are listed in `.orchestration/M10-13/05-tests-13b.md`. The server half of "holds
  exactly that role" is proven by the M10-13a walkthrough.
  Not built (follow-up): the designed "an admin is setting up your access" state for a signed-in member with no roles:
  the browser has no permission source (the session answer carries no roles), so such a member sees the ordinary "not
  permitted" state (fails safe). Needs a field on the session answer.
  Bundle: all JavaScript 557.51 / 560 kB (2.49 kB left), entry 139.93 / 170 kB: the next UI task will need a budget
  decision or a trim.
Reviewers: isolation-auditor FIX FIRST (MEDIUM: after a failed roles save the editor could start from the typed rows
and wipe a member's real roles; lows on the token and client guards), fixed in round 1, then SAFE TO MERGE.
ui-reviewer APPROVE with changes (MEDIUM: any roles-load failure was shown as "no permission"; lows: loading state,
reuse of FormErrorSummary, row names, "7 days" copy), fixed in round 1, then APPROVE. axe: no serious
or critical issue. Screenshots light, dark and right-to-left kept local. Open low: focus stays on Save after a local
"pick" or "twice" problem in either form (older than this task).

## M10-14 Second-factor recovery that works in production (review HIGH-3)
Status: done (Claude Code), branch `m10-14-second-factor-recovery`; plan approved by the owner 2026-12-21 after 2
plan-approver rounds (`.orchestration/M10-14/03-plan.md`) · Depends on: none · Migration: no · Decisions: PADR-023, 091
`tools/ops/reset-second-factor.ts` needed an operator identity whose issuer is in `CRM_OPERATOR_ISSUERS`; nothing
created one, an unset `CRM_OPERATOR_ISSUERS` in production silently meant nobody, and the PADR-091 runbook was missing.
Owner decisions 2026-12-21 (AskUserQuestion, recommended): production refuses to start without `CRM_OPERATOR_ISSUERS`
(a required setting, not a change to PADR-023/091, so no amendment; plan-approver agreed); no platform audit table.
- [x] A supported way to create an operator identity for the configured issuer, and a production start-up refusal
  when `CRM_OPERATOR_ISSUERS` is unset. Evidence: `createOperatorIdentity` (`src/platform/identity/index.ts`,
  `withPlatform`, issuer must be listed, handle a short code or a uuid, idempotent, no Membership, no tenant data) and
  `npm run ops:create-operator-identity` (`tools/ops/create-operator-identity.ts`); `assertApiProductionConfig` calls
  `operatorIssuers` and refuses an empty or malformed value, naming the setting, never the value; `resetSecondFactor`
  refuses first, with that reason, when the list is empty. The creation is recorded by the identity row plus the
  tool output pasted into the ticket (no platform audit table, owner decision); every reset it enables writes a
  `second_factor.reset_by_operator` row in each tenant. Tests: `test/ops-second-factor-lost.test.ts` (unlisted, dev
  and e-mail issuers refused; empty list refused at function level; handle privacy), `api-production.test.ts`.
- [x] `docs/runbooks/second-factor-lost.md`: who asks, what is checked (call back on the contact on file, a second
  operator confirms), the exact commands, what the audit shows. Fix round 1 (independent-reviewer HIGH): an operator
  could not obtain the person's identity id, so the reset now also takes `--tenant <uuid>` with the person's e-mail
  typed on stdin (never on the command line or in output), found the same way sign-in finds it and accepted only with
  an active Membership in that tenant (`staffIdentityByEmail`).
- [x] Test: with the policy at `['totp']` and the factor lost, the documented commands restore access, and a staff
  identity cannot run them. Evidence: `test/ops-second-factor-lost.test.ts` end to end (gated 403, reset, old sessions
  401, enrol again, 200, one audit row with operator, ticket and reason) and 'the runbook path' (the literal
  `--tenant` command; an e-mail from another tenant or unknown is refused with exit 2, nothing revoked, the address
  never printed). Staff identity refused: `test/ops-reset-second-factor.test.ts:298`.
Depends at release on M10-13a: the runbook takes the clinic's tenant id from the operations register, which
`npm run ops:create-tenant` (M10-13a) fills; until that tool exists an operator has no supported way to read a tenant
id (independent-reviewer round 2, MEDIUM). Both land before the M10 release.
Not done here: the notice e-mail to the person is not sent in production until the SMTP sender lands (M10-13a-mail).
A removed Membership is refused too (test added after the isolation re-audit; mutation of the active check goes red).
Gates: the task files 31/31; second-factor and operator tests 183/183; typecheck, lint, boundaries, check:repo.
Reviewers: isolation-auditor SAFE TO MERGE (4 mutations, all caught; lows fixed: handle wording, fixed message for
unreadable arguments; re-audit after round 1 SAFE TO MERGE); independent-reviewer round 1 NOT READY (runbook HIGH),
round 2: HIGH fixed, criteria 1 and 3 PASS, criterion 2 waits on M10-13a's create-tenant tool as noted above.

## M10-15 Browser gate on GitHub in shards, run only at the milestone close
Status: done 2026-12-21 (Claude Code), merged via PR #212 · Depends on: none · Migration: no · Decisions: none (owner approved the `.github/` change 2026-12-21)
The browser gate (`.github/workflows/ci.yml:121-143`) has had no result on `main` since 2026-11-13: GitHub stops the
runner partway through the Playwright step ("the runner has received a shutdown signal"), and pull requests skip it.
Cause found in the plan (`.orchestration/M10-15/03-plan.md`): contexts opened with `browser.newContext()` stay open for
the worker's lifetime and starve the runner. Fix: close them in one auto fixture, and split the gate into 4 shards.
**Owner change 2026-12-21** ("why are we running playwright scripts all the time, we need to run only at the end of
milestone"): the browser gate no longer runs on push to `main` or nightly; it runs only when started by hand
(`workflow_dispatch`), once at each milestone close. Task PRs and merges run no browser tests.
- [x] One green dispatched run of every shard at the M10 close (`gh workflow run ci.yml --ref main`).
  Evidence: run 50795093362 on `0c88dd6a` and run 50800566326 on `c6d7ab3b`, all 4 shards green in both. Two
  earlier dispatched runs on `m10-close-browser-fixes` each failed one test in a screen M10 never touched; both were
  specs asserting before their data loaded (`whatsapp-more.spec.ts:98`, `reports-ads.spec.ts:368`) and were fixed at
  the cause in PR #213, not retried. **Owner rule 2026-12-21** (replaces "every task PR runs no browser tests, and
  every failure blocks"): a task runs the browser specs for what it changed; the whole suite runs once per milestone
  close, and a failure there in untouched code becomes a fix-up task that blocks neither the merge nor the close
  (AGENTS.md, "Browser tests run by what changed"). A sweep of all 63 specs for the same pattern found no other case.
- [x] No test removed or weakened; the shard count and the reason are in the workflow comment.
  Evidence: no `*.spec.ts` changed; `playwright test --list --grep-invert screenshots` lists 2,235 tests in 62 files before
  and after; the shards list 576 + 544 + 593 + 522 = 2,235; retries stay 0. Comment at the `browser` job in
  `.github/workflows/ci.yml`.
Built: `apps/web/tests/fixtures.ts` auto fixture `_closeLeakedContexts` (closes, after each test, only the contexts that
test opened); `.github/workflows/ci.yml`: no nightly schedule; `web` = build + bundle budget on every event; new `browser`
job (workflow_dispatch only, 4 shards, `--workers=2`, 30-min cap, fail-fast off, memory printed, blob reports) and
`browser-report` (merged HTML, not a gate); `release gates` needs `browser`; a run on main is no longer cancelled by the next
merge. `tools/ci-local.ts`: `npm run ci` skips Playwright unless `--browser` (AGENTS.md and WORKFLOW.md say so).
Known at the close: on a dispatched run gitleaks scans the whole history and stops at 19 synthetic fixtures, so the
`release gates` job is red there for that reason only (M10-17); criterion 1 asks for green shards, which that does not touch.
Not proven until the close: the leak fix itself and the 30-minute cap per shard (shard 3 has 593 tests in 8 files); 11 tests
failed in the last finished run (2026-12-14) and any that still fail are real races to fix, never retry or skip.
Reviewers: independent-reviewer — criterion 2 PROVEN, workflow PASS, fixture PASS; HIGH (local `npm run ci` still ran every
browser test) fixed here; MEDIUM (gitleaks red on dispatch not recorded) recorded here and as M10-17. Open lows:
`session.spec.ts` closes its own context only on the happy path; `release gates` accepts `skipped` for `browser` on every
event (dispatch cannot skip it in practice); a queued run on main can still be replaced by a newer one.

## M10-17 Secret scan: mark the 19 synthetic fixtures as known (gitleaks, full-history runs)
Status: done 2026-12-21 (Claude Code), merged via PRs #213 and #214 (owner, 2026-12-21: work smartly, so #213
carried it instead of merging a red secret scan first) · Depends on: M10-15 · Migration: no ·
Decisions: none · Owner approval given 2026-12-21 (security-gate change)
On a full-history scan (dispatched run) gitleaks finds 19 hits (`generic-api-key`, `jwt`), all synthetic fixtures in
`test/*.test.ts`, `apps/web/tests/settings-unite.spec.ts`, `apps/web/COMPONENTS.md` and `log.test.ts` (run 50596081160).
Add their fingerprints to `.gitleaksignore` (each one checked to be synthetic), so the milestone run's `release gates` can be
green. Owner decision 2026-12-21: a follow-up task, approved separately.
- [x] A dispatched run's secret scan passes, with each ignored fingerprint listed and checked as synthetic.
  Passed on dispatched run 50800566326 (`c6d7ab3b`, whole history). The first version's reason for the
  COMPONENTS.md entry quoted the flagged prose, so the scan flagged `.gitleaksignore` itself (PR #213's own run, and
  run 50795093362); PR #214 reworded it, listed that one extra fingerprint and added a header line never to quote
  flagged text. Note (review 3, L3): a local `gitleaks git .` run before committing does not see the file being
  committed, so it is not evidence; the GitHub run is.
  Evidence so far: `.gitleaksignore` lists all 19 fingerprints, each under a comment giving its reason (synthetic
  Gallabox/Unite keys, synthetic recipient keys, a deliberately wrong key, the log-redaction sample token, one false
  positive in `COMPONENTS.md` prose). Local `gitleaks git .` (8.30.1): 2,229 commits, no leaks. Box ticks on the
  first green dispatched run.

## M10-16 Role-change audit records each scope (follow-up from M10-11)
Status: done (Claude Code), branch `m10-16-audit-scope`; plan approved by the owner 2026-12-21
(`.orchestration/M10-16/03-plan.md`, plan-approver CHANGES then folded in) · Depends on: M10-11 · Migration: no ·
Decisions: PADR-007, 040 (audit content only)
Owner decision 2026-12-21 (AskUserQuestion, recommended option): add as a follow-up. The `membership.roles_changed`
audit recorded only role ids and Location ids, so a widening from "patients they treat" to the whole workspace did not
show in the audit; `dedupe()` fell back to tenant-wide for a Location row without an id. Second owner answer the same
day: a refused role change does not record the scopes it tried ("not now").
- [x] The audit row records the scope type of every assignment before and after (role id, scope type, Location id;
  no names, no personal data). Evidence: `src/platform/http/routes/members.ts` (`fromRow` / `fromWanted` /
  `auditScopes`, "before" read under the row lock); the old `role_ids` / `location_ids` stay. Test
  `test/members-api.test.ts:955` (exact key set, equal lengths, no role name or e-mail, tenant B cannot read A's row).
- [x] `dedupe()` refuses a Location row without an id, or an unknown scope, with the existing 400 (`bad_request`,
  field `role_assignments`) instead of widening it. Test `test/members-api.test.ts:1037`. The request schema already
  refuses these shapes over HTTP; this is the backstop.
- [x] Two server tests: an admin who holds a permission only per Location cannot give it as "patients they treat"
  (`test/members-api.test.ts:924`), and moving the last admin to "patients they treat" is refused as `last_admin`
  (`test/members-lockout.test.ts:415`). Both pass on today's code; the builder and the isolation-auditor mutated
  `roles.ts:38` and `roles.ts:351` and each test went red.
Gates: the two files 45/45; typecheck, lint (no errors), boundaries, check:repo. Full backend suite: 5460 passed, 19
failed under machine load in 5 unrelated files (rate limits, A1, A8, hosted answers, saved views); those 5 files re-run
alone 156/156 green.
Reviewers: isolation-auditor SAFE TO MERGE (6 mutations of members.ts, all but one caught; the survivor cannot reach
the audit row). Lows on the owner list: the new 400 is a backstop only; the audit helper's short-code check would let a
one-word role name through, so allow-listing data keys per action is a later hardening.

## Follow-ups from the third milestone review (before M11)
Owner decision 2026-12-21 (AskUserQuestion, recommended option): release M9 and M10 to `prod` now (nothing is
deployed, no clinic is affected) and fix these five mediums as small tasks BEFORE M11 starts, patient data first.
Source: `.orchestration/M10-close-3/review.md` (M1-M5) and `docs/status/M10-CLOSE.md` section 8 items 8 and 9.

## M10-18 Custom fields created in Settings choose their visibility tier (review 3, M2)
Status: todo · Depends on: none · Migration: no (expected) · Decisions: PADR-040, 093
`custom-fields.tsx:111` starts at `cls='normal'` and always sends it, so a field like "Allergies" made in Settings
is shown to Marketing and goes into exports; the tenant's default classification (M10-06, PADR-093) is never used.
- [ ] A new free-text field takes the tenant's default tier unless the admin picks another; the form shows the choice.
- [ ] A test proves a role without the health tier does not receive the field's value (API, not only the screen).

## M10-19 Sign-in policy screen (review 3, M1; M10-08 criterion 1)
Status: todo · Depends on: none · Migration: no · Decisions: PADR-095
PADR-095 says the admin tightens the sign-in policy "in the product"; no screen does it, and the web app breaks when
the policy is tightened.
- [ ] A tenant admin changes the sign-in policy on a Settings screen; staff then sign in under the new policy.

## M10-20 Clinic admin template can give roles to the people it invites (review 3, M3)
Status: todo · Depends on: none · Migration: no · Decisions: PADR-007 (template matrix change, owner-approved here)
- [ ] The Clinic admin template carries `roles.manage`; its invitees get roles. Existing tenants are topped up (M10-12 path).

## M10-21 Doctor template has audited emergency access (review 3, M4)
Status: todo · Depends on: none · Migration: no · Decisions: PADR-033, 007
- [ ] The Doctor template carries `break_glass.use`, and a route can grant or remove it per role; every use stays audited.

## M10-22 Grant permissions to a service client (review 3, M5)
Status: todo · Depends on: none · Migration: no (expected) · Decisions: PADR-044, 092
- [ ] A tenant admin grants and removes permissions on a service client; a client without a grant gets 403.

Low, named (no task yet): sending invites has no rate limit (`src/platform/http/routes/invites.ts`), so one account
can send unlimited mail through the clinic's SMTP account. Fold into M10-20 or M11's usage limits.
