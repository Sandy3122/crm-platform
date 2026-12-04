# M6 close note — automations, notification types and the builder UI (draft, 2026-12-04)

M6 is the milestone that turns the workflow engine from a proof into a product: a real catalogue, real actions,
the five standard messages a clinic sends, the first triggers in production, and three screens an administrator
uses. It was built on the worktree branch `m6-10-tags`.

**This note is a DRAFT.** Sections 2 and 5 are filled in when the reviews and the final `npm run ci` have run.
Nothing here is called done for more than its tests prove.

## 1. What was built

| Task | What it added | State |
|---|---|---|
| M6-01 | The own-words check and PADR-082 (the M6 rules: notification types, allowance counting, confirm-by-reply, the attempt before the provider call, the `withheld` state, the 14-day duplicate watch) | done; PADR-082 accepted 2026-11-29, point 4.1 amended 2026-12-03 |
| M6-02 | The delivery fence (A2-F) on product code: the Membership half | PARTIAL — the permission half of PADR-074 Decision 3 is not built, and no real product kind uses the fence yet |
| M6-03 | Workflow versions and the lifecycle tables (draft, active, paused, archived; runs on their own version) | done |
| M6-04 | The catalogue: the `condition` step on custom fields and on business hours across two DST packs, the publish-time field-read check, the registry sweep, and a real `blocked` run state | PARTIAL — related-record conditions, four guards, anchors beyond `booking.starts_at` and event waits are named as not built |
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
| M6-19 | A4 and A2 re-run on product code, with a criterion-to-test table | in progress — the table and the re-runs are in `PROOFS.md`; the full `npm run ci` and the independent review are left. **A4 stays PARTIAL, not PASS** (gap (i) is open) |
| M6-20 | The exit demo: the notification types and T1, T2, T5 to T9 end to end on the simulators and the controllable clock | done — `test/m6-simulated-day.test.ts`, 22 tests, 22 green runs in a row; the four defects it found are fixed with regression tests |
| M6-21 | This note, the milestone check and the status files | in progress |

## 2. Reviews

Pending. To be filled in from `node tools/orchestrate/run.ts reviewers`, the `isolation-auditor`, the
`migration-reviewer` (before the owner's `db:commit`), the `ui-reviewer` for the three screens and the
`independent-reviewer` for the milestone.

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
- A condition on a custom field whose `filterable` flag was switched on after values already existed can read a
  missing or outdated value (M6-04 review item 3, the same root as the list filter's). Until it is closed, do not
  switch `filterable` on for a field that already holds values.

**Named and deliberately not built in M6.**
- Related-record conditions ("has an upcoming booking", "days since the last attended visit"): no published read
  view answers them.
- The guards `consent`, `contact_not_erased`, `missing_in_external`, `template_usable` as catalogue guards (the
  first and the last are enforced inside messaging; the hold for a missing appointment is inline in the engine).
- Anchors beyond `booking.starts_at`, waits "until an event with a timeout", and the trigger events no module
  publishes as business events today.
- The attendee-level cancellation reason (A4 gap (i)).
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
| 7 | All JavaScript is 522.52 kB of the 550 kB budget (about 27 kB left) | Raise the budget or split a route before the next UI milestone |
| 8 | Branch retention is over `main` plus five, locally and on GitHub | `npm run branches:check`, then `npm run branches:retire -- <branch>` for the oldest |
| 9 | The release of `main` to `prod`. `prod` does not exist yet and M1 to M5 were never released, so the first release needs the owner lists in `M1-CLOSE.md`, `M4-CLOSE.md` and `M5-CLOSE.md` settled first | After item 1; deploying to AWS stays your action |
| 10 | `AGENTS.md` still says "Next number: **PADR-086**", but 086, 087 and 088 are all accepted. The next free number is **PADR-089** | Let the agent correct that line (it is a one-line docs fix, but `AGENTS.md` is a rule file) |

## 5. Final run

Pending: two full `npm run ci` runs on the branch, with the known reds named in `docs/status/STAGE17.md`.
