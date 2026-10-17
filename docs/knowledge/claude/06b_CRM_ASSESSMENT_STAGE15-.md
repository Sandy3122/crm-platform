# CRM Architecture Learning Assessment — Part 2 (Stage 15 onward)

> Structure note (2026-10-15, Stage 16, explicit change, not silent). `06_CRM_ASSESSMENT.md` (baseline to Stage 14) is left unchanged; this file holds the current status, the Stage 15 and Stage 16 scores and records, and the Stage 15–16 additions to the Final Readiness Gate. This file is the later record: its Current Status replaces the one in 06. Rewriting 06 only to append would mean re-typing about 100 KB by hand.

## Current Status (2026-10-16, Stage 17 in progress)

Overall understanding: moderate to solid — average ≈ 2.9 / 4 across 29 assessed areas. Change in Stage 16: Load Balancing 2 → 3 (check 5, counted). Stage 17 so far: Testing checked in own words (3/4, counted; see Stage 17 Scores); no area score moved.

Architecture readiness: complete for development — 68 Accepted (PADR-001 to PADR-068) plus PADR-069 recorded in Stage 17 within the scope PADR-068 delegated (claude/05f, on the owner-decision list for confirmation); the blueprint (09) is written from Accepted decisions only; the launch build plan is claude/14.

Development readiness: NOT READY. Critical gap 6 is narrowing but open: list (a) proofs are incomplete (A1 partial, A3 pass, A5 fails on its first run 2026-10-17, the rest not started; table below). Full feature development starts when every local proof in claude/14 section 2(a) passes; production go-live also needs the AWS proofs (section 2(b)).

Working method and rules: unchanged (06, 10). Scores move only on counted own-words answers. Standing owner rule from 2026-10-14: legal matters belong to the owner's team and are not assessed or gated here.

## Critical gaps (block development readiness)

1. Unite integration design — closed (Stage 07).
2. Tenant isolation implementation — closed at critical level (Stage 02); the CI isolation suite must exist and pass (proof list (a)). Stage 17: the suite exists; database part passes; API part pending.
3. Security for health data — architecture defined (Stage 05). The legal part of this gap is transferred to the owner's team under the standing rule (2026-10-14) and is no longer a readiness gate. The security mechanisms stay in the gate through the proofs.
4. API contract design — closed (Stage 06); contract shape checked in own words (Stage 16 check 1).
5. Configuration boundaries — closed (Stage 01).
6. Carried from Stage 15 as "proofs not run": list (a) proofs on test data. Local proofs (claude/14 section 2(a)): tenant isolation suite, work queue, workflow clock, change-feed late commit, reporting in primary-read mode, search, double-booking exclusion constraint, Unite simulator, inbound pipeline, telemetry privacy test. AWS proofs (section 2(b)): RDS role checks, script word characters under the RDS locale, AWS Backup and Vault Lock, cross-Region restorable-time lag, AI region guard, drills, load test, deploy test. STATUS: OPEN — narrowing (A1 partial, A3 pass, 2026-10-16) — blocks development readiness.
7. PADR-058/059 review amendments — closed (accepted 2026-10-14).

Needs Review (not blocking): liveness versus readiness in own words (load balancing); Observability in own words (mentor defaults only so far); blast radius beyond the first consumer (recurring, improving); blind spots of prevention rules (missed in check 2, correct in the re-check); hedged wording ("may") where the design gives a definite answer. Testing: checked in Stage 17 (3/4) — remaining point: which role a test runs as decides what it can see.

## Stage 17 Scores (2026-10-16 onward)

| Check | Topic | Answer | Score | Counted |
|---|---|---|---|---|
| 1 | Testing (new table with ENABLE and the standard policy but no FORCE; API and pool tests pass) | B correct — "the build should fail if any tenant table is missing FORCE; API tests can pass, but without FORCE the table owner could bypass RLS during migrations or scripts" | 3/4 | yes |

Missed in check 1: why the behavioural tests cannot see the gap (they run as crm_app, which is always under RLS with or without FORCE — so option C, a leak on the pooled connection, is wrong); FORCE does not stop superusers or BYPASSRLS roles, which is why the role checks exist. Pattern: the mechanism was named correctly; the limit of the test that cannot see it was not.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Testing | held | first own-words check counted 3/4 | Check 1 above |

## Stage 16 Scores (2026-10-14 to 2026-10-15)

Questions (fast mode, multiple choice with a one-line reason, all in own words, all counted):

| Check | Topic | Answer | Score |
|---|---|---|---|
| 1 | API contract shape (flat partner fields; status by PATCH) | B correct | 3/4 |
| 2 | Loop protection (partner writes a timestamp on every webhook) | C — wrong (correct D) | 1.5/4 |
| 3 | Blast radius (first Unite sync with origin `sync` instead of `import`) | B correct | 3/4 |
| 4 | Custom fields (renaming "Hot" to "Booked") | B correct | 3/4 |
| 5 | Load balancing (health check depends on Unite) | B correct | 3/4 |
| 2 re-check | Loop protection (auto-reply to another company's bot) | C correct | 3/4 |

| Area | Score | Change | Evidence |
|---|---|---|---|
| API Architecture | 3 | held; contract-shape Needs Review CLOSED | Check 1: one contract for all partners; vendor codes apart; attendance as an action. Missed: references by ID instead of copied names (staleness, several attendees, field visibility); additive-only v1 makes "add now, deprecate later" permanent; actions return 422 on externally owned Locations |
| Workflow Automation | 3 | held; loop-protection Needs Review CLOSED after the re-check | Check 2: stated the no-op rule correctly but applied it where its condition fails (a timestamp is a new value every time); origin `integration` does trigger. Re-check: loop through an outside system named; circuit breaker and a once-per-conversation condition chosen. Missed: every inbound message reopens the 24-hour window |
| Events / Queues / Reliability | 3 | held | Check 3: wrong origin → business events → confirmations and reminders for old bookings. Missed: feed and webhooks, work-table load, WhatsApp cost and number quality, duplicates with Unite's own sends, no circuit-breaker baseline for a new tenant, the notification switches as a second layer |
| Custom Fields / Dynamic Configuration | 3 | held | Check 4: option IDs, retire-and-add. Missed: reuse first — "Booked" duplicates a fact the platform computes and should not be an option at all |
| Load Balancing | 3 | 2 → 3, Needs Review on liveness | Check 5: readiness checks only the copy's own database and build; vendor outages handled in the feature. Missed: liveness restarts only stuck processes (failing it on a vendor causes a restart storm); every tenant is hit; vendor outages are detected by per-connection health and absence-of-success alerts; no global edge |

Gaps found through the checks and fixed in the design (accepted 2026-10-15, 05e §12.1): fixed per-workflow cap in a tenant's first 7 days; per-conversation cap on automated messages; hot-record alert.

Patterns: recorded-rule recall is now reliable (the no-op rule, the readiness rule, the retire-and-add rule were all recalled). The remaining weakness is applying a rule without checking its condition (check 2) and stopping the blast radius at the first consumer (check 3). Remedy (unchanged): for every prevention rule ask "what can it not see?"; for every failure ask "what else reads the same write?"; say "will" when the design decides.

## Stage 15 Scores (2026-10-13 to 2026-10-14; merged from the retired checkpoint claude/13)

| Check | Topic | Result | Counted |
|---|---|---|---|
| Q1 | Other clinic's link; tenant-defined permission; removal at 10:00 | 3/4 — "not found" right; no invented permissions right; missed: session decides the tenant, no-grant-beyond-own rule, "next request" not "immediately", background jobs and e-mailed links | yes |
| Q2 | Fully hijacked assistant; Global mode | 3/4 — silent success, prevent not monitor, allow-list, policy, fail closed; used the staff rule for (a); missed the bound assistant actor | yes |
| Q2b | Sister claims to be the patient | 3/4 — no auto-cancel, backend decides; wrong: "ask for verification" (chat claims never rebind the actor); missed deadline-aware hand-off | yes |
| Q3 | Zone vs region, single-tenant restore, erasure lag | drafted by another tool (learner confirmed); that tool stated a wrong fact ("no fixed day"; recorded: 35 days) | no |
| Erasure check | When erased data is gone | explained by the mentor at the learner's request | no |
| Q3 MCQ | Skipped reminders; region data loss | 2.5/4 — reminders right; region loss answered 35 days (retention vs RPO confusion, corrected) | yes |
| Q3b MCQ | Restore to 40 days ago | 3/4 — correct; misconception corrected | yes |
| Q4 MCQ | Readiness vs Unite; booking during a Unite outage; cost per clinic | 3/4 — all correct; recognition only | yes |

Area changes in Stage 15: Load Balancing first assessed at 2/4. All other areas held (Tenant Isolation 3, Authorization/RBAC 3, Authentication 3, AI Architecture 3, Security 3, Disaster Recovery 3, Infrastructure 2, Cost/Operations 2, Integration 3). Critical understanding closed at critical level in Stage 15: tenant isolation and authorization (Q1); AI boundaries (Q2, Q2b); recovery (Q3 MCQ, Q3b).

## Final Readiness Gate — Stage 15 and Stage 16 additions

Stage 15 addition: the independent review findings 1–5 on PADR-058/059 are fixed (done: accepted 2026-10-14, 05e §2.7); the message cutover plan exists (done: PADR-062 and claude/14 section 5).

Stage 16 addition:
- Full feature development starts only when every local proof in claude/14 section 2(a) passes in CI, with results recorded here (date, pass/fail, notes).
- Production go-live needs, in addition: the AWS proofs in claude/14 section 2(b); the first zone, single-tenant and region drills with measured RPO and RTO written into PADR-058 A; the load and deploy tests; alerts, runbooks and the on-call rota.
- The Stage 14 gate item "the lawyer's reply signed and filed, and DHA approval for the hosting country" and every other legal item in the gate are owner-owned under the standing rule (2026-10-14) and removed from this gate.
- Own-words checks before the related build items in Stage 17: Testing (one — done, 3/4), Observability (one), liveness (one).

## Proof results (Stage 17)

Results: PASS (every criterion has a passing test), PARTIAL (some criteria proven, the rest listed), FAIL, NOT RUN. Repository record with commands: `docs/status/PROOFS.md`.

| Proof | List | Date | Result | Notes |
|---|---|---|---|---|
| Tenant isolation suite (A1) | a | 2026-10-16 | PARTIAL | Database part passes (38 tests): roles by catalog and at runtime; ENABLE + FORCE + standard policy on every tenant table, with 14 schema mutations and 3 role mutations each caught; plain SET banned (10 rule mutations caught); two tenants alternating on one pooled connection through an error and rollback; no context returns nothing; cross-tenant write rejected; nested and finished transactions refused. Pending: API 404 byte-identical (HTTP layer); coverage grows with each feature. |
| Identity and revocation (A2) | a | — | not run | needs sessions, the HTTP pipeline and Keycloak in CI |
| Work queue (A3) | a | 2026-10-16 | PASS (platform level) | 12 tests, stable over 5 runs: crash after the external call reconciles (one appointment, one confirmation); fencing rolls back a lost claim's effects; ordering keys across 4 pools; fairness (P0 ≈ 20–40 ms, same class ≈ 0.7 s behind 10,000 items and 40 busy tenants; target < 30 s); bulkhead with timeout; drop_after; retries and dead letters; pause by maintenance and suspension; registry checks. Found and fixed: pools claim only kinds registered in their deployment. Product-level re-runs at M3 (Unite operations) and M11 (webhook endpoint health). |
| Workflow on a controllable clock (A4) | a | — | not run | |
| Change feed late commit (A5) | a | 2026-10-17 | **fail** (first run) | 4 of 7 tests pass (origins, no personal data, sequencer while paused, outbox once); 3 fail: late commit (stops at the 10 s idle-in-transaction limit), concurrent numbering, cursor expiry. Fix is task S17-01; criteria unchanged |
| Reporting (primary-read mode) (A6) | a | — | not run | |
| Search (tiers, held/erased, names, phones, scripts) (A7) | a | — | not run | |
| Double-booking exclusion constraint (A8) | a | — | not run | |
| Unite simulator scenarios (A9) | a | — | not run | |
| Inbound pipeline (A10) | a | — | not run | |
| Telemetry privacy test (A11) | a | — | not run | after the Observability check |
| RDS role checks and locale | b | — | not run | needs AWS accounts |
| AWS Backup, Vault Lock, cross-Region lag | b | — | not run | needs AWS accounts |
| AI region guard | b | — | not run | needs AWS accounts; offline tests pass in the repository (policy logic, self-test) |
| Drills, load test, deploy test | b | — | not run | needs AWS accounts |
