# M6 close note — automations, notification types and the builder UI (draft, 2026-12-04)

M6 is the milestone that turns the workflow engine from a proof into a product: a real catalogue, real actions,
the five standard messages a clinic sends, the first triggers in production, and three screens an administrator
uses. It was built on the worktree branch `m6-10-tags`.

Section 5 is filled in from the final `npm run ci`. Nothing here is called done for more than its tests prove.

## 1. What was built

| Task | What it added | State |
|---|---|---|
| M6-01 | The own-words check and PADR-082 (the M6 rules: notification types, allowance counting, confirm-by-reply, the attempt before the provider call, the `withheld` state, the 14-day duplicate watch) | done; PADR-082 accepted 2026-11-29, point 4.1 amended 2026-12-03 |
| M6-02 | The delivery fence (A2-F) on product code: the Membership half | PARTIAL — the permission half of PADR-074 Decision 3 is not built, and no real product kind uses the fence yet |
| M6-03 | Workflow versions and the lifecycle tables (draft, active, paused, archived; runs on their own version) | done |
| M6-04 | The catalogue: the `condition` step on custom fields and on business hours across two DST packs, the publish-time field-read check, the registry sweep, and a real `blocked` run state | done, with named gaps (2026-12-07) — the six slices M6-04a to M6-04f are merged (PRs #142 to #153): the cancellation reason, visit conditions, the four guards, the visit-end anchor and event waits, the Contact, Task, field-changed and Task-overdue triggers. What is still not built is named in `docs/build/TASKS-M6.md` under M6-04 |
| M6-05 | Pause holds waiting runs, resume re-evaluates each one, archive exits them, re-publish keeps runs on their own version; a late event follows the trigger's declared policy (PADR-083) | done |
| M6-06 | Every action declares its pool; a pool-a step is handed off with its execution key and deadline; a step has its own `drop_after`; a handed-off send is judged again right before the provider call | BUILT |
| M6-07 | Loop protection: the publish-time cycle check no longer trusts the declared `emits`; the breaker warns once an hour at 0.8 of the cap and reaches a person; the `05e` §12.1 per-conversation caps live in the one send path (PADR-088) | BUILT, migration committed as `000045` |
| M6-08 | Publish permissions and the escalation rule: the publisher must hold every permission the actions declare and be able to read every field a condition names, at publish and at resume; publish, pause, resume and breaker trips are audited; removing a Membership that published live automations tells the administrators, in the same transaction | done (the admin notice was wired 2026-12-04) |
| M6-09 | The automation allowance through the one plan-limit check: a monthly counter, warnings at 80, 95 and 100 per cent, a 7-day grace, then non-transactional steps held under `drop_after`; transactional steps never stop | BUILT |
| M6-10 | The real actions: `send_message` through the one send path, `notify_staff`, `assign`, `create_task` with due dates in working days, and `tag_or_list` on Contact tags (PADR-086) | BUILT, migration in `current.sql` |
| M6-11 | Run history and the two retention passes (step lines at 90 days, finished runs and their action log at 13 months, PADR-084) | BUILT |
| M6-12 | The five notification types as protected system workflows, with the cutover controls: template, old-sender confirmation, impact, switch on and off, backfill, the 14-day send report, the duplicate watch and the rollback list | BUILT, migration in `current.sql` |
| M6-13 | Confirm-by-reply (PADR-065): a patient's reply confirms the visit, and the clinic's staff act on the Task while Unite stays read-only | BUILT |
| M6-14 | The eight starter automations (T1, T2, T5 to T9) seeded as drafts, plus the three attendance moves said as events about the visit | BUILT |
| M6-15 | The workflow API: list, read, draft, publish, pause, resume, archive, cancel in flight, run history | BUILT |
| M6-16 | Builder UI 1: the Automations list, each one's state in words, its versions and its run history | done |
| M6-17 | Builder UI 2: the step-list editor, keyboard reordering and the publish dialog | done |
| M6-18 | The Standard messages screen, the cutover controls in words, and "This was sent twice" from the patient's own thread | done |
| M6-22 | The first triggers in production: booking created, rescheduled and cancelled, Contact created, enquiry created and the three attendance moves, wired in both composition roots | BUILT |
| M6-19 | A4 and A2 re-run on product code, with a criterion-to-test table | in progress — the table and the re-runs are in `PROOFS.md`; the full `npm run ci` is left. The independent review has run and its findings are closed. **A4 stays PARTIAL, not PASS**: gaps **(a)** and **(i)** are open |
| M6-20 | The exit demo: the notification types and T1, T2, T5 to T9 end to end on the simulators and the controllable clock | done — `test/m6-simulated-day.test.ts`, 22 tests. Six defects are fixed with regression tests: four the demo found, two the independent review found (the sweep's first load, T6's trigger). The five green runs that count are the ones AFTER those two fixes; the review had set this task back to in progress |
| M6-21 | This note, the milestone check and the status files | in progress — this note, the reviews and the corrected status files are done; the milestone check and the final `npm run ci` are left |

## 2. Reviews

Four reviewers ran on 2026-12-04. Every finding is closed; the fix of each is named in `docs/build/TASKS-M6.md`
under M6-20.

| Reviewer | Verdict as given | State now |
|---|---|---|
| `isolation-auditor` | Safe to merge, four LOW findings | all four closed: the template is looked up with its connection, the event dedupe is written down, the publisher-removed notice says which automation, and the A1 proof's delete list matches the grants |
| `migration-reviewer` | Commit after three fixes | all three applied to `migrations/current.sql`: a `lock_timeout` in the file as well as in `.gmrc`, the `platform.workflow` change in its own re-runnable block, and no DELETE grant on `platform.notification_duplicate_flag` |
| `ui-reviewer` | 14 findings on the three screens | all 14 fixed and committed; screenshots in light, dark and right-to-left, axe clean |
| `independent-reviewer` | **NOT CLOSED** for M6-19, M6-20, M6-21 and the milestone, with five HIGH findings | all closed. Two were silent failures on the first customer's own setup (the Unite sweep's first load; T6's trigger), two were status boxes claiming more than their tests showed, one was a stability fix built on a wrong cause. Four MEDIUM and six LOW findings are closed as well |

What the review changed about this note: the exit demo's five green runs are now the runs after the two product
fixes, A4's PARTIAL names gap (a) as well as (i), and the test-count arithmetic in `STAGE17.md` is corrected.

## 3. Gaps, critical first

**Critical — `main` is not deployable until the owner commits the migration.** `SUPPORTED_SCHEMA` reads
`{ min: 46, latest: 46 }` (`src/platform/db/schema-version.ts`) while the newest committed migration is `000045`.
Both blocks in `current.sql` are ONE migration to graphile-migrate, so they share the one number, 46.
The two uncommitted blocks in `migrations/current.sql` are M6-10's Contact tags (`contact.tag_definition`,
`contact.contact_tag`) and M6-12's notification types (`platform.notification_type`,
`platform.notification_type_location`, `platform.notification_duplicate_flag`). A build from `main` fails its
readiness check until they are applied. See owner item 1.

**Important.**
- The delivery fence's permission half (M6-02, PADR-074 Decision 3) is not built, and no real product work kind
  uses the fence yet: only test kinds do.
- ~~A condition on a custom field whose `filterable` flag was switched on after values already existed can read a
  missing or outdated value.~~ **Closed 2026-12-07 (PR #150):** switching `filterable` on rebuilds the index, and a
  condition blocks while it builds.

**Named and deliberately not built in M6.**
- ~~Related-record conditions; the four guards as catalogue guards; the visit-end anchor and waits "until an event
  with a timeout"; the Contact and Task trigger events; the attendee-level cancellation reason (A4 gap (i)).~~
  **Built and merged 2026-12-07** (M6-04a to M6-04f). Still not built from that list: anchors on a date field,
  "time relative to a date field" as a trigger, and the fast-path exit on a new booking event (full list in
  `docs/build/TASKS-M6.md` under M6-04).
- A starter automation for `attendance.seat_cancelled` — one person taken out of a visit that still goes ahead. T6
  moved to `booking.cancelled`, which is the only cancellation Unite can send; a visit with more than one attendee is
  not in the first customer's setup.
- A workflow column on `task.task`, so the publisher-removed Task can name the automation on the Task itself. The
  workflow id is in the audit trail today. Needs a migration slot (owner item 4's queue).
- A per-notification-type setting for the confirm buttons: it needs a migration slot.
- The hot-record alert (owner item 9): an operations item, not a workflow one.
- A free-form graph canvas, an HTTP action, a script action and an export action: PADR-051 excludes them.

## 4. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Commit the migration in `migrations/current.sql` now: `main` is not deployable without it** (see section 3). The agent's `db:commit` is refused by the permission system | Run `migration-reviewer`, then `npm run db:commit` yourself, before any release or deploy of `main` |
| 2 | The attempt before the provider call: at-most-once or at-least-once for a vendor that does not dedupe on our key (M6-06 left this open) | At-most-once: a message sent twice is a patient-trust problem, and the visit's staff Task already catches an unknown outcome |
| 3 | The live cutover, per message type, with the clinic: switch Unite's own sender off, then switch ours on | Owner's action with the clinic; the CRM cannot see Unite's sender |
| 4 | A per-notification-type setting for the confirm buttons needs a migration slot | Give it the next slot after the M6 commit |
| 5 | `biome.json` uses the deprecated `recommended` key instead of `preset`. It prints one informational line and the lint gate is GREEN (exit 0, checked 2026-12-04); it will stop working in a later Biome. It is gate configuration, so it needs your approval | Change it when Biome is next updated; nothing is hidden today |
| 5b | Which actions ask "are you sure?" in the new screens. Archive automation, Publish, and Switch off now confirm, although they are not on the `docs/ui/DESIGN_SYSTEM.md` §4 list, while **"Switch on from this time" and "Cover these visits too" send real messages to patients without asking first** | Add a confirmation to those two (they are the ones that reach a patient), and either add the three to the §4 list or take their dialogs away, so the rule and the screens agree |
| 6 | GitHub Actions is disabled on the repository, so no pull request gets a CI run and the `oasdiff` breaking-change gate never runs | Re-enable it before the release |
| 7 | All JavaScript is 528.1 kB of the 550 kB budget (about 22 kB left) after the UI review's fixes | Raise the budget or split a route before the next UI milestone |
| 8 | Branch retention is over `main` plus five, locally and on GitHub | `npm run branches:check`, then `npm run branches:retire -- <branch>` for the oldest |
| 9 | The release of `main` to `prod`. `prod` does not exist yet and M1 to M5 were never released, so the first release needs the owner lists in `M1-CLOSE.md`, `M4-CLOSE.md` and `M5-CLOSE.md` settled first | After item 1; deploying to AWS stays your action |
| 10 | `AGENTS.md` still says "Next number: **PADR-086**", but 086, 087 and 088 are all accepted. The next free number is **PADR-089** | Let the agent correct that line (it is a one-line docs fix, but `AGENTS.md` is a rule file) |
| 11 | This session's work is ONE branch of over 110 commits, not one pull request per task as you asked on 2026-12-04. The branch is local only; no pull request exists yet | Take it as one pull request for M6, or say the word and it is split; splitting now means rewriting history, which is worth it only if you want the per-task record |

## 5. Final run

**Full backend suite on the branch, 2026-12-04 17:26, PostgreSQL 18 on port 54318: 270 files, 4,637 tests,
4,616 passed, 20 skipped, 1 failed, 2 files failed.** Both failures are the documented full-run load flakes and both
pass when the two files are run alone (checked straight afterwards: 2 files, 35 tests, all passed):

| File | What failed | Why it is a flake |
|---|---|---|
| `test/proofs/a3-work-queue.test.ts` | the bulkhead latency assertion: 16 of 20 sends inside the 1.8 s window | a timing assertion under full-suite load; the same file is named as this flake in `STAGE17.md` for 2026-12-03 as well |
| `test/contact-merge.test.ts` | `beforeAll` never finished, so the teardown had no handle | the local PostgreSQL has a connection ceiling a full run reaches; the file passes alone |

**The exit demo, five runs in a row after the two product fixes of the independent review:**
`npx vitest run test/m6-simulated-day.test.ts` x5, 22 tests, 22 passed every run (9.1 to 9.7 s each). These are the
five runs the M6-20 criterion rests on; the 22 consecutive runs taken earlier the same day were taken while the
sweep's first load was still wrong, so they do not count.

**The same suite again at 17:34, with the last pending fix in place: 270 files, 4,637 tests, ALL passed in 134 s,
no flake at all.** This is the better evidence; the 17:26 run above is kept only to show what the two load flakes look
like. The A11 privacy scan ran in the same job straight after it (the capture folder is emptied at the start of every
vitest run, so it cannot be run on its own): `covered app-log, metrics, traces, errors, postgres` /
`NOT COVERED keycloak` / `OK`.

**Every local gate is green on this branch:** `lint`, `typecheck`, `boundaries`, `check:repo`, `db-catalog`, the
knowledge index, `security:audit` (`--audit-level=high`), the OpenAPI lint, migrations-from-empty, the full test
suite, the web build (all JavaScript 528.1 kB of 550; entry 138.92 of 170 kB; CSS 13.43 of 50 kB) and the privacy
scan.

**The Playwright browser gate HAS now been run on this branch - the first time ever: 2,178 of 2,182 passed in 31
minutes.** The 403 trap that had blocked it (a worktree's symlinked `node_modules` makes Vite resolve every dependency
file outside the worktree root) was solved by giving the dev server `server.fs.allow` over both checkout roots for the
run only, patched before it and restored after, so nothing in the repository changed. The four failures were load and
not defects: the same four files run alone gave 292 tests, 292 passed, and a second full pass with one worker produced
two DIFFERENT failures in the same pre-existing form specs before it was stopped. **Nothing in M6's own screens failed
in either pass**, including `settings-automations.spec.ts` and `settings-standard-messages.spec.ts` - 773 lines written
during M6 that had never been executed until today.
