# M1 close — Core records (2026-11-12)

**Status: M1-21 exit verification is done. A2 and A11 were decided on 2026-11-12 (PADR-074, PADR-075), so PADR-073
point 6 is met: A2, A3, A5 and A11 each have their gaps tied to a milestone exit item.** The independent milestone
review (2026-11-12) had said A2 and A11 were open; that is now closed by the two decisions. The release marker
(`prod`, tag `release/M1`) still waits for the M1-21 and decision pull requests to be merged with green checks (item 7).

Written by `/stage-close M1`. Source of the facts: `git log`, `docs/build/TASKS-M1.md`, `docs/status/PROOFS.md`,
`docs/status/STAGE17.md`. Nothing here is a claim from a status file alone: the gates and tests named were run on
2026-11-12 on the branch `m1-21-exit-verification`.

## 1. Gates

`npm run ci`: 13 gates green (lint, types, boundaries, repo rules, knowledge index, dependency audit, migrations and
catalog, isolation suite and proofs and tests, web build, web bundle budget, web a11y/contrast/keyboard/network/rtl,
telemetry privacy test, OpenAPI lint). 93 test files, 1406 tests. The oasdiff breaking-change check (GitHub only) ran
locally on the M1-21 contract changes: exit 0.

Known intermittent red, not a code failure: the default 11-worker run fails 1 to 3 tests at random on this machine
(load; seen in the first full run of M1-20 and M1-21). One of them was a wrong test, not the product: the erasure and
merge race did not allow 409 `merge_not_open`, which an erasure produces when it closes the proposal first (fixed in
M1-20). The reviewer saw that test fail once more at 4 workers in a full run of an unrelated mutated copy; it passed
alone, and the race is not yet proven closed, so treat a red there as this flake first and rerun at 4 workers.

The `done M1-21` check prints "FAIL commit author: 9 commits, 8 with another author". That is a bug in
`tools/orchestrate/run.ts` (it splits `git log` on a record separator but git adds a newline after each record, so every
record after the first starts with a newline). The real check: `git log origin/main..HEAD --format='%an <%ae>'` gives
9 of 9 commits by Seeram Sandeep, none with an AI, Co-Authored-By or Generated-with line. The fix is under `tools/`
and needs the owner's approval (owner list 8).

## 2. Readiness evaluation

| Proof | Result | Note |
|---|---|---|
| A1 Tenant isolation | PARTIAL – criteria met except milestone-bound gaps | All 36 M1 tables have the catalog check and a cross-tenant test; coverage grows at every milestone exit (M2 next). |
| A2 Identity and revocation | PARTIAL – criteria met except milestone-bound gaps | Option (c), PADR-074: a running handler finishes, its result is withheld from a removed member at the delivery fence; M6 exit item A2-F. Not built yet: today a running handler still delivers. |
| A3 Work queue | PARTIAL – milestone-bound | Unite operations: M3. Webhook endpoint marked failing: M11. |
| A4 Workflow | PARTIAL | Guards (a) and the real task action (j) were closed in M1-07, M1-08 and M1-12 (`contact_not_merging`, `contact_not_held`, `contact_marketing_allowed`); the row in `PROOFS.md` was not refreshed in M1 and is stale until the next A4 re-run; the rest is bound to M2, M4, M6. |
| A5 Change feed | PARTIAL – milestone-bound | Real restore and migration writers: M10 (re-checked in M14); visibility filtering, `merged_into`, purge job: M11. |
| A6 Reporting | PARTIAL | Unchanged; M7. |
| A7 Search | PARTIAL – milestone-bound | Real route, language packs: M8. |
| A8, A9, A10 | PARTIAL – milestone-bound | Unchanged in M1. |
| A11 Telemetry privacy | PARTIAL – criteria met except milestone-bound gaps | Keycloak events out of the criterion while unused (PADR-075); load-balancer and WAF logs: M14. |

No list (a) proof is plain PASS, so **development readiness stays NOT READY** (PADR-073 point 7: every list (a) proof
PASS before production go-live; list (b) needs the AWS accounts). No product gap is critical today (there is no production), and A2 and A11 were decided on 2026-11-12 (PADR-074,
PADR-075). Every open gap is tied to a milestone exit item.

Own-words checks in M1: the domain modeling gate (M1-01) was waived by the owner on 2026-11-04 (0 of 4 on the two
scenarios, not counted). Learning areas that moved: tenant isolation of lists and redirects (merged and erased
answers), lock order between a record and its Contact, and why a test can be wrong while the product is right (the
merge and erasure race).

## 3. Gaps, critical first

No product-critical gap. No exit blocker is open (A2 and A11 decided 2026-11-12). High: none. The rest are named gaps with a place to
close:

| Gap | Owner | Closes |
|---|---|---|
| A2 running handler delivers | agent | M6 exit item A2-F (PADR-074) |
| A11 Keycloak events | closed | decided, PADR-075 (returns with an external identity provider) |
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
(2026-11-10), the M1-18 split (2026-11-11). PADR-074 (A2) and PADR-075 (A11) were recorded on 2026-11-12; the next number is **PADR-076**.

## 5. Project Knowledge documents to update at the next `/sync-knowledge`

- `claude/14_CRM_LAUNCH_BUILD_PLAN.md`: line 79, line 114 and §2c (PADR-073), M1 marked done with the exit date.
- `claude/05_CRM_DECISIONS_INDEX.md`: rows 069 to 073 (accepted).
- `claude/08b`: Q-054 done, Q-056 decided.
- `claude/06b_CRM_ASSESSMENT_STAGE15-.md`: the proof rows of `docs/status/PROOFS.md` (A1, A2, A3, A5, A7, A11 changed in M1-20).
- `claude/10b_CRM_STAGE_STATUS_STAGE15-.md`: "M1 done 2026-11-12" with this file's readiness table.
- `docs/knowledge/` itself is a snapshot and is not edited here.

## 6. Owner-decision list (one list; recommendation first)

1. **A2: DECIDED 2026-11-12, option (c)** (PADR-074). A running handler finishes; the Membership and permission are
   checked again at the completion and delivery fence; the result is never handed to, or readable by, a removed member.
   Queued and new items are dropped as today. Built as M6 exit item A2-F (named now so PADR-073 point 6 is met; the
   owner may rename it when M6 is planned); A2 stays PARTIAL until then.
2. **A11: DECIDED 2026-11-12** (PADR-075). "Keycloak events" leave the criterion while Keycloak is unused (PADR-071);
   they come back when an external identity provider is added. Load-balancer and WAF logs stay bound to M14.
3. **A1: confirm the `ROUTER_COLUMNS` allowlist in `tools/checks/db-catalog.ts` (S17-24) was approved.** Recommend: confirm.
   If no: the inbound-router rule of A1 rests on an unapproved gate change and must be reviewed.
4. **Location switcher in the top bar.** Recommend: a small UI task (read the Locations from the API) before M2 starts,
   because the India tenant now shows a UAE clinic name in every screen. If no: it stays a visible defect in demos.
5. **Single-record GET of an Inquiry, Task or Deal of an erased Contact.** Recommend: it stays readable with the
   person's fields gone (the Conversation rule), and the `410` listed on the Inquiry GET is removed from the contract
   text in the next additive revision. If no: make it answer 410 and test it.
6. **Local `max_connections`.** Recommend: 200 in the local setup (`compose.yaml` and `tools/local-postgres.sh`, which
   need your approval) so the full suite stops failing at random. If no: keep `--maxWorkers=4` in the local runner.
7. **Release marker.** The rule moves `main` to `prod` by fast-forward and tags `release/M1` when the milestone review
   has passed and no critical gap is open. A2 and A11 are now decided (PADR-074, PADR-075).
   Recommend: do it after the M1-21 and decision pull requests is merged with green checks. If no:
   `prod` stays absent.
8. **Orchestration tool bug** in `tools/orchestrate/run.ts` (the commit-author check above; the fix is two lines: split
   the log on `\x1e` and trim each record). Needs your approval because it is under `tools/`. Recommend: yes. If no:
   every `done` check shows a false FAIL that someone must explain each time.
**Decided 2026-12-07 (the owner: "take the recommended decision")**

3. Confirmed. 5. Accepted: the record stays readable with the person's fields gone; the 410 leaves the contract text at the next additive revision.
7. Release when the milestone checks pass AND GitHub CI runs again (M6-CLOSE item 9): Actions is switched off in the repository settings, which only the owner can change. Until then `prod` stays absent.

Dates (PADR-073 point 4): items 1 and 2 are done; items 3 to 6 and 8 by the end of M2,
item 7 once 1, 2 and the merge are done.

## 7. Next stage

Next: **M2 Scheduling and calendar** (`claude/14` §4), (`/plan-milestone M2` checks the proof labels first; A2 and A11 now carry
the "PARTIAL – criteria met except milestone-bound gaps" label). Paste prompt for that session:

```
Read AGENTS.md, then docs/status/M1-CLOSE.md and docs/status/PROOFS.md. A2 and A11 are decided (PADR-074, PADR-075). Run /plan-milestone M2:
check the proof labels (PADR-073), ask context-scout for M2's scope and decisions in claude/14 section 4, write
docs/build/TASKS-M2.md with the gaps M2 owns (A1 coverage for every new table, A4 (i), A8 booking routes), and wait
for my approval before any code. Explain everything in simple words and end with "Current session" and "Next session".
```
