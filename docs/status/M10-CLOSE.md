# M10 Access control: operator access, second factor, service clients, data classification, field visibility — close note (2026-12-13, re-reviewed 2026-12-21)

**Current state (2026-12-21, evening): CLOSED WITH NAMED GAPS, released to `prod` with M9 (owner's go-ahead).**
Section 9 is the final close and supersedes everything above it. Section 8 is the review that re-opened M10 that
morning; sections 1-7 are the 2026-12-13 note, kept as history (their "M10-04b/04c not built" is out of date).

M10-01 to M10-03 and M10-05 to M10-07 are done and merged into `main` (PRs #189-#195, in order: #189 M10-01,
#190 M10-02, #191 M10-03, #192 M10-04, #193 M10-05, #194 M10-06, #195 M10-07). M10-04 (TOTP second factor for
operator approval) is done and merged. M10-04b (second factor at sign-in) and M10-04c (passkeys) are **not
built** — still `todo`. M10-08 (this note and the milestone review) is in progress, closing today.

**Readiness: CLOSE WITH NAMED GAPS, not released to prod.** Unlike M9's close, where every M9 task was done and
the gaps were all outside that milestone's own scope, M10 has two of its own listed tasks genuinely unbuilt
(M10-04b, M10-04c) and its own exit criterion (a tenant admin completing section 8 steps 10 and 20 unaided) does
not hold today. `node tools/orchestrate/run.ts milestone M10` correctly reports FAIL — "tasks done: 7 of 10;
open: M10-04b, M10-04c, M10-08" — and that is accurate, not a bug to route around. The owner was asked directly
whether to build M10-04b/M10-04c now or close with named gaps, and chose to close with named gaps
(2026-12-13, AskUserQuestion, recommended option). `main` is NOT fast-forwarded to `prod` and no `release/M10`
tag is created: the milestone's own tasks are not all done, so AGENTS.md's milestone-release condition ("every
task is done and merged") is not met.

## 1. What was built

M10-01 the own-words check on RBAC and operator access (gate recorded, scored). M10-02 operator access
requests: a tenant-scoped `iam.operator_access_request` table (migration 000056), request/approve/deny/revoke,
auto-expiry (2h default, 8h max, server-enforced), audited; the request step is an ops-tool call, not a public
route, since there is no operator sign-in path yet. M10-03 the allowed-operator-access-locations tenant setting
(migration, schema 57). M10-04 TOTP second factor (PADR-091), required to approve an operator access request —
enrollment, verification, recovery, migration 000058, `iam.identity_credential`. M10-05 service-client admin:
create, rotate, disable and grant service-client credentials (PADR-092, migration 000059). M10-06 per-tenant
default classification for new free-text custom fields (PADR-093, migration 000060), `platform.field_settings`,
new tenants default to `'health'`. M10-07 a tenant admin screen and route (`POST
/v1/roles/{id}/field-visibility`) to grant or remove exactly the 3 field-visibility tier permissions per role,
with the Tenant admin system role locked for every caller. Evidence per task: `docs/build/TASKS-M10.md`.

**Not built, still `todo`:** M10-04b (second factor enforced at Tenant-admin/operator sign-in, not only at
approval) and M10-04c (passkeys as the preferred second factor). Both were deliberately scoped as "before
go-live" follow-ups when M10-04's build order was amended (PADR-091), but they remain genuine gaps against
section 8 step 10's requirement ("MFA for all staff, passkeys preferred") — not yet enforced anywhere but the
operator-approval gate M10-04 built.

## 2. Gates

Per-task: every PR's GitHub Actions ran all 8 checks (GitGuardian, lint/types/boundaries/audit on Node 24 and
26, migrations/isolation/proofs/privacy, OpenAPI lint and breaking-change check, secret scan and static
analysis, web build/bundle/a11y/rtl, release gates) and all passed before merge — this session never ran
`npm run ci` locally, per standing instruction; GitHub Actions is the CI authority.

**Local confirmation for this close (2026-12-13):**
- Full backend suite, confirmed repeatedly through the session's build/review cycles: most recently 321 files /
  5362 tests, 5361 passing, one load-timeout flake (`test/unite-clinic-day.test.ts`, template-DB contention
  under concurrent reviewer runs), re-confirmed non-regression by isolated rerun — the same pattern of flake
  seen and correctly identified throughout M10-05, M10-06 and M10-07.
- `test/role-field-visibility-api.test.ts` (M10-07): 6/6. `apps/web/tests/settings-field-visibility.spec.ts`
  (M10-07): 9/9, axe clean in light/dark × ltr/rtl.
- `node tools/orchestrate/run.ts milestone M10`: **FAIL** — "tasks done: 7 of 10; open: M10-04b, M10-04c,
  M10-08" (M10-08 shows open because this note and its own status update had not yet landed when the check was
  run; M10-04b/M10-04c are genuinely unbuilt). "done tasks named in origin/main": PASS, all. "prod can
  fast-forward": PASS (main is 243 commits ahead of prod — not acted on, see Readiness above).

## 3. Reviews

Every task had its own migration-reviewer/isolation-auditor/ui-reviewer/independent-reviewer pass, documented
under each task's own section in `docs/build/TASKS-M10.md`. M10-07 in particular went through two full fix
rounds after review (one HIGH keyboard-focus bug and two MEDIUM UI findings; one MEDIUM audit-on-no-op finding
and two LOW backend findings), both confirmed fixed on re-review before merge. No fresh whole-milestone
independent review has run yet for M10 as a set — see section 7.

## 4. Gaps, critical first

**Superseded 2026-12-19:** every gap this section names is now closed — M10-04b and M10-04c (sign-in second
factor and passkeys) and M10-09 (operator-access UI) are built and merged; M10-10 (role templates) closed gap 2's
step 10. See `docs/build/TASKS-M10.md`'s M10-08 entry for the current state. One claim below was itself wrong and
is kept only for the record: "achievable today through the existing roles screen" (step 10) was checked by
`context-scout` during M10-10's planning and found false — `roles.tsx` was read-only and `createRole` had no
HTTP route, so no tenant admin could create a role at all, guided or not.

1. **No critical gap in what was built.** Every merged M10 task (M10-01 to M10-07) has tenant isolation proven
   by test, migrations reviewed and committed cleanly, and no open high/medium finding.
2. **M10-08's own first criterion does not hold today, and cannot be honestly ticked:** "a new test tenant's
   admin completes steps 10 and 20 of the section-8 checklist without platform-team help."
   - **Step 10 (role templates and access review):** there is no "role template" feature anywhere in the
     product. A tenant admin has the existing role/permission screens (`roles.tsx`, `team.tsx`,
     M10-07's new `field-visibility.tsx`) and must hand-create the six named roles (front desk, call centre,
     doctor, manager, clinic admin, marketing) one at a time — nothing pre-fills them. Naming the holders of
     `revenue.view`, `retention.manage`, `retention_hold.view` and `referral_report.close`, and leaving
     `scheduling.overbook` ungranted, are all achievable today through the existing roles screen, just not as
     a guided "template" flow. "MFA for all staff, passkeys preferred" is not enforceable anywhere yet — that's
     exactly M10-04b/M10-04c's gap.
   - **Step 20 (support access, sign-off):** approve/deny/revoke of an operator access request is a tenant
     route with full backend tests, but **there is no web screen for it** — `apps/web` has nothing under an
     operator-access path. A tenant admin cannot see or act on a pending request without an engineer using the
     API directly. The request itself is also not tenant-initiated — it's an ops-tool call
     (`tools/ops/request-operator-access.ts`), by design (M10-02's scoping), so a true end-to-end walkthrough
     needs an engineer to create the request before the tenant admin can approve it. TOTP enrollment (required
     to approve) also has no screen.
   - This was found by `context-scout` while planning M10-08 and confirmed by direct code search: no "role
     template" string anywhere outside this task file and `TASKS-UI1.md` (which already names the same gap);
     no operator-access screen under `apps/web/src/screens`.
3. **M10-04b, second factor at sign-in — not built.** `sign_in.required_methods` (PADR-071) is decided but not
   wired to sign-in; needs an enrollment screen and the tested recovery path from M10-04.
4. **M10-04c, passkeys — not built.** Needs a maintained WebAuthn library (none added yet), relying-party
   ID/origin configuration, and browser-side enrolment/challenge UI.
5. M10-02's already-named follow-up (not new, carried from its own task note): the fuller PADR-023
   operator-activity view for tenants (every read an approved operator makes, not only request decisions) is
   not built and not yet scheduled to a milestone.
6. M10-06's already-named follow-up (not new, carried from its own task note): the custom-fields UI always
   sends an explicit classification, so it never benefits from a tenant's `'health'` default — a small later
   UI fix, separate from M10-07's scope.
7. M10-07's named cosmetic/low items, not blocking (carried from its own task note): the locked-row wording
   doesn't account for the system role genuinely missing a permission until its next repair cycle; the lock
   icon's vertical alignment; `onMutate` missing `cancelQueries` before an optimistic update (low-severity
   race); checkbox size under the design system's 24px guidance (shared across all settings screens, not
   introduced here); the pre-existing "1 people" plural bug.
8. No dedicated "test tenant, no platform-team help" runbook exists anywhere in the docs for either step 10 or
   step 20 — provisioning a new tenant is itself an operator action (PADR-021), so "a new test tenant" already
   implies platform involvement at the provisioning step; the checklist's intent is presumably "the admin needs
   no further platform help AFTER the tenant exists," which still fails today for the reasons in gap 2.

## 5. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Close M10 now with M10-04b/M10-04c and M10-08's exit criterion open, vs. build both follow-ups before closing | **Taken 2026-12-13 (AskUserQuestion, direct):** close now with named gaps. Not re-litigated here. |
| 2 | M10-04b and M10-04c | Schedule as their own task(s) before go-live — a WebAuthn library choice and relying-party config are real design decisions, not implementation details, and should get their own plan/PADR pass when scheduled, not be rushed into this close |
| 3 | No tenant-admin UI exists for operator-access approval/deny/revoke or for role templates | Schedule as new UI tasks (likely a new milestone or an M10 follow-up batch) before relying on step 10/20 being self-service; until then, any real "support access" approval needs an engineer to walk the tenant admin through the API, which is a real operational gap, not just a missing nicety |
| 4 | `main` is 243 commits ahead of `prod` and could fast-forward today | Not acted on — M10's own tasks are not all done, so this milestone does not meet the release condition in AGENTS.md ("every task is done and merged"); no `release/M10` tag, no `prod` push |

## 6. Next session

M10 is closed from the build side for what was actually built (M10-01 to M10-07), all merged into `main`.
M10-04b, M10-04c and the missing tenant-admin UI for steps 10/20 remain open and are not scheduled to a
milestone yet — they need their own planning pass (plan, decisions, reviewers) before being picked up, not a
direct continuation of this session's pace. `node tools/orchestrate/run.ts milestone M10` will keep reporting
FAIL until they are done or the owner formally re-scopes M10's own task list. The next milestone follows
`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`.

## 7. Independent milestone review

Not yet run for M10 as a whole set (only per-task independent-reviewer passes exist, documented in
`docs/build/TASKS-M10.md`). Given M10 is closing with named gaps rather than all tasks done, a whole-milestone
independent review is deferred until M10-04b/M10-04c are built and M10 is ready for an actual prod-release
decision — running one now, on a milestone that is explicitly not being released, would not add information
the per-task reviews and this note don't already carry.

## 8. Whole-milestone independent review, 2026-12-21 (main `635936af`)

**Verdict: NOT READY.** A fresh `independent-reviewer` tested the claim "M10 is done and may be released". Report:
`.orchestration/M10-close/07-review.md` (git-ignored). The four high findings below were checked against the code by
the orchestrator before this note was written.

What holds: 31 M10 test files (479 tests) green; 6 deliberate faults (sign-in gates, approval gate, passkey
challenge reuse, old service-client key, an extra permission in a template) were each caught by the tests; migrations
000051-000062 applied cleanly on a populated schema-50 database. The code that was built is sound.

What does not hold: M10-08's exit criterion (ticked 2026-12-19) is false on the real API composition.

### Gates
- GitHub run 50506928393 on `635936af`: static, database (isolation suite, proofs, privacy scan), contract and
  security jobs green. The browser job never finished: GitHub stops its runner about five minutes into Playwright
  (same on every run on `main` since 2026-11-13), and pull requests skip it, so no M10 PR ran the browser gate.
- Browser gate locally (`--workers=2`): one clean, unbroken run on `635936af` (2026-12-21, 27.5 min, the Mac kept awake): **2,225 passed, 3 failed** — `forms-activities.spec.ts:612` and `forms-company-links.spec.ts:295` (a focus check) and `nav.spec.ts:233` (a timeout). All three then passed 5 times each run alone (15 of 15), so they are load flakes, not M10 defects (none is an M10 screen). Two earlier runs that night are not evidence: the Mac slept during them (148 of 156 failures were timeouts; all 156 passed on re-run).
- Web build and bundle budget: pass (entry 139.75 / 170 kB; all JavaScript 553.41 / 560 kB, 7 kB of headroom left).

### Findings, highest first (each now a task, or on the owner list below)
1. HIGH — the exit criterion is false: the invite route is never wired in production (`src/app/compose.ts` gives
   `buildServer` no `invites`; `src/platform/http/server.ts:249`), so a new tenant's admin cannot add one staff member
   and no role template can be given to anyone; `provisionTenantWithAdmin` has no caller outside tests. -> M10-13. Server side fixed 2026-12-21 in M10-13a (invites on the real composition, production refuses without them, `npm run ops:create-tenant`, walkthrough); the Team invite form and `/invite` page followed in M10-13b (2026-12-21), which closes this finding once merged.
2. HIGH — the Team screen silently widens a treating-scoped Doctor to the whole workspace on any save
   (`apps/web/src/screens/settings/team.tsx:52-58`). Patient privacy. -> M10-11 (first), fixed 2026-12-21 (PR #204).
3. HIGH — a lost second factor has no production recovery: the reset tool needs an operator identity nothing
   creates, an unset `CRM_OPERATOR_ISSUERS` silently means nobody, and the PADR-091 runbook is missing. -> M10-14,
   fixed 2026-12-21 (`npm run ops:create-operator-identity`, the API refuses to start without a valid
   `CRM_OPERATOR_ISSUERS`, runbook `docs/runbooks/second-factor-lost.md`).
4. HIGH — on upgrade, an existing tenant's admin role never gets the new permissions (403 on operator access,
   service clients, sign-in policy). -> M10-12, fixed 2026-12-21 (worker tops up at start and hourly).
5. MEDIUM — CI: the browser gate has no GitHub result (above). -> M10-15 (owner approved the `.github/` change).
6. MEDIUM — A5's restore/move gaps were recorded as "M10 exit" but belong to the renumbered M11; relabelled in
   `docs/status/PROOFS.md` in this change. Still open, now under the right milestone.
7. MEDIUM (owner list) — a tenant that turns on the sign-in second factor gets a broken web app (no handling of
   `second_factor_required` in `apps/web/src/api/errors.ts`), and the policy has no screen.
8. MEDIUM (owner list) — Clinic admin template has `members.manage` without `roles.manage` (cannot assign roles).
9. MEDIUM (owner list) — Doctor template has no `break_glass.use`, and no route can grant it.
10. MEDIUM (owner list) — the custom-fields screen always sends `normal` (`custom-fields.tsx:111`), so the tenant's
    health-by-default never applies to fields made in the UI.
11. MEDIUM (owner list) — service clients can be created but no route grants them any permission.
12. LOW — stale status lines (fixed in this change in `docs/build/TASKS-M10.md`); no rate limit on the passkey
    options routes; `security.manage` and `members.manage` are not admin-tier (no second factor needed to change the
    IP allow-list); operator activity view still unscheduled.

### Upgrade notes for the eventual release (ships M9 and M10 over `release/M8`)
Run migrations before the new API starts (minimum schema 62). New required production settings, or the API refuses
to start: `CRM_HTTP_TRUST_PROXY_HOPS`, the four `CRM_SERVICE_TOKEN_*` settings, `CRM_SECOND_FACTOR_ENCRYPTION_KEY`
(different from the address key), `CRM_WEBAUTHN_ORIGIN`, `CRM_WEBAUTHN_RP_ID` and `CRM_OPERATOR_ISSUERS` (the
https issuers of platform operators; M10-14, needed to reset a lost second factor) and `CRM_SMTP_HOST`,
`CRM_SMTP_USER`, `CRM_SMTP_PASSWORD`, `CRM_SMTP_FROM` (the SMTP mail sender, PADR-094; optional `CRM_SMTP_PORT`, default
587, and `CRM_SMTP_TLS`; without them no sign-in code or invite is delivered; runbook `docs/runbooks/mail-sender.md`;
`ops:reset-second-factor` refuses the same way), and `CRM_IDENTITY_HMAC_KEY` and `CRM_IDENTITY_ENCRYPTION_KEY` (M10-13a: staff invites; the API refuses to start without them, and `ops:create-tenant` must run with the same keys and database as the API, runbook `docs/runbooks/create-tenant.md`). Losing that encryption key or
changing the relying-party ID later voids every enrolled second factor. The worker must be deployed and started with
the API: at start and every hour it tops up each tenant's Tenant admin role with any catalogue permission it lacks
(M10-12, automatic, audited as `access.admin_role_ensured`); until its first pass, an existing admin gets 403 on the
new security screens (fails closed, seconds when both restart together). Per existing tenant:
`backfill-role-templates --yes`, and a choice on `field_settings` (existing tenants read `normal`).

### Owner decisions taken 2026-12-21 (AskUserQuestion, recommended option each time)
- Fix the four high findings before closing (M10-11 to M10-14, the doctor-scope bug first), then review again; the
  `prod` release is asked only after that. No `release/M10` tag, `prod` stays at `release/M8`.
- Split the GitHub browser gate into shards (M10-15).

### Owner list, still open (recommendation first)
| # | Item | Recommendation |
|---|---|---|
| 1 | Findings 7 and 10 (broken web app under the sign-in policy; health-by-default ignored by the UI) | Add both as M10 tasks now: one is a lock-out, the other exposes patient data, and both are small UI fixes |
| 2 | Findings 8 and 9 (Clinic admin without `roles.manage`; Doctor without `break_glass.use`) | Change the owner-approved matrix: give Clinic admin `roles.manage`, and Doctor `break_glass.use` (audited emergency access is what PADR-033 intends for treating doctors) |
| 3 | Finding 11 (service clients have no grant path) | Schedule with M11's partner/webhook work, where the first real service client appears |
| 4 | A new role row on the Team screen starts as "Whole workspace", the widest scope (M10-11 reviewers, LOW) | Start with no place chosen, so the admin must pick one, as Role already works |
| 5 | `release/M9` was never cut | Release M9 and M10 together once M10 closes; tag both on the same commit |

## 9. Final close, 2026-12-21 (release commit `c6d7ab3b`)

**Readiness: CLOSE WITH NAMED GAPS. Released to `prod` together with M9.**

What closed the section-8 findings: M10-11 (Team editor keeps a treating-doctor scope), M10-12 (Tenant admin role
topped up at worker start and hourly), M10-13a-mail/13a/13b (SMTP mail, invites wired in the real composition,
`ops:create-tenant`, invite form and `/invite` page), M10-14 (second-factor recovery: production refuses to start
without `CRM_OPERATOR_ISSUERS`, tool and runbook), M10-16 (role-change audit records each scope), M10-15 (browser gate
by hand in 4 shards), M10-17 (`.gitleaksignore`). PRs #204-#214.

**Third whole-milestone review** (fresh `independent-reviewer`, `.orchestration/M10-close-3/review.md`, git-ignored):
READY WITH NAMED GAPS, no high. All four earlier highs closed on the real composition (`src/app/compose.ts:350-373`,
`:442`; `src/platform/http/server.ts:254`; `src/platform/config/index.ts:464`; `src/app/worker.ts:337`, `:403`). It
ran 12 M10 backend files (152/152), the three concurrency files twice more (31/31) and `team-rules` (15/15).

**Gates.** Dispatched run 50795093362 on `0c88dd6a`: all 4 browser shards, the isolation/proofs/privacy job, lint,
types, OpenAPI and build green; the one red was gitleaks flagging `.gitleaksignore`'s own comment, fixed by #214.
Dispatched run 50800566326 on `c6d7ab3b`: every job green, the whole-history secret scan included. Two earlier
dispatched runs each failed one spec in a screen M10 never touched (assertions before the data loaded); both fixed at
the cause in #213, and a sweep of all 63 specs found no other case.

**Owner decisions, 2026-12-21 (AskUserQuestion, recommended options):**
1. Browser tests run by what a task changed; the whole suite once per milestone close, where a failure in untouched
   code becomes a fix-up task that blocks neither the merge nor the close (AGENTS.md). Old flaky specs: one sweep.
2. Release M9 and M10 to `prod` now; fix the review's five mediums as small tasks BEFORE M11, patient data first:
   M10-18 custom-field tier (Allergies visible to Marketing and exports), M10-19 sign-in policy screen, M10-20 Clinic
   admin `roles.manage`, M10-21 Doctor `break_glass.use`, M10-22 service-client grants. This settles section 8's
   owner-list items 1-3 (item 3 is no longer deferred to M11) and item 5 (`release/M9`).
3. Next milestone after those: M11 Signup, plans, usage, lifecycle (owner's choice over a pilot go-live).

**Named gaps (not blocking):** the five mediums above; invite sending has no rate limit (low); bundle at ~557.7 of
560 kB; go-live settings (SMTP, identity keys, `CRM_OPERATOR_ISSUERS`) are set by the owner at deployment; branch
`m10-13a-mail-smtp` awaits the owner's decision. Nothing is deployed to AWS; `prod` is the release marker.

**Release.** `prod` fast-forwarded from `main` (no force); annotated tags `release/M9` on `659d77bd` (PR #186, the M9
close) and `release/M10` on the release commit.

## 10. Follow-ups closed, 2026-12-21 (main `4deb4672`, released as `release/M10.1`)

**Readiness: the five named mediums of section 9 are closed.** M10-18 custom-field tier (PR #217), M10-19 sign-in
policy screen and hold (#218), M10-20 Clinic admin gives roles with `roles.assign`, PADR-096 (#219), M10-21 Doctor
emergency access (#220), M10-22 service-client grants (#221). Task file: `docs/build/TASKS-M10-FOLLOWUPS.md`.

**Independent review** (fresh `independent-reviewer`, on `4deb4672`): PASS WITH NAMED GAPS, no high, no medium; every
finding M1-M5 PASS. It ran 156 backend tests and 63 web unit tests green. Its low 1 (contract wording for the client
grants route) and low 2 (status files said "built" for merged work) are fixed in the close PR.

**Gates.** `npm run ci` green on each task branch (5,613 tests on M10-22). Dispatched run 50854115789 on `4deb4672`:
every job green, all 4 browser shards included.

**Owner decisions, 2026-12-21 (AskUserQuestion, recommended options):** emergency access counts for any doctor who holds
it (M10-21); a service client never gets an admin role (M10-22); the follow-ups are released as `release/M10.1`.

**Named gaps (low, not blocking):** a Clinic admin without `health_data.view` on a Health-default workspace who adds a
text field without picking a tier gets a generic refusal (fails safe; a clearer message or the permission is a later
choice); the passkey path of the "Confirm it's you" dialog has no browser test (the code path is shared); "uses stay
audited" for the new any-scope emergency-access holders rests on the existing audit path, with no new test; a client is
limited only when roles are given (pinned by a test; a future role editor needs the same guard); older workspaces without
a custom-field setting row default to Normal (none in production); a Clinic admin with a Location-only role cannot
invite or give roles (as before; PADR-096 future path); reviewer records for M10-18 to M10-22 are in the task file only.
Owner note: `retention.manage`, `integrations.manage`, `export.run`, `locations.manage` and `workflows.publish` stay
grantable to a service client.

**Release.** `prod` fast-forwarded from `main` (no force); annotated tag `release/M10.1`. Nothing is deployed to AWS.
Next: M11 Signup, plans, usage, lifecycle (plan first; the payment provider is the owner's decision).
