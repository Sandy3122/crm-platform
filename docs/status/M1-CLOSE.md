# M1 close — Core records (2026-11-12)

Written by `/stage-close M1`. Source of the facts: `git log`, `docs/build/TASKS-M1.md`, `docs/status/PROOFS.md`,
`docs/status/STAGE17.md`. Nothing here is a claim from a status file alone: the gates and tests named were run on
2026-11-12 on the branch `m1-21-exit-verification`.

## 1. Gates

`npm run ci`: 13 gates green (lint, types, boundaries, repo rules, knowledge index, dependency audit, migrations and
catalog, isolation suite and proofs and tests, web build, web bundle budget, web a11y/contrast/keyboard/network/rtl,
telemetry privacy test, OpenAPI lint). 93 test files, 1406 tests. The oasdiff breaking-change check (GitHub only) ran
locally on the M1-21 contract changes: exit 0.

Known intermittent red, not a code failure: the default 11-worker run fails 1 to 3 tests at random on this machine
(connection slots and load; seen in the first full run of M1-20 and M1-21, never at 4 workers). Two of those failures
turned out to be one wrong test (the erasure and merge race did not allow 409 `merge_not_open`); that is fixed.

## 2. Readiness evaluation

| Proof | Result | Note |
|---|---|---|
| A1 Tenant isolation | PARTIAL – criteria met except milestone-bound gaps | All 36 M1 tables have the catalog check and a cross-tenant test; coverage grows at every milestone exit (M2 next). |
| A2 Identity and revocation | PARTIAL (owner decision) | A running handler still delivers after its Membership is removed (see owner list 1). |
| A3 Work queue | PARTIAL – milestone-bound | Unite operations: M3. Webhook endpoint marked failing: M11. |
| A4 Workflow | PARTIAL | Unchanged in M1; gaps bound to M2, M4, M6. |
| A5 Change feed | PARTIAL – milestone-bound | Real restore and migration writers: M10 (re-checked in M14); visibility filtering, `merged_into`, purge job: M11. |
| A6 Reporting | PARTIAL | Unchanged; M7. |
| A7 Search | PARTIAL – milestone-bound | Real route, language packs: M8. |
| A8, A9, A10 | PARTIAL – milestone-bound | Unchanged in M1. |
| A11 Telemetry privacy | PARTIAL (owner decision) | Keycloak events have no amendment (owner list 2); load-balancer and WAF logs: M14. |

No list (a) proof is plain PASS, so **development readiness stays NOT READY** (PADR-073 point 7: every list (a) proof
PASS before production go-live; list (b) needs the AWS accounts). No critical gap is open: every open gap is tied to
a milestone exit item, or is an owner decision.

Own-words checks in M1: the domain modeling gate (M1-01) was waived by the owner on 2026-11-04 (0 of 4 on the two
scenarios, not counted). Learning areas that moved: tenant isolation of lists and redirects (merged and erased
answers), lock order between a record and its Contact, and why a test can be wrong while the product is right (the
merge and erasure race).

## 3. Gaps, critical first

No critical gap. High: none. Medium: the owner decisions below (A2, A11). The rest are named gaps with a place to
close:

| Gap | Owner | Closes |
|---|---|---|
| A2 running handler delivers | owner | decision, then M6 if a task is wanted |
| A11 Keycloak events in the criterion | owner | decision (amendment) or a task |
| `ROUTER_COLUMNS` allowlist in `tools/checks/db-catalog.ts` (S17-24) marked "needs owner approval" | owner | confirm |
| Top-bar location switcher hard-coded to UAE clinics (`apps/web/src/components/layout/top-bar.tsx`) | agent, owner picks the slot | small UI task before any demo to the clinic |
| Screen polish from the demo (India time zone label, names in Lead and Deal rows, breadcrumb names, "Open lead" wording, favicon 404) | agent | UI polish task |
| Single-record GET of an Inquiry, Task or Deal of an erased Contact is not pinned | owner decides 200 or 410, agent tests | before M2 |
| Weaker other-tenant checks (status and code, not byte-identical) on a few write routes | agent | M2 exit A1 coverage |
| Contact forms use the browser date input and a small country map, not the Location's locale and currency | agent | M9 settings |
| Seed phone numbers are in valid mobile ranges | agent | before dev messaging runs (M4) |
| `max_connections` 100 vs 11 test workers | owner (local setup) | decision |
| A3, A5, A7, A11 milestone-bound gaps | agent | M3, M8, M10, M11, M14 exit items |

## 4. Decisions recorded in this stage

PADR-073 (accepted 2026-11-03: proof gap triage and the M1 start rule), PADR-071 (accepted: own e-mail one-time-code
sign-in; amended by the 7.2 record for admin sign-in), PADR-070 (staff UI, accepted 2026-11-03). Owner decisions in
M1: the domain gate waiver (2026-11-04), the web bundle budgets (2026-11-11 and 2026-11-12), the M1-15 partial
(2026-11-10), the M1-18 split (2026-11-11). No new PADR number was used; the next number is still **PADR-074**.

## 5. Project Knowledge documents to update at the next `/sync-knowledge`

- `claude/14_CRM_LAUNCH_BUILD_PLAN.md`: line 79, line 114 and §2c (PADR-073), M1 marked done with the exit date.
- `claude/05_CRM_DECISIONS_INDEX.md`: rows 069 to 073 (accepted).
- `claude/08b`: Q-054 done, Q-056 decided.
- `claude/06b_CRM_ASSESSMENT_STAGE15-.md`: the proof rows of `docs/status/PROOFS.md` (A1, A2, A3, A5, A7, A11 changed in M1-20).
- `claude/10b_CRM_STAGE_STATUS_STAGE15-.md`: "M1 done 2026-11-12" with this file's readiness table.
- `docs/knowledge/` itself is a snapshot and is not edited here.

## 6. Owner-decision list (one list; recommendation first)

1. **A2: what "a job started before removal delivers nothing" means.** Recommend: amend the criterion to "a queued or
   new item is dropped; a handler already running finishes, fenced by attempt". Cutting a running handler off in the
   middle of an external call leaves half-done effects and is what the fencing and `outcome_unknown` exist to avoid.
   If no: A2 is not PASS and `plan-milestone` stops at M2 on the A2 label, on purpose.
2. **A11: Keycloak events.** Recommend: record an amendment that removes "Keycloak events" from the A11 criterion
   while Keycloak is unused (PADR-071 keeps the scan source ready), and put it back when an external identity provider
   is added. If no: bind it to a named task; A11 stays PARTIAL.
3. **A1: confirm the `ROUTER_COLUMNS` allowlist in `tools/checks/db-catalog.ts` (S17-24) was approved.** Recommend: confirm.
   If no: the inbound-router rule of A1 rests on an unapproved gate change and must be reviewed.
4. **Location switcher in the top bar.** Recommend: a small UI task (read the Locations from the API) before M2 starts,
   because the India tenant now shows a UAE clinic name in every screen. If no: it stays a visible defect in demos.
5. **Single-record GET of an Inquiry, Task or Deal of an erased Contact.** Recommend: it stays readable with the
   person's fields gone (the Conversation rule), and the `410` listed on the Inquiry GET is removed from the contract
   text in the next additive revision. If no: make it answer 410 and test it.
6. **Local `max_connections`.** Recommend: 200 in the local setup (`compose.yaml` and `tools/local-postgres.sh`, which
   need your approval) so the full suite stops failing at random. If no: keep `--maxWorkers=4` in the local runner.
7. **Release marker.** `node tools/orchestrate/run.ts milestone M1` is satisfied only once the milestone review has
   passed. The rule moves `main` to `prod` by fast-forward and tags `release/M1`. Recommend: do it after items 1 and 2
   are decided, so the release marker does not sit on two open proof questions. If no: `prod` stays absent.

## 7. Next stage

Next: **M2 Scheduling and calendar** (`claude/14` §4). Start with `/plan-milestone M2` after items 1 and 2 are decided
(the skill checks the proof labels first and stops on A2 and A11 as they stand). Paste prompt:

```
Read AGENTS.md, then docs/status/M1-CLOSE.md and docs/status/PROOFS.md. M1 is closed. Run /plan-milestone M2:
check the proof labels (PADR-073), ask context-scout for M2's scope and decisions in claude/14 section 4, write
docs/build/TASKS-M2.md with the gaps M2 owns (A1 coverage for every new table, A4 (i), A8 booking routes), and wait
for my approval before any code. Explain everything in simple words and end with "Current session" and "Next session".
```
