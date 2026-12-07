# M6 close note — automations, notification types and the builder UI (rewritten 2026-12-07 from `main` at 6619886)

M6 is the milestone that turns the workflow engine from a proof into a product: a real catalogue, real actions,
the five standard messages a clinic sends, the first triggers in production, and three screens an administrator
uses. All of its work is merged into `main` (the large M6 branch `m6-10-tags` through PRs #136 and #138, the fence
and status work through PR #141 on 2026-12-06, the M6-04 slices through PRs #142 to #153 on 2026-12-07, and the
unknown-outcome staff Task of M6-12 through PR #157, merge commit 6619886, the same evening).

**Readiness (2026-12-07): M6 is NOT yet closed; the unknown-outcome Task has merged (PR #157), so once the privacy
scan re-run is clean and `node tools/orchestrate/run.ts milestone M6` has no FAIL, it closes with named gaps; no
critical gap open.** The named gaps:
- **A4 stays PARTIAL** (it is not PASS). What blocks PASS: **(a)** anchors on a date field and on an attendee status
  time, the "time relative to a date field" trigger, the fast-path exit on a new booking, and the "only when field X
  changed" trigger filter; **(g)** the owner's at-most-once decision for a vendor that does not dedupe on our key;
  **(i)** a staff-confirmed `rebooked` for one seat of a group session that goes on, and a reason on a seat Unite
  cancelled. None of these has a target milestone yet, so the label stays plain PARTIAL (not "PARTIAL – criteria met
  except milestone-bound gaps"). Naming a milestone for them is on the owner list (item 3 below).
- **A2-F-adopter** (PADR-074 amendment 1, `05f` §8.1, accepted by the owner 2026-12-06): the delivery fence is built
  and mandatory, and proven on test kinds; its proof on product code moves to the first result-handing kind (an
  export, a report, a download link), in whichever milestone builds it. It is carried past M8.

Nothing here is called done for more than its tests prove. No `prod` branch and no release tag: see section 6.

## 1. What was built

| Task | What it added | State |
|---|---|---|
| M6-01 | The own-words check and PADR-082 (the M6 rules: notification types, allowance counting, confirm-by-reply, the attempt before the provider call, the `withheld` state, the 14-day duplicate watch) | done; PADR-082 accepted 2026-11-29, point 4.1 amended 2026-12-03 |
| M6-02 | The delivery fence (A2-F): the Membership half AND the permission half of PADR-074 Decision 3 (`deliverPermission`, Location-scoped grants, the fence mandatory for a declaring kind, `deleteWithheldResult`) | done, with its gap named: **A2-F-adopter**, the proof on the first result-handing product kind, carried past M8 (PADR-074 amendment 1) |
| M6-03 | Workflow versions and the lifecycle tables (draft, active, paused, archived; runs on their own version) | done |
| M6-04 | The catalogue: conditions (custom fields, business hours across two DST packs, related-record `visit` conditions), the four guards, the visit-end anchor and event waits, the Contact, Task, field-changed and Task-overdue triggers, the attendee-level cancellation reason, and a real `blocked` run state | done, with named gaps — the slices M6-04a to M6-04f are merged (PRs #142 to #153, migrations 000047 and 000048). What is still not built is named in `docs/build/TASKS-M6.md` under M6-04 |
| M6-05 | Pause holds waiting runs, resume re-evaluates each one, archive exits them, re-publish keeps runs on their own version; a late event follows the trigger's declared policy (PADR-083) | done |
| M6-06 | Every action declares its pool; a pool-a step is handed off with its execution key and deadline; a step has its own `drop_after`; a handed-off send is judged again right before the provider call | done |
| M6-07 | Loop protection: the publish-time cycle check no longer trusts the declared `emits`; the breaker warns once an hour at 0.8 of the cap and reaches a person; the `05e` §12.1 per-conversation caps live in the one send path (PADR-088) | done, migration committed as `000045` |
| M6-08 | Publish permissions and the escalation rule, at publish and at resume; publish, pause, resume and breaker trips are audited; removing a Membership that published live automations tells the administrators | done |
| M6-09 | The automation allowance through the one plan-limit check: a monthly counter, warnings at 80, 95 and 100 per cent, a 7-day grace, then non-transactional steps held under `drop_after`; transactional steps never stop | done |
| M6-10 | The real actions: `send_message` through the one send path, `notify_staff`, `assign`, `create_task` with due dates in working days, and `tag_or_list` on Contact tags (PADR-086, accepted 2026-12-03) | done, migration committed as `000046` |
| M6-11 | Run history and the two retention passes (step lines at 90 days, finished runs and their action log at 13 months, PADR-084) | done |
| M6-12 | The five notification types as protected system workflows, with the cutover controls; **and (2026-12-07) one staff Task when a transactional message's outcome is unknown** | done for the types (migration `000046`); **the unknown-outcome staff Task is merged (PR #157, merge commit 6619886, 2026-12-07)** |
| M6-13 | Confirm-by-reply (PADR-065): a patient's reply confirms the visit, and the clinic's staff act on the Task while Unite stays read-only | done |
| M6-14 | The eight starter automations (T1, T2, T5 to T9) seeded as drafts, plus the three attendance moves said as events about the visit | done |
| M6-15 | The workflow API: list, read, draft, publish, pause, resume, archive, cancel in flight, run history | done |
| M6-16 | Builder UI 1: the Automations list, each one's state in words, its versions and its run history | done |
| M6-17 | Builder UI 2: the step-list editor, keyboard reordering and the publish dialog | done |
| M6-18 | The Standard messages screen, the cutover controls in words, and "This was sent twice" from the patient's own thread | done |
| M6-22 | The first triggers in production: booking created, rescheduled and cancelled, Contact created, enquiry created and the three attendance moves, wired in both composition roots | done |
| M6-19 | A4 and A2 re-run on product code, with a criterion-to-test table | done (2026-12-07) — A4 re-run five times on `main` (66 of 66 each run) and the independent review done. **A4 stays PARTIAL** (gaps (a), (g), (i) above) |
| M6-20 | The exit demo: the notification types and T1, T2, T5 to T9 end to end on the simulators and the controllable clock | done — `test/m6-simulated-day.test.ts`, 22 tests, five green runs after the two product fixes of the 2026-12-04 review |
| M6-21 | This note, the milestone check and the status files | in progress — waiting only for: a clean re-run of the telemetry privacy scan (running), and then `node tools/orchestrate/run.ts milestone M6` |

## 2. Reviews

**2026-12-04.** Four reviewers ran (`isolation-auditor`, `migration-reviewer`, `ui-reviewer`, `independent-reviewer`).
Every finding is closed; the fix of each is named in `docs/build/TASKS-M6.md` under M6-20. The independent review
then said NOT CLOSED with five HIGH findings; all five are closed (two silent failures on the first customer's own
setup: the Unite sweep's first load and T6's trigger).

**2026-12-07, independent review of the M6 close: DO NOT CLOSE today.** Its findings and what was done:

| Finding | What was wrong | State now |
|---|---|---|
| H1 | M6-02's product-code proof had no recorded home | closed: PADR-074 amendment 1 (`05f` §8.1) names it **A2-F-adopter**, accepted by the owner 2026-12-06 |
| H2 | The unknown-outcome staff Task was promised (this note said "the visit's staff Task already catches an unknown outcome") but not built | closed: built and merged (PR #157, 2026-12-07; section 3) |
| H3 | This note described the tree of 2026-12-04 (migrations not committed, `main` not deployable, PR #141 open) | this rewrite |
| M1 | `tag_or_list` was listed as open | removed: PADR-086 was accepted 2026-12-03 and M6-10 is done |
| M2 | The PROOFS.md (g) row said CLOSED though its second half is an open owner decision | the row now names the open half and the built staff Task |
| M3 | TASKS-M6 still said the permission half of M6-02 is not built, and M6-19 said its CI and review are left | corrected |
| L3 | The headline A4 row in PROOFS.md was dated 2026-11-14 and listed (a) to (k) as missing | updated to 2026-12-07 |
| L5 | `AGENTS.md` says "Next number: PADR-086" | on the owner list (item 8); `AGENTS.md` is not edited by an agent |

**The M6-12 branch's own isolation review (2026-12-07, before its merge as PR #157): no high, one medium.** The medium (the re-claim path had no
test) is fixed in commit 201f9cb, which also stops a second operations alert after a re-claim (low L2). Lows L1, L3,
L4 and L5 are written down as named limits under M6-12 in `docs/build/TASKS-M6.md`.

## 3. Gaps, critical first

**Critical: none open.** `main` IS deployable as far as migrations go: `SUPPORTED_SCHEMA` is `{min: 49, latest: 49}`
(`src/platform/db/schema-version.ts`), the committed migrations run to `000049`, and `migrations/current.sql` is
empty. (This note said the opposite on 2026-12-04; that gap was closed when 000046 was committed on 2026-12-06.)

**Important.**
- ~~The unknown-outcome staff Task is not built.~~ **Merged 2026-12-07 (PR #157, merge commit 6619886).** When a transactional message attempt moves from
  `pending` to `outcome_unknown` (after the call, on a re-claim, or in the sweep), one staff Task is made: an
  `admin_alert` on the visit's booking, titled "whatsapp message may not have arrived: check with the patient", with
  execution key `message_unknown:<attempt>`. The message is never sent again, and a marketing message makes no Task.
  Tests: `messaging-send`, `messaging-send-sweep` and `send-ports-wiring` among the send and workflow files, 179 of
  179 across 7 files, both mutations killed; the full backend suite on the branch 284 files, 4,870 tests passed.
- **A4 (a), (g), (i):** listed at the top. No milestone named.
- **A2-F-adopter:** the fence's proof on a real product kind, carried past M8.
- ~~A condition on a custom field whose `filterable` flag was switched on after values already existed can read a
  missing or outdated value.~~ **Closed 2026-12-07 (PR #150).**

**Named and deliberately not built in M6.**
- The rest of the catalogue named in `docs/build/TASKS-M6.md` under M6-04 ("Still not built").
- A starter automation for `attendance.seat_cancelled` (one person taken out of a visit that still goes ahead). T6
  moved to `booking.cancelled`, the only cancellation Unite can send.
- A workflow column on `task.task`, so the publisher-removed Task can name the automation on the Task itself. Needs a
  migration slot.
- A per-notification-type setting for the confirm buttons: it needs a migration slot.
- The hot-record alert: an operations item, not a workflow one.
- A free-form graph canvas, an HTTP action, a script action and an export action: PADR-051 excludes them.

## 4. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | The attempt before the provider call: at-most-once or at-least-once for a vendor that does not dedupe on our key (M6-06 left this open; it is A4 gap (g)'s open half) | At-most-once: a message sent twice is a patient-trust problem. When the outcome is unknown, the new staff Task (merged 2026-12-07, PR #157) tells the clinic to check with the patient |
| 2 | The live cutover, per message type, with the clinic: switch Unite's own sender off, then switch ours on | Owner's action with the clinic; the CRM cannot see Unite's sender |
| 3 | **Name a milestone for A4 gaps (a), (g) and (i)** (listed at the top) | Name one, so A4 can carry the label "criteria met except milestone-bound gaps"; until then it stays plain PARTIAL |
| 4 | **Should A2 block go-live if no result-handing kind exists by then?** (PADR-074 amendment 1, Risks) | Yes: PADR-073 point 7 already blocks go-live on an open proof; decide it on the record when go-live is planned |
| 5 | A per-notification-type setting for the confirm buttons needs a migration slot | Give it the next free slot |
| 6 | `biome.json` uses the deprecated `recommended` key instead of `preset` (still true 2026-12-07). The lint gate is green; it is gate configuration, so it needs your approval | Change it when Biome is next updated |
| 7 | Which actions ask "are you sure?" in the new screens. **"Switch on from this time" and "Cover these visits too" send real messages to patients without asking first** | Add a confirmation to those two, and make the `docs/ui/DESIGN_SYSTEM.md` §4 list and the screens agree |
| 8 | `AGENTS.md` still says "Next number: **PADR-086**", but 086, 087 and 088 are all accepted. The next free number is **PADR-089** (the highest heading in `05f` is PADR-088) | Let the agent correct that line (`AGENTS.md` is a rule file) |
| 9 | GitHub Actions still runs no `ci` job on a pull request (PR #155 carried only GitGuardian), so the `oasdiff` gate never runs on GitHub | Re-enable it before the first release |
| 10 | All JavaScript was 528.47 kB of the 550 kB budget on 2026-12-06 (about 21 kB left) | Raise the budget or split a route before the next UI milestone |
| 11 | Branch retention: 9 branches on GitHub besides `main` (rule: at most 5), and `npm run branches:check` reports problems | `npm run branches:check`, then `npm run branches:retire -- <branch>` for the oldest |

**Decided 2026-12-07 (the owner: "take the recommended decision")**

1. At-most-once: PADR-089 (`05f` §23), ACCEPTED. An unknown outcome is never sent again; a transactional one makes one staff Task (PR #157).
2. Stays the owner's action with the clinic at cutover.
3. A4 gaps (a), (g remaining) and (i) belong to **M9**. A4 now reads "criteria met except milestone-bound gaps".
4. Yes, A2 blocks go-live (`05f` §8.1 Risks).
5. The next free migration slot.
6. Change `recommended` to `preset` when Biome is next updated.
7. Built: both actions open the shared confirm dialog, and the §4 list matches the screens **Merged as PR #160** (UI review: two mediums fixed, re-review clean; 36 of 36 browser tests; bundle 530.15 of 550 kB).
8. Done: `AGENTS.md` says PADR-090.
9. Turn GitHub CI on again before the first release. **Checked 2026-12-07: Actions is switched off in the repository settings (`enabled: false`); the last `ci` run was 2026-11-13.** Turning it on is a billing setting, so it is the owner's. **So `prod` stays held until Actions runs `ci` on pull requests again.**
10. Raise the budget or split a route before the next UI milestone.
11. Retention run with `npm run branches:retire` after the merges of 2026-12-07.

## 5. Final run (CI on `main` at d5fa789, 2026-12-07)

- **Backend suite: 284 files, 4,867 tests passed.** A later re-run of the backend alone gave 4,866 of 4,867; the one
  failure was the erasure race test, which was a TEST defect, not a product one, fixed by PR #156 (when the erasure
  wins, it supersedes the open merge proposal and the unconfirmed duplicate correctly stays; the test now checks
  each outcome on its own and has a new deterministic case).
- **Browser gate: 2,178 passed, 6 failed.** All six pass when run alone: `calendar-people:794`, `forms-deals:689`,
  `held-and-erasure:370`, `nav:35`, `records-activities:53`, `records-companies:152`. They ran during a Docker outage
  with the machine's load average at 28.
- **Lint** failed only on a nested `biome.json` inside an agent's worktree, since removed; lint is now clean.
- **The telemetry privacy scan could not be re-run cleanly**: test runs at the same time overwrote
  `test-output/telemetry`. **To re-run on a quiet machine** before M6 closes.
- **Proofs re-run on 2026-12-07** (details in `docs/status/PROOFS.md`): A4 five times, 66 of 66 each run; A1, A2, A3
  and A5 together, 470 of 470; the A11 subset over the M6 suites, 572 of 572 (after an invalid first attempt during
  the outage, recorded there).

The 2026-12-04 runs on the M6 branch (270 files, 4,637 tests; the first browser gate on that branch, 2,178 of 2,182)
are kept in `docs/status/PROOFS.md` as history.

## 6. Release

**The owner decided on 2026-12-07 to hold `prod`.** No `prod` branch and no `release/M6` tag until M1's A2 and A11
decisions are settled. Deploying to AWS stays the owner's action.
