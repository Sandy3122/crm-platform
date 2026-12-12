# M9 Workflow triggers, IP Restrictions, Product Catalogue — close note (2026-12-12)

M9-01 to M9-12 are done and merged into `main` (PRs #167 (pre-session), #180-#185, #171, #174, #177, #178, #179).
M9-13 (this note and the milestone review) is **in progress, closing today.**

**Readiness: CLOSE WITH NAMED GAPS.** A4 stays PARTIAL — every criterion (1)-(8) passes, gap (g) is closed by
PADR-089, and the M9-bound parts of gaps (a) and (i) now have passing tests on product code
(`test/proofs/a4-workflow.test.ts`, 71 of 71, five consecutive runs, re-confirmed on the final code). What stays
open is named below, none of it blocking: IP Restrictions and Product Catalogue were built clean with no open
criterion. Milestone review found 2 MEDIUM findings; both are fixed and re-verified before this note was written.

## 1. What was built

M9-01 date-field and attendee-status anchors (found already built, PR #167); M9-02 the "time relative to a date
field" trigger and the field-changed filter (migration 000054); M9-03 the fast-path exit on `booking.created`;
M9-04 attendee-level `rebooked` for one seat of a group session (migration 000055); M9-05 a staff reason on a
Unite-cancelled seat; M9-06 the A4 proof re-run proving M9-01 to M9-05 end to end on product code; M9-07 the IP
allow-list table (migration 000050); M9-08 IP allow-list enforcement; M9-09 the IP Restrictions settings screen
(plus the self-lockout trap found and fixed, and an ops recovery tool); M9-10 the Product entity (migration
000052); M9-11 Product CRUD and the Deal's optional `product_id` link (migration 000053); M9-12 the Product
Catalogue settings screen. Evidence per task: `docs/build/TASKS-M9.md`.

## 2. Gates

Per-task: every PR's GitHub Actions ran all 8 checks (GitGuardian, lint/types/boundaries/audit on Node 24 and 26,
migrations/isolation/proofs/privacy, OpenAPI lint and breaking-change check, secret scan and static analysis, web
build/bundle/a11y/rtl, release gates) and all passed before merge — this session never ran `npm run ci` locally,
per standing instruction; GitHub Actions is the CI authority.

**Local confirmation for this close** (`CRM_TEMPLATE_DB=crm_test_template_m913_final`, isolated template,
PostgreSQL 18 on port 54318, 2026-12-12):
- `npm run lint`: exit 0, 51 warnings (the known baseline, none new), 0 errors.
- `npm run typecheck`: clean.
- `npm run boundaries`: no dependency violations (594 modules, 4228 dependencies).
- `npm run check:repo`: OK.
- Full backend suite: 301 files, 5046 tests, 0 failures (confirmed by the independent reviewer at 5042/5044 with
  2 load-timeout flakes on unrelated files, both confirmed non-regressions by isolated rerun; and again by this
  session's own run after the milestone-review fixes landed).
- `test/proofs/a4-workflow.test.ts` alone: 71 of 71, five consecutive runs, on the final code (after the
  milestone review's fix).
- `node tools/orchestrate/run.ts milestone M9`: PASS on "tasks done" (12 of 13 before this note; 13 of 13 once
  M9-13 is marked done), PASS on "done tasks named in origin/main", PASS on "prod can fast-forward".

## 3. Reviews

Every task had its own migration-reviewer/isolation-auditor/ui-reviewer/independent-reviewer pass, documented
under each task's "Built as"/"Reviews" note in `docs/build/TASKS-M9.md`. For this close, an independent-reviewer
ran a fresh, whole-milestone pass (2026-12-12) across all twelve tasks together — not re-reviewing any one task,
but checking that the pieces interact safely and that no gap was silently dropped. Full findings and verdict:
section 7.

## 4. Gaps, critical first

1. No critical gap. The code is sound: isolation holds across every new table and route, and the parts that
   touch two tasks at once (M9-02's filter and M9-03's fast path in the same `startRuns` function; M9-04's and
   M9-05's two optional fields on the one PATCH route) were independently checked and compose safely.
2. ~~The rolling-deploy safety branch for M9-02's filter (an older API copy's field-changed event with no
   `changedFields`) had no test proving a filtered workflow stays off.~~ **Closed 2026-12-12**: one test
   (`7d477d88`) proves it, and fails under the exact mutation the reviewer used.
3. **New, found while closing that gap (MEDIUM, not yet fixed):** `automation.filter_no_data` — and the engine's
   other log lines (`run_blocked`, `event_late`) — are never actually written in the running system.
   `buildRuntime` (`src/platform/runtime/index.ts:142`) calls `createWorkflowEngine` with no `log`, so
   `deps.log?.warn(...)` is always a no-op in both the API and the worker. **The skip itself is safe** (a filtered
   workflow correctly does not start either way — this is confirmed by the new test, which had to build its own
   engine with a capturing logger to see the warning at all, since the real wiring swallows it). What does not
   hold is M9-02's own "never silent" design promise: during a rolling deploy today, the described scenario
   produces no operational signal that it happened. Fix: thread a logger through `buildRuntime(clock, log?)` into
   both call sites (`src/app/compose.ts:234`, `src/app/worker.ts:93`, which already builds one at line 90) — a
   contained change, not touched in this milestone since it crosses both composition roots. Not blocking M9's
   close (no patient-safety or isolation effect), but should be a near-term follow-up, not forgotten.
4. M9-02's `triggerFilter` cannot be set over HTTP yet (route schema and `WorkflowDefinition` in `api/openapi.yaml`
   accept only `steps`) — named in `PROOFS.md`, needs its own task if a builder UI wants it.
5. M9-02's deploy-ordering constraint: for this release, deploy worker copies before or with API copies, never
   after (an older worker ignores `triggerFilter` and would start a filtered workflow on any field change while
   still live). **Not yet on any go-live checklist** — owner item 1 below.
6. M9-03's known edge: a booking cancelled then reopened (a Unite sync transition) loses its reminder, because
   the fast path now exits for good at start. Pre-existing gap (the reopen path emits no event today), made
   permanent rather than introduced. Named in `PROOFS.md`.
7. M9-04's two accepted LOWs: a rolling-deploy stale link on a re-added seat (harmless — nothing reads the link
   except the route, the engine reads only the code); the NOT VALID/VALIDATE constraint pair was added in one
   migration, fine for this table's current near-zero size, should split across two migrations once it is large.
8. M9-05's two accepted LOWs: writing a reason does not re-check Contact visibility (matches the existing per-seat
   cancel route's same gap, not a new exposure); the both-fields body (`rebooked_attendee_id` and
   `cancel_reason_code` together) has no direct committed test, though the milestone reviewer proved by hand that
   it is refused (400, nothing stored) on both an ordinary and a Unite-bound Location.
9. **New, named by the milestone review:** M9-04's link overwrites a staff-set `patient`/`clinic` reason with
   `rebooked` when the seat is later linked to a replacement (`src/platform/booking/commands.ts:465-468`) — this
   matches the existing whole-booking link's own behaviour, so it is consistent, not a regression, but was not
   written down anywhere until now.
10. M9-06's funnel gap: rebooking counts still come from `booking.rebooked` only, not the new attendee-level link
    — named in `PROOFS.md` and in the task file's owner judgment call 3.
11. **M9-08's four owner-decision gaps, carried here from `TASKS-M9.md:289-298` (not previously on any owner or
    go-live list):** sign-in, OTP and invite redemption are not gated by the allow-list (confusing UX if the
    caller is later refused on every call, not a security hole); `POST /v1/auth/switch` checks the CURRENT
    tenant's list, not the target tenant's; logout is itself refused from outside the list, so the session is not
    cleared; IPv4-mapped IPv6 CIDR blocks never match an IPv4 peer (fails closed, not a security risk, but could
    surprise an admin). See owner item 2 below.
12. **New, named by the milestone review:** turning the IP allow-list on also refuses partner/service-client
    bearer tokens by design (`src/platform/http/auth.ts:239`, tested) — neither the settings screen's warning nor
    the runbook says this, so a tenant could lock out its own API integrations without knowing why. See owner
    item 3 below.
13. M9-09's three accepted LOWs: the screen uses the bare `Table` primitive instead of `DataTable`; address text
    in RTL sentences is not bidi-isolated; one unused export. Test count is 11 for this one screen (one over the
    10-test guideline), both paths through the confirmation dialog genuinely different, not padding.
14. M9-12's one cosmetic note: a short SKU can visually break at its hyphen while a 412 conflict message is
    showing.
15. **M9-08's fail-closed behaviour on a database error** (`src/platform/http/auth.ts:230-248`) holds by reading
    the code (no try/catch around the allow-list read inside `withTenant`, so any error ends the request 500 and
    rolls back) but has no test that injects a database error to prove it. LOW, accepted.
16. Two full-suite timeouts (`a10-webhook-limits`, `a1-tenant-isolation`) under machine load during review,
    confirmed non-regressions by isolated rerun (both passed alone). Not M9 code; load-related, as has happened
    repeatedly this session with concurrent worktrees sharing one Postgres server.

## 5. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | M9-02's deploy-ordering constraint (workers before or with the API this release) is not on any go-live checklist today | Accept as a release-checklist line item for this deploy; record it wherever the go-live runbook for this release actually lives |
| 2 | M9-08's four owner-decision gaps (sign-in/OTP/invite not gated; `/auth/switch` checks the wrong tenant's list; logout refused from outside the list; IPv4-mapped CIDR never matches) | Accept as known, documented limitations of the first IP Restrictions release; none is a security hole, each is named above for the next task that touches this area |
| 3 | The IP allow-list also refuses service-client/partner bearer tokens, undocumented on the screen or the runbook | Add one line to the IP Restrictions screen's warning and the lockout runbook, as a small follow-up — not required for this milestone's close |
| 4 | `automation.filter_no_data` (and the engine's other log lines) never actually reach a log in production, because `buildRuntime` is wired with no logger | Accept as a near-term follow-up task (thread a logger through `buildRuntime` → both composition roots); the underlying safety behaviour (the skip itself) is correct, only the operational visibility is missing |
| 5 | Owner decisions 1-7 from `TASKS-M9.md`'s own list (branching, anchor scope, attendee-level rebooking design, Unite-reason design, IP Restrictions scope, Product Catalogue scope, migration numbering) | All taken as recommended during the build, no changes requested |

## 6. Next session

M9 is closed from the build side; all of its work is in `main`. Once this note and `/stage-close M9` are both
recorded, `node tools/orchestrate/run.ts milestone M9` should read 13 of 13 done with no FAIL, and `main` can
fast-forward to `prod` with an annotated `release/M9` tag — **except** memory from the M1-M8 closes records that
the owner held `prod` release until GitHub Actions was confirmed reliably running; GitHub Actions has in fact been
running green on every PR this entire M9 session, so that premise may no longer hold, but this needs the owner's
own confirmation before any `prod` push, not an inference by this session. The next milestone follows
`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`.

## 7. Independent milestone review

Done 2026-12-12 (a fresh reviewer with no prior exposure to this milestone's work, six separate checks run:
the full suite on an isolated template; A4 five times on HEAD; the ten M9 test files twice each; lint/typecheck/
boundaries/check:repo; the orchestration script; three spot-checks of cited reviewer verdicts against the actual
code — M9-02+M9-03's shared `startRuns` function, M9-04+M9-05's shared PATCH route, and M9-08's fail-closed
behaviour, all confirmed to hold).

**Verdict: NOT READY at the time of review — 2 MEDIUM findings, both small.** M1: the rolling-deploy safety branch
for M9-02's filter had no test (proven by a mutation that the whole suite missed). M2: `docs/status/PROOFS.md`'s
A4 row claimed the independent review of M9-06's re-run "has not been done yet" and all five-run evidence
predated a later fix commit. **Both closed the same day**: M1 by one test (`7d477d88`, which also surfaced the new
gap 3 above, itself not blocking); M2 by correcting `PROOFS.md` and adding a fresh 5-run result on the final code
(`37eacadc`). The reviewer's full findings list, including every LOW and every cross-task safety check, is
reproduced in section 4 above; nothing there is new work beyond what is already named.

Current session: M9-13 — milestone close and review
Next session: start the next milestone per `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`
