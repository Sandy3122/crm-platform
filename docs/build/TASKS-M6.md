# Tasks — M6 Workflows and templates (simulator, controllable clock)

Status: APPROVED 2026-11-28 (owner, via `/next-task`: own-words check asked and recorded as not counted, see STAGE17.md; plan approved with every owner-decision recommendation as written; branching: one branch per slice). Source: claude/14 §4 M6 (lines 141-144), §5 message cutover (191-225), §6 starter set (229-254), gaps 2, 3, 5, 6, 7 (370-388, resolved at 392-403); MASTER_PROMPTS 246-261; `A4` and `A2` rows and "Open gaps" in `docs/status/PROOFS.md` (14, 12, 36-38). Brief from `context-scout`, 2026-11-28; two items in it are the agent's inference and are marked **(inferred)**. Format follows `docs/build/TASKS-M5.md`. Next decision number: PADR-082. Migrations: 000039 is committed; **000040 (M5) is still in `migrations/current.sql`, not committed**; M6's tables go into 000041 and later.

## Readiness (PADR-073)

- **A4 (workflow on a controllable clock)** is plain "PARTIAL" (37 tests, `test/proofs/a4-workflow.test.ts`). Its missing points (a) to (k) are all named M6 tasks below (table at the end of this section). Nothing in M6 is "closed" until its A4 point has a passing test.
- **A2 (identity and revocation)** is "PARTIAL – criteria met except milestone-bound gaps" with one gap owned by M6: the delivery fence, **M6 exit item A2-F** (PADR-074, `05f` 577-625). It is task M6-02.
- A1, A3, A5, A7, A8, A9, A10, A11 have no gap tied to M6. M4 and M5 are merged into `main`; neither is released to `prod`.
- M4 left M6 two producers: booking reminders and marketing sends have no producer yet, and `send_message` is declared but implemented nowhere (`M4-CLOSE.md` 27, 46; `src/platform/automation/registry.ts:11-20`). `checkAllowance` (`src/platform/limits/index.ts:84`) has **no caller** and there is no usage counter.
- **Verdict: M6 can be planned now. Its first table task (M6-03) waits for the owner's `db:commit` of 000040** (as M5 waited for 000039). Until then M6-01, M6-02 and the pure parts of M6-04 to M6-07 can be built.

| A4 missing point (PROOFS.md:14) | Closes in |
|---|---|
| (a) guard catalogue beyond `booking_active` and `not_rebooked` | M6-04 |
| (b) late event still starts a run (version compare) | M6-05 |
| (c) pause hold and resume, draft, archive, re-publish | M6-03, M6-05 |
| (d) drop_after per trigger and wait, not per step | M6-06 |
| (e) cycle check trusts the declared `emits` | M6-07 |
| (f) breaker soft limit, per-conversation caps, first-7-days cap | M6-07 |
| (g) actions run inline in pool b; attempt not recorded before the provider call | M6-06 |
| (h) publish escalation check and plan-limit quota | M6-08, M6-09 |
| (i) attendee-level cancellation reason | check in M6-04 (tied to M2; confirm it exists, else add) |
| (j) no real message action | M6-10 |
| (k) no retention job for runs and the action log | M6-11 |

## Owner decisions and facts (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Migration 000040 is uncommitted** (`M5-CLOSE.md` section 4; `main` is not deployable without it). `db:commit` is the owner's | Commit 000040 **before M6-03**. M6 adds 000041 onward |
| 2 | **Own-words check.** MASTER_PROMPTS (247-253) asks it *before* `/plan-milestone M6`: "Workflow automation: a loop through an outside system; what each loop layer cannot see". Nothing is recorded in `STAGE17.md` | It is the first task (M6-01), as in M5, so the plan can be approved first. Say if you want it asked before approving the plan |
| 3 | **Which messages are platform "notification types" and which are workflow templates (inferred).** PADR-062 (`05e` 280-285) makes booking notifications protected system workflows (tenants edit wording, timing within bounds and Locations, never the trigger; off by default; per-type switch). §6 (claude/14) calls T3 and T4 "seeded drafts". No text sorts T1 to T10 | **Notification types: §5.1 rows 1 to 5** (confirmation, 24 h reminder, same-day reminder, reschedule notice, cancellation notice; = T3, T4). **Ordinary draft templates: T1, T2, T5 to T10** (rows 6 to 9 are T5/T7/T8/T9). Record it in PADR-082 |
| 4 | **What counts against the automation allowance** (PADR-022: 10,000 / 50,000 per month; warn 80 % and 95 %, 7-day grace). The text that defines "automation action" was not found (`claude/14:213` cites "Q-022 decision 4") | Count **one per executed action step** (a message sent, a Task created, a field changed), not per run and not per message attempt; never count a notification type's sends (they are never stopped); a held step under `drop_after` counts nothing until it runs. Record in PADR-082 |
| 5 | **Confirm-by-reply on Unite Locations** (PADR-065, `05e` 295-297; confirm returns 422 there, PADR-061). Writing "confirmed" to Unite is not decided; PADR-047 covers only create, cancel, reschedule | Build it fully on Scheduling Locations (reply sets the attendee to confirmed). On Unite Locations: record the patient's reply as an activity on the booking and create a staff Task; **no write to Unite** until the live proof (Q-046 B, the owner's) shows the code. "Need to change" opens a staff Task on both |
| 6 | **Attempt recorded before the provider call** (`05f` 520; A4 (g)); "decided with M6" | Yes: the action attempt is stored in the step's own transaction before the send, with the vendor's idempotency key; a crash after the call finds the attempt and reconciles. Needs a PADR-051 amendment (in PADR-082) |
| 7 | **A2-F: state name** for a result withheld at the delivery fence (`05f` 613-614; the item name A2-F awaits the owner's confirmation, `05f` 579-581) | State `withheld` (a new terminal state, audited with the code `membership_removed`); keep the name A2-F |
| 8 | **Safety caps** (`05e` 320-324, mentor defaults, measured in the load test, Q-039): first 7 days of a tenant: 200 actions per workflow per hour, over the cap = pause plus alert the tenant admin and platform operations; at most 1 automated message per workflow per conversation per hour and 10 per conversation per day; excess dropped, logged, conversation flagged | Build as written, as named constants in one file. The engine already hard-codes 200 per hour (`engine.ts:61`) |
| 9 | **Hot-record alert** (one client writing one record more than 20 times in 5 minutes raises a ticket; PADR-059). `claude/14:403` says "the operations milestone" and names no number | Not M6. It is a separate small item owned by whichever milestone owns operations alerts; I will not build it here unless you say so |
| 10 | **Cutover duplicate watch length.** `claude/14:223` says 7 days; PADR-062 (`05e` 284) says 14 days | 14 days: `05e` is later and accepted (precedence `05f` > `05e` > Part 2 > `05a`-`05d`) |
| 11 | **Builder UI shape.** The stored definition is a linear list of at most 20 steps (`engine.ts:138`, `WorkflowDefinition`) | An ordered step-list editor (trigger, then steps, each with its guards and wait), a version list, a run-history view and the notification-types page. **No free-form graph canvas**: it would not match the engine and would cost most of the bundle budget |
| 12 | **Web bundle budget** (all JavaScript 484.09 kB against 550 kB, entry chunk must not grow) | Every M6 screen is lazy-loaded; the entry chunk does not grow; any rise past 550 kB is raised to you, not absorbed |
| 13 | **Branching.** `AGENTS.md` and your standing rule: one branch per task, merged to `main` by pull request before the next task starts. M2 to M5 used one branch for the whole milestone by your choice | Per task (about 20 pull requests). Cheaper alternative if you prefer: one branch per slice (A: M6-01 to 03, B: 04 to 07, C: 08 to 11, D: 12 to 14, E: 15 to 18, F: 19 to 21), each merged before the next |
| 14 | Open from M4/M5 that M6 does not need | Stay on `M4-CLOSE.md` section 5 and `M5-CLOSE.md` section 4: the Meta app and live demo, the Gallabox questions, the M4 `prod` release, PADR-078. M6 depends on none of them (everything runs on the simulators) |
| 15 | Owner facts wanted before the **live** cutover, not before the build: the real Ledsak automation list (Q-044), who sends each message type today (the §5.1 sender column is a guess), the WhatsApp number (Q-042) | Collected at the cutover. The build does not wait |

## What already exists (do not rebuild)

- `src/platform/automation/engine.ts`: `validateDefinition`, `hasChainCycle`, `publishWorkflow` (needs `workflows.publish`, and `workflows.publish_chained` for chains), `createWorkflowEngine`, the event consumer and `reanchor`, `workflow.event` and `workflow.timer` work kinds, the 10-minute grace hold for sync cancellations, chain depth 3, `DEFAULT_BREAKER` (200 per hour, x10 baseline), 20 steps maximum. **Narrow today:** one anchor (`booking.starts_at`), two engine guards, step types `wait_anchor` and `action`.
- `src/platform/automation/registry.ts`: `ACTION_KINDS` (`send_message`, `notify_staff`, `tag_or_list`, `exit` declared **without implementation**), `registerGuard`, `registerActionImpl`, `registerTrigger`, `registerAction`. `src/modules/task/automation.ts`: `create_task` and two guards. `src/modules/contact/merge.ts`: guard `contact_not_merging`.
- `src/platform/booking/commands.ts` `linkRebooking`; `src/platform/unite/pipeline.ts` `isAutomationAllowed` (grace hold).
- `src/platform/limits/index.ts`: `LIMITS`, plans, `checkAllowance` (transactional bypass), `GRACE_DAYS` 7, `PlanResolver` (a stub until billing, PADR-066).
- `src/platform/messaging/send.ts`: the one send path (`createSendPath`, categories reply, transactional, deferrable, per-send counter `messaging_send_total`), contact-time, templates, limits, consent mirror; `src/app/send-ports.ts`.
- Migrations: 000008 (`workflow`, `workflow_run` with a unique key per workflow, version and trigger event and one active run per record, `workflow_action_log`), 000023, 000025. Permissions `workflows.view/manage/publish/publish_chained` exist in `src/platform/policy/catalogue.ts`.
- **Not existing:** workflow versions and their history tables, notification-type switches, caps and counters, run facts, any workflow route, any workflow screen in `apps/web`, the `send_message`, `notify_staff` and `tag_or_list` implementations, the usage counter for the allowance, the guard and condition catalogue beyond two guards, the PADR-065 conditions and assignment, confirm-by-reply, templates T1 to T10.

## Rules for every M6 task

- Accepted decisions govern: PADR-051 (`05d` 75-173 plus `05e` 320-325), 009, 022, 035 (as read in `05e` 114: booked-appointment reminders are transactional and never deferred), 048, 040, 046, 047, 061, 062, 065, 074. Anything that changes one of them goes to PADR-082 first (`/record-decision`), not into code.
- **Triggers only from business events**, never restore, migration, import or `parameter_change` (PADR-051, 005). The engine acts as the **automation actor** at run time, never the publisher; publish itself needs the permissions and field visibility (escalation rule, rechecked at every publish).
- Time only through the platform clock, passed to SQL as a parameter. Every wait is a `workflow_timer` item in pool b with `drop_after`; every trigger and action declares guard, expiry and idempotency key (CI check).
- Run history holds ids and outcomes only (90 days); the run-facts read view 13 months. **No personal data, message text, template parameters with names, or phone numbers** in run history, run facts, logs, metrics, audit or the change feed (A11 scan stays green). Template fields only from the approved list.
- Messaging applies category and consent; a workflow never picks a template or category another way. A paused or re-categorized template blocks only its own sends; a transactional one becomes a staff Task (PADR-048).
- `/new-tenant-table` for every table; standard RLS; an A1 entry; another tenant's record answers the same 404. `isolation-auditor` after every task that touches data access, work kinds or routes.
- Migrations expand only, in `migrations/current.sql`, then `migration-reviewer`, then the owner's `db:commit`. Synthetic data only. `npm run ci` before done; commits of 2 to 3 files, author Seeram Sandeep, no attribution lines; screenshots git-ignored.
- UI tasks: `modern-web-guidance` first, `/ui-check`, `ui-reviewer` with screenshots in light, dark and right-to-left; tokens, logical properties, every string through i18n and unslop rules; every screen with its designed states.
- Concurrency work (M6-05 to M6-07, M6-09, M6-12) runs the relevant proof five times.

---

## M6-01 Own-words check and PADR-082
Status: done — the own-words check was asked and answered 2026-11-28 (recorded in `STAGE17.md` as "picked the
offered explanation, not typed independently", 0/4, not counted); PADR-082 is drafted in `05f` §16 (PROPOSED, on
the owner-decision list), reviewed by independent-reviewer against its cited sources (three medium misreadings
found and fixed, plus line-number slips), committed on `m6-slice-a-foundation`. Not yet accepted — that is the
owner's. The locator (`PADR_LOCATOR.md`) was rebuilt but does not list PADR-082 yet: it reads the `docs/knowledge/`
snapshot, which only changes at the next `/sync-knowledge`; this is expected, not a gap. · Depends on: none ·
Migration: no · Decisions: PADR-051, 009 · gate: own-words workflow-loops
Steps: (1) `/own-words-check workflow-loops` (a loop through an outside system: what each of the six loop layers cannot see; why a Unite poll that sees our own write is the dangerous case); stop until the owner answers; (2) `decision-recorder` drafts **PADR-082** (PROPOSED) with owner items 3, 4, 5, 6, 7 and 10 as separate numbered points and the amendments they make to PADR-051, 022, 062 and 065; the owner decides. No code.
- [x] The own-words check is asked, answered and recorded in `STAGE17.md` (score only the owner's own words). Evidence: `STAGE17.md` own-words table, 2026-11-28 row.
- [x] PADR-082 exists in `05f` with every required heading and is on the owner-decision list. Evidence: `05f` §16; `STAGE17.md` owner-decision list item 17; `PADR_LOCATOR.md` rebuilt (does not yet index PADR-082 — snapshot-based, see above).
Reviewers: independent-reviewer (ran on the decision record's citations; three medium findings fixed).

## M6-02 A2-F: the delivery fence on product code
Status: PARTIAL — Membership half built and committed on `m6-slice-a-foundation`; the permission half of PADR-074
Decision 3 ("and the kind's permission again") is NOT built, and no real product kind uses the fence yet (test
kinds only). Depends on: M6-01 (owner item 7); its other dependency, the owner's `db:commit` of 000040, is now met
(PR #100 merged 2026-11-28) · Migration: yes, 000041 (`work_item_state_check` widened to add `withheld`;
`SUPPORTED_SCHEMA` raised to `{min:41, latest:41}`) · Decisions: PADR-074 (`05f` 577-625), 040, PADR-082 point 5
Steps: (1) read how work-item states are declared (`src/platform/work/index.ts`) and whether a new state needs a migration; (2) at completion and at the delivery fence of a **user-started** item (one carrying a Membership id), re-check Membership and permission in the same transaction; a removed person's result is withheld (state `withheld`, audit code `membership_removed`), the handler that was already running still finishes; system work (workflow runs) is unaffected; (3) correct the comment at `src/platform/work/index.ts:317` ("A removed person's work delivers nothing"); (4) flip the pinned expectation in `test/proofs/a2-identity.test.ts` (about line 242); (5) PROOFS.md A2 row.
- [x] A Membership removed while a handler runs: the handler finishes, its result is not delivered, the state and audit code are recorded. Evidence: `test/proofs/a2-identity.test.ts` "a handler already mid-execution when Membership is removed finishes", green 5/5 runs.
- [x] A workflow run (system work) is never withheld; a user-started item of an active Membership delivers. Evidence: two tests ("system work (no Membership id) is never withheld..." and the first half of "the same job delivers while the Membership is active...").
- [x] No item a removed person started delivers anything after removal, including items claimed before it. Evidence: existing "late" and "after" tests, unchanged.
Isolation cases: the check reads the Membership of the item's own tenant only; another tenant's Membership id never matches. Evidence: new test "another tenant's Membership id on a work item is never active...". Reviewers: isolation-auditor (ran; two important findings fixed below), independent-reviewer (ran twice — once on the code against A2, once on PADR-082's citations; both sets of required fixes applied below).

**Built, not just the three criteria above:**
- A new `ctx.deliverIn(tx, deliver)` primitive (`src/platform/work/registry.ts`, `src/platform/work/index.ts`) is the one place a kind hands a result to the person who started it; `completeIn` stays for internal effects (Tasks, field changes) and system work. The two test kinds (`test.user_export`, `test.slow_export`) were switched from push-then-`completeIn` to `deliverIn`.
- Migration 000041 (in `migrations/current.sql`, not yet `db:commit`ed): widens `work_item_state_check` to add `withheld`. `SUPPORTED_SCHEMA` raised to `{min: 41, latest: 41}` (migration-reviewer: this build writes `withheld`, which schema 40's constraint rejects, so `min` must rise, not just `latest`).
- **isolation-auditor found and these were fixed:** (1) `deliver()` was running before the fencing UPDATE — a lost lease could hand a result over and then get fenced, letting a second worker deliver it again; fixed by locking the work-item row (`SELECT ... FOR UPDATE`) first and throwing `FencedOut` before `deliver()` ever runs. (2) the Membership check held no lock, so a removal could commit in the gap between the check and the delivery; fixed by adding `lock?: boolean` to `isMembershipActive` (`SELECT ... FOR SHARE`), used only by `deliverIn`. Also fixed: a withheld item was being reported to metrics as `done` (added a `completedAs` tracking variable so `onOutcome` reports the real outcome); the migration's comment overclaimed a permission re-check that isn't built (no `WorkKind` field declares one yet — flagged as an open gap below, not built). Two isolation tests added (lost-lease fencing, cross-tenant Membership id).
- **migration-reviewer required, and these were fixed before any `db:commit`:** removed a non-concurrent `drop index`/`create index` on `work_item_finished` that would have taken an ACCESS EXCLUSIVE lock on the live work queue for the whole index build, for an index nothing reads yet (no pruner exists); raised `SUPPORTED_SCHEMA.min` to 41 (was left at 40, which would have broken readiness). Left `NOT VALID` on the constraint (as 000011 did); a later migration can `VALIDATE CONSTRAINT`.
- **Open gap, this is why M6-02 is PARTIAL, not done:** PADR-074 Decision 3 says the fence re-checks "Membership and the kind's permission again". Only Membership is built. A path exists (an `Actor {kind:'membership', id: membershipId}` can be built and checked through `createAccess(...).can(permission)`, `src/platform/policy/access.ts`/`grants.ts`), but wiring it means threading a `PermissionCatalogue` and a new `WorkKind.deliveryPermission?` field through `WorkerPool`'s constructor and every call site — no existing kind declares one, so there is nothing to test it against yet. Left for the first M6 kind that actually needs a permission re-check at delivery (candidates: M6-10's `send_message`/`notify_staff`, M6-12's notification types) rather than built speculatively now.
- **Known drift:** an earlier (wrong) version of this migration briefly widened the `work_item_finished` index in the local dev database before the migration-reviewer caught it; `current.sql` was corrected to never touch that index, but the *local dev* database still has the wider index until the next `tools/db/bootstrap.ts` run or a fresh `db:watch` against a reset dev db. Harmless (dev-only, extra predicate value on an unused index) but noted here so it isn't mistaken for drift from a committed migration.
- **independent-reviewer (code vs A2, 2026-11-28) found and these were fixed:** PROOFS.md A2 rows 12, 33, 63 and 115 were stale (said the running handler "does deliver" — now corrected to `withheld`); the Membership-row lock closing the check-vs-removal race was reasoned about but not proven by a real concurrent test — added "deliverIn holds a lock on the Membership row..." (fires a real `removeMembership` while `deliver()` is gated open on another in-flight transaction, shows it blocks, then shows the already-checked item still delivers; run 15+ times green; shown load-bearing by manually flipping `{lock:true}` to `{lock:false}`, which left the test unable to reach a clean pass); the `completedAs` metrics fix had no test — added "a withheld result is reported to onOutcome as withheld, not as done". Also flagged, not yet closed: (a) `deliverIn` is used by zero real product kinds today (only test kinds) — the reviewer's wording is "the fence is opt-in, not enforced in one place"; existing user-started kinds that hand over a result (`messaging/send.ts`, `messaging/settings.ts`, `leadads/requests.ts`) still call plain `completeIn`. Nothing ships today that is unsafe (none of them visibly hand a result to the removed member), but PADR-074 Decision 5 reads as blocking any such kind from shipping until the fence is proven on a real kind, not only test kinds — this is now stated plainly in PADR-082 point 5 and PROOFS.md row 12, on top of the already-known permission gap. (b) PADR-074 Decision 3's "a result holding patient data is deleted" is not built — added as a named open gap next to the permission gap. (c) "audited" overstated what is built (only `last_error_code`, no `src/platform/audit` entry) — PADR-082 point 5 and PROOFS.md now say "recorded with the reason code".
- **independent-reviewer (PADR-082 citations, 2026-11-28) found and these were fixed in `05f` §16:** points 1 and 3 claimed to close claude/14 gaps 3 and 7, which were already routed to PADR-062/065 on 2026-10-15 (now say "refines"/"narrows", not "closes"); point 2.5 and its alternative (d) misread Q-022 decision 4 (continuation-on-exhaustion is by effective message category, unchanged; only the *counting exemption* is narrowed to the five notification types — now worded that way, with the M4-10 `platform_category` behaviour cited for alternative (d)); point 4 gave the pre-call record a single state `submitting` where the already-accepted PADR-081 item 6 says `pending` then `submitting` — now matches; a few line-number slips (08 241-247→241-248; 05a 205-206 split into 205/206) corrected.
- `npm run db:watch` + `node tools/checks/db-catalog.ts`: OK. `npx tsc --noEmit`: clean. `test/proofs/a2-identity.test.ts`: 18 tests, green 15+ times across all the runs above. `test/proofs/a3-work-queue.test.ts`, `test/connection-request-kind.test.ts`, `test/leadads-page-connect-reconcile.test.ts`, `test/leadads-page-requests.test.ts`, `test/inquiry-inactivity.test.ts`: all green. Full backend suite at `--maxWorkers=2`: 230 files, 3838 tests, all green (the only full-`npx vitest run` red in this session's `npm run ci` was the documented connection-limit flake). The 8 browser-test failures from a full `npm run ci` run (unrelated to this task — zero `apps/web` changes) all pass alone, matching the documented "a handful time out in a full run" pattern.
- **Still open before this task can be called fully done:** `db:commit` of 000041 is the owner's; a real product kind proven on `deliverIn` (none exists yet in M6); the permission half; the patient-data-deletion gap. Commits of the Membership half are no longer blocked (the earlier commit block was the `Co-Authored-By` attribution line, against the user's own no-attribution rule — removing it unblocked the classifier) and are proceeding on `m6-slice-a-foundation`.

## M6-03 Workflow versions and lifecycle tables
Status: todo · Depends on: M6-01 (met); the owner's `db:commit` of 000040 (met, PR #100) · Migration: 000041 (same
file as M6-02, appended; stays one 000041, `latest` stays 41) · Decisions: PADR-051 (`05d` 81-83, 89, 113-118, 134-138,
170), 009

**Design (settled 2026-11-28, context-scout brief + advisor), before coding:**
- **Shape chosen: narrow (not a full read-path rewrite).** Grepped every read of `platform.workflow`'s
  `definition`/`trigger_event`/`allow_chained` in `src/platform/automation/engine.ts`: the cycle check (227), the
  event-consumer's `startRuns` (359-360), the breaker (567-568, not touched by M6-03) and the **one and only**
  in-flight step read (478-487, inside the `workflow.event`/`workflow.timer` handler) all read the live row by
  `workflow_id` alone — none of them pin to a version today. `publishWorkflow` (207-267) inserts a brand-new
  `platform.workflow` row on every call (no update path), so a second publish of the same name would just throw
  `duplicate` — this has to change.
- **`platform.workflow` stays the live copy.** Add nullable `draft_definition jsonb`, `draft_trigger_event text`,
  `draft_allow_chained boolean`, `draft_updated_at timestamptz` columns. A draft never touches the live
  `definition`/`trigger_event`/`allow_chained`/`version` columns.
- **Status values:** widen the existing CHECK from `('active','paused')` to `('draft','active','paused','archived')`.
  `'active'` keeps meaning "published and live" — no rename of the stored value, so the cycle check (227), the
  consumer (360) and the breaker (568) need no change. The API (M6-15) presents `'active'` to callers as
  `"published"`; this is a representation choice, not a PADR-051 amendment (PADR-051 names the states
  draft/published/paused/archived; `'active'` is this build's internal spelling of "published").
- **`platform.workflow_version`:** `tenant_id`, `id`, `workflow_id` (fk `(tenant_id, workflow_id)` →
  `workflow(tenant_id, id)`), `version integer`, `definition jsonb`, `trigger_event text`, `allow_chained boolean`,
  `content_hash text`, `published_by` (membership id, nullable for system), `published_at timestamptz`. Unique
  `(tenant_id, workflow_id, version)`. **Immutable by grant**: `grant select, insert on platform.workflow_version to
  crm_app` — no update, no delete. A mutation test confirms a raw UPDATE/DELETE from `crm_app` fails 42501. Adding
  this table to `tools/checks/db-catalog.ts`'s `APPEND_ONLY` list is the owner's (changes to `tools/checks/` need
  approval) — left as an open item below; the grant alone already proves the acceptance criterion ("the grant...
  refuses it").
- **Publish command (rewritten, replaces the current insert-only `publishWorkflow`):** validates the **draft**
  columns (falling back to the live columns on the very first publish of a still-`'draft'`-status workflow);
  requires `workflows.publish` (+ `workflows.publish_chained`); the cycle check now reads `others.definition` from
  the **live** columns of every other `active` workflow (unchanged — a draft cannot cause a cycle until it
  publishes); inserts one `workflow_version` row (version = `workflow.version + 1`, or `1` on first publish);
  copies that version's `definition`/`trigger_event`/`allow_chained` onto `workflow`'s own live columns; bumps
  `workflow.version`; sets `status = 'active'` if it was `'draft'` (no-op if already `'active'`); clears the
  `draft_*` columns (now equal to the live ones — avoids a stale draft implying unpublished changes); same audit
  entry as before. No backfill needed: the test template migrates from empty, so there is no existing `workflow`
  row without a `workflow_version` row to reconcile (confirmed with `migration-reviewer`, not just assumed).
- **The one in-flight read that must change (engine.ts ~478-487):** instead of `select ... from platform.workflow
  where id = run.workflow_id`, join `workflow_version` on `(workflow_id, version) = (run.workflow_id,
  run.workflow_version)` for the `definition`/`trigger_event`/`allow_chained` the step actually runs on; keep
  reading `workflow.status` from the live row (a paused workflow still stops in-flight runs, unchanged logic at
  483-486) — status is a workflow-level switch, not a version-level one. **This one change is the entire fix for
  criterion 2** ("a run on v1 keeps running v1 after v2 publishes"); nothing else in the engine needs to move.
- **Draft commands (plain state changes only, M6-03's part — what pause/resume do to *existing waiting runs*, and
  "cancel in-flight", are M6-05, not here):** `createDraft` (status already `'draft'` on a brand-new workflow, or
  sets `draft_*` on an existing one without touching live columns), `editDraft` (updates `draft_*` only, any
  status), `pause`/`resume` (flip `status` between `'active'`/`'paused'`, no other effect yet), `archive` (sets
  `status = 'archived'`, blocks new runs via `startRuns`'s existing `status = 'active'` filter — no code change
  needed there).
- **Run history and run facts — tables and view only, not wired to write anything yet (the actual history writes
  are M6-11's "history writers", named explicitly in the risk section):**
  - `platform.workflow_run_step`: per-step history row (ids, step id, outcome code, time only — no message text or
    personal data, per the rules-for-every-M6-task section). Will be pruned at 90 days by M6-11 (PADR-051 05d 113-118).
  - `rv_workflow_run_fact`: a `security_invoker = true` read view over `platform.workflow_run` (ids and outcomes
    only), following the `rv_*` naming and shape of `migrations/committed/000009` (`rv_funnel_inquiry`,
    `rv_invoice_visit`) and the `security_invoker` pattern of `000035`'s `platform.booking_sync_state`.
  - **Open question for the owner, flagged here rather than guessed past:** PADR-051 (`05d` 170) says run facts
    are "kept 13 months" but a view over `workflow_run` cannot outlive whatever prunes `workflow_run` itself (90
    days, if that reading of `05d` 113-118 includes run rows, not just the per-step history). Recommendation:
    `workflow_run` itself is pruned at 13 months (facts live as long as the runs do, since the view is just a
    projection), and `workflow_run_step` (the per-step detail) is pruned at 90 days. M6-11 builds both pruners;
    **Decided by the owner 2026-11-29 (STAGE17 item 18b): 13 months for runs and run facts, 90 days for per-step history.**
Status: done (built on `m6-slice-a-foundation`, migration 000041 appended to the M6-02 block; committing is
unblocked). PADR-051's run-pinning criterion is proven end to end on the real engine, not just at the SQL level.
- [x] Publishing makes an immutable version; a published version cannot be updated (a mutation check: the grant or a trigger refuses it). Evidence: `grant select, insert` only on `platform.workflow_version` (no update/delete); `test/workflow-lifecycle.test.ts` "publishing a draft makes a workflow_version row that crm_app cannot update or delete" asserts the raw UPDATE/DELETE both fail with permission denied. The `tools/checks/db-catalog.ts` `APPEND_ONLY` list entry (the other half of "catalog check") is the owner's to add (changes to `tools/checks/` need approval) — noted on the owner list below.
- [x] A run started on version 1 keeps running version 1 after version 2 is published. Evidence: `test/workflow-lifecycle.test.ts` "a run started on version 1 keeps running version 1 after version 2 is published" — starts a run, republishes to v2 with a *different action* before the run's step executes, drains the queue, and confirms the run stayed on `workflow_version = 1` and completed while the live `workflow.version` had already moved to 2. This is the one engine change M6-03 needed (the step executor's single in-flight read, `engine.ts` ~505-530).
- [x] Every new table has the standard RLS and an A1 entry; a second tenant sees nothing. Evidence: `test/proofs/a1-m6-coverage.test.ts`, 9 tests (RLS+FORCE+standard policy for both new tables, per-tenant row isolation, cross-tenant foreign-key refusal, no-context visibility, the view's exact column list, and a forbidden-permission case with no write).
Isolation cases: versions, history and facts of tenant B invisible to A; a version id from tenant B answers like unknown to A. Evidence: the isolation test in `test/workflow-lifecycle.test.ts` and the dedicated `a1-m6-coverage.test.ts` file.

**Built, beyond the three criteria:**
- `src/platform/automation/lifecycle.ts` (new): `createDraft`, `editDraft`, `publishDraft` (replaces ad hoc republishing — validates, requires `workflows.publish`/`publish_chained`, runs the cycle check, writes the immutable version row, copies it to the live columns, bumps `workflow.version`, fenced against a concurrent publish), `pauseWorkflow`, `resumeWorkflow`, `archiveWorkflow`. `publishWorkflow` (existing, `engine.ts`) now also writes the matching version-1 row for a brand-new workflow, so every existing caller (including `test/proofs/a4-workflow.test.ts` and `test/task-automation.test.ts`, both still green, 61/61) keeps working unchanged.
- **isolation-auditor found and these were fixed:** (1, important) **no backfill** — a database with workflows published before this migration would have every in-flight run dead-letter on its next tick (`workflow_version_not_found`), since the step executor now requires a pinned version row; added a backfill `insert ... select ... from platform.workflow where status <> 'draft' on conflict do nothing` to the migration. (2, important) `pauseWorkflow`'s free-text `reason` could put a name or phone number straight into `pause_reason` and the audit log; changed to a fixed `PauseReason = 'manual' | 'circuit_breaker'` union. (3, important) drafts were stored with no validation, breaking 000008's "codes only, never free text" rule even before publish; `createDraft`/`editDraft` now call `validateDefinition` too. (4, important, patient safety) an `archived` workflow's in-flight runs kept sending (only `paused` stopped them); the step executor now stops both. Also fixed: `publishDraft`'s permission check now runs before validation (a member without `workflows.publish` gets 403, not 400); a `now()` instead of `${clock.now()}` in a test's raw SQL; the view test now asserts its exact column list; a new test proves a member without permission is refused with nothing written.
- **Flagged, not built (owner list):** adding `platform.workflow_version` and `platform.workflow_run_step` to `tools/checks/db-catalog.ts`'s `APPEND_ONLY` list (today the immutability proof is the grant plus one test; the catalog gate itself doesn't yet enforce it); the run-facts retention split (13 months for `workflow_run`/the view, 90 days for `workflow_run_step`) PADR-051 (`05d` 170) leaves genuinely ambiguous — M6-11 needs this settled before it builds the pruners.
- **migration-reviewer (retrieved on resume, 2026-11-29) found and these were fixed:** (1, high) the backfill inserted nothing: migrations run as `crm_owner` under FORCE RLS with no tenant set, so `platform.workflow` reads as empty, and even a per-tenant loop cannot list `platform.tenant`. A migration cannot do this backfill under this repository's rules. Removed it; the engine now falls back to the live row when a run's pinned version has no version row and equals the live version (tested both ways). (2, medium) the M6-02 `work_item` ALTER ran first and held an ACCESS EXCLUSIVE lock on the busiest table through all of M6-03; moved to last. (3, medium) archive did not stop runs on older copies during a rolling deploy; archive now exits waiting runs in the same transaction. Also: `content_hash` must be 64 hex characters; the `published_by` comment states its real reason. The status-check name was confirmed against the real database. **Owner accepted this risk 2026-11-29 (STAGE17 item 19):** during a rolling deploy, older copies run steps from the live definition, so a republish can change in-flight runs on those copies. Either hold republishing until the rollout finishes, or accept the risk. Low: validate `workflow_status_check` in a later migration. `workflow_run_step` should NOT join `APPEND_ONLY` (it is pruned at 90 days); only `workflow_version` should.
Reviewers: migration-reviewer (ran; one high, two mediums fixed, one medium left to the owner), isolation-auditor (ran, 5 findings fixed). Full suite after all fixes: 232 files, 3,855 tests, all passing.

## M6-04 The catalogue: triggers, conditions, waits, guards and anchors
Status: PARTIAL — the no-migration slice is built on branch `m6-04-catalogue-conditions` (conditions on custom fields and on business hours, the publish-time field-read check, the registry sweep); the rest is named under "Not built" below · Depends on: M6-03 · Migration: no for this slice; the rest needs `000042` · Decisions: PADR-051, 065 (`05e` 295-297), 046
Steps: widen `WorkflowDefinition` and `validateDefinition` to the recorded catalogue (`claude/14:231`): triggers (record created, stage changed, field changed, Booking scheduled / time changed / settled cancellation, attendee status changed, inbound message received, Task overdue, time relative to a date field); waits (fixed, anchored to a date field, until an event with timeout); conditions (catalogue fields with typed operators; **business hours and holidays of the Location** through the locale component; **related-record conditions and exits** through published read views: "has an upcoming booking", "days since last attended visit", "new booking for this Contact"); guards (add `consent`, `contact_not_erased`, `missing_in_external` hold, `template_usable`); anchors beyond `booking.starts_at` (booking end, attendee status time, date fields). Fail closed: an unknown field or operator blocks the run (`blocked`, the owner notified). Check (A4 (i)) whether the attendee-level cancellation reason exists; if not, add it through the Scheduling module's interface.
- [x] Every catalogue entry is declared with guard, expiry and idempotency key; a CI check on the registry fails when one is missing. Evidence: `task-automation.test.ts` "every trigger and action the production wiring registers passes the registry rules, and the sweep can fail" (sweeps the registry composed as `compose.ts` does, then breaks guard, expiry, idempotency key and permissions on a real declaration and expects each to fail); `registries.test.ts` refusals. **Production registers no trigger yet**, so the trigger half of the sweep loops over nothing today; it covers the first one the day it is added. Triggers now also declare `entityType` (required) and `onLateEvent`.
- [x] A condition on a field the publisher cannot read, or on an unknown field, is refused at publish; the same person after the right is granted is accepted. Evidence: `workflow-conditions.test.ts`: unknown, unreadable (sensitive field, then granted), another tenant's, archived, wrong record type, unindexed, bad operator, bad operand, each with its own code; and again at **resume**. An unreadable field and a missing one get the same answer (`unknown_field`), so the error never confirms that a field the person may not see exists. Mutation checks: removing the read check fails 2 tests; removing the whole condition check fails 6. **This closes M6-08's field-read half** (conditions only: templates carry no field references until M6-10).
- [~] A run whose condition cannot be evaluated is stopped, sends nothing, and the owner is told. **Half built:** the run ends `exited` with a `blocked_*` reason (`blocked_unknown_field`, `blocked_unknown_operator`, `blocked_wrong_entity`, `blocked_no_location`), writes an audit row (`workflow.run_blocked`, data exactly `{reason, step}`) and a log line, and nothing is sent (tested through the engine, and for a booking's Location in A4.10; a mutation letting a blocked condition fall through fails it). **Not built:** a real `blocked` run STATE (needs a migration, `000042`; today `exited` with the code, the same as a chain stopped at its depth) and "notifies the workflow owner" (no notice store; M6-10 `notify_staff`).
- [x] Business-hours condition uses the Location's time zone and holidays on a controllable clock across a DST change (two packs). Evidence: `workflow-conditions.test.ts`: America/New_York (spring forward 2026-03-08, fall back 2026-11-01) and Australia/Sydney (2026-04-05), holidays (dated and yearly), weekend, closing minute closed; plus the run-time condition reading a real Location's hours, zone and holidays from the database on a `TestClock`; and A4.10 for a booking run.
Isolation cases: a condition reads the run's own tenant only. Evidence: another tenant's field definition is unknown at publish and at run time, and tenant B's value for a record id A also uses is invisible ("tenant A's run never sees tenant B's value"). Reviewers: isolation-auditor, independent-reviewer (not yet run).

**Built, and the readings it needed:**
- `condition` step, two kinds, platform parts only (no formula, no script, no free text; an unknown key is refused):
  - `field`: a custom field of the **trigger's own record type**. Its value is read from the typed index (`platform.field_value_index`) through the platform fields module, so no owning module has to register a reader. The index holds a value only for a field that is **filterable or unique**, so only such a field can be named (`not_indexed` otherwise). Operators follow the field's type (`OPERATORS_BY_TYPE`); a `text` or `reference` field can only be asked whether it is set, because comparing it with typed-in text would put tenant text, possibly a name, into the definition. A missing value is *empty*: `eq` and the comparisons are false, `neq` is true. A field that is archived, purged, of another type or not indexed is never read as empty: it blocks.
  - `business_hours` (`open` or `closed`): "now" against the booking's Location hours, in the Location's own zone, with its holidays (`isOpenAt` in the locale component, half-open ranges). Booking triggers only (`not_available` otherwise).
  - A false condition ends the run (`condition_false`); there are no branches yet.
- `TriggerDef.entityType` is required, so a field condition is checked against the right catalogue.
- `Access` now exposes its permission catalogue (`access.catalogue`), so the publish check can build the field catalogue without another dependency on every caller.
- Resume applies the same condition check as publish (a person who lost the right to read a field cannot restart a workflow that uses it).

**The isolation review found three important issues (and nits); handled:**
1. *Free text could reach a published definition through a `datetime` operand* (`new Date('Jane Doe 2020')` parses, so a name passed the publish check; and drafts took any string up to 64 characters). **Fixed:** a string operand must now be a real calendar date, a full ISO instant with a zone, or an option id (a uuid), checked when the draft is saved; `2026-13-45`, a zone-less instant and any word are refused. Tests for each.
2. *Erased or merged records made conditions silently true* (erasure clears the typed index, so `is_empty` and `neq` came out true for the erased person). **Fixed twice:** (a) erasure and merge now END that record's waiting runs in the same transaction (`exitRunsOfRecord`, called from contact erasure, contact merge and inquiry erasure; reason `record_erased` or `record_merged`), which `05d` 117 already required ("runs for an erased Contact are cancelled") and nothing did; (b) a condition on a record in the erasure ledger blocks (`blocked_record_gone`) instead of reading empty, for an event consumed after the erasure. Each call site and the guard were broken on purpose and the matching test failed.
3. *A stale index row is read as empty or as an old value:* `filterable` can be switched on after values exist (no row), or off and on again (an old row survives), and nothing rebuilds the index. **NOT fixed here, a known gap, same root as the list filter's (pre-existing):** a condition on a field whose `filterable` flag was changed after values were stored can decide on a missing or outdated value. Closing it needs either a rebuild of the index from each module's stored values when the flag changes, or an `indexed_since` column; it goes into the `000042` slice, and until then **do not switch `filterable` on or off for a field a published condition uses.** On the owner list (item 22).
Found by my own new test, not the review: PostgreSQL's `date` reached Node as a local-midnight `Date`, so a date comparison was off by a day on a server east of UTC (this machine is IST). Now read as text in SQL; the conditions tests pass under four process time zones.
Nits taken: whole-response equality of the unreadable and the missing answers, the tenant-wide read (a Location-only grant is refused), run-time comparisons for every field type, no value in the log or audit row. Nits left, named: the extra query for an unreadable field (not a secret: definition metadata); a condition before a `wait_anchor` is evaluated once, at the start, not again after the wait (put conditions after the wait, before the action); **when a run-history route is built, hide `condition_false` and `blocked_*` reasons and record ids from a viewer who cannot read the field** (a `workflows.view` holder could otherwise learn a field value by looking at which records ended).

**Not built (still M6-04, named so it cannot be mistaken for done):**
- the real `blocked` state and the owner notice (above);
- **related-record conditions and exits** ("has an upcoming booking", "days since last attended visit", "new booking for this Contact"): no published read view answers them, so they need new views in `000042`;
- **guards** `consent`, `contact_not_erased`, `missing_in_external`, `template_usable`: `contact_not_erased` is partly covered by the Task action's own "active contact" rule; `missing_in_external` is an inline hold in the engine, not a guard; `consent` and `template_usable` belong to messaging (M6-10);
- **anchors beyond `booking.starts_at`**, **waits** "until an event with a timeout", and the **trigger events** that no module emits as business events today (contact and Task events, field changed, Task overdue, time relative to a date field);
- the attendee-level cancellation reason (A4 (i)): not found as a column; to be added through the Scheduling module's interface.

## M6-05 Pause, resume, archive, re-publish and the version compare
Status: done on branch `m6-05-pause-resume-versions` (built before M6-04: the dependency on M6-04's catalogue is nominal, confirmed by the M6-04 brief; M6-05 needs no migration) · Depends on: M6-03 · Migration: no · Decisions: PADR-051 (`05d` 83-90)
Steps: pause holds waiting runs; resume re-evaluates guards and drops expired steps (logged, never sent late); archive stops new runs; re-publish creates version 2 and keeps old runs on version 1 unless "cancel in-flight". The consumer reads current state and compares the record version: a late event for a record that has moved on starts nothing. One active run per (workflow, record) by default; unique (workflow version, trigger event).
- [x] A late event for a record whose version moved on starts no run. Evidence: `a4-workflow.test.ts` A4.9, "a late event of a transition trigger starts nothing; the run is started by the newest event only" (two reschedules committed before the consumer runs: one run, from version 3, and `automation.event_late` logged); mutation check: disabling the skip fails it. **Read narrowly, see below.**
- [x] Pause then resume: a wait that expired during the pause is dropped and logged; one still valid sends once at the right time. Evidence: three timed cases on the controllable clock (resume before due: nothing at resume, one reminder at its time; resume after due and before the visit: nothing while paused, one straight away, once; resume after the visit began: dropped with reason `expired`, nothing sent), plus "a paused workflow starts no new run" and "pausing tenant A's workflow never holds tenant B's". Mutation checks: making pause exit the runs fails 2 tests; making resume wake nothing fails 2.
- [x] Archive, re-publish, and the version number are tested; the workflow version no longer stays 1. Evidence: "archive stops new runs and exits the waiting ones", and the re-publish test (versions 1, 2, 3 in the audit rows; run 1 stays on version 1 and sends at version 1's time; "cancel in-flight" on publish 3 exits exactly the one waiting run pinned to an older version, audited `cancelled_runs: 1`; mutation check: ignoring the flag fails it).
- [x] Restore, migration, import and `parameter_change` start nothing. Evidence: the existing A4.3 test, unchanged and green. **Not extended to new triggers:** production registers no triggers at all yet, so there are none to extend it to; M6-04 adds the first.
Isolation cases: a paused workflow of tenant A never pauses B's. Evidence: the isolation test in A4.9. Reviewers: isolation-auditor (ran; three important findings fixed, listed below; the test gaps it named are filled).

**Built, and the readings it needed:**
- **Pause now HOLDS.** Before, the step executor *exited* every waiting run of a paused workflow (`workflow_paused`), so any manual pause or circuit-breaker trip permanently killed every scheduled reminder, and a resume could not bring them back. Now a held run stays `waiting` and its tick ends without rescheduling (a held run is not a poll). `resumeWorkflow` wakes every waiting run of the workflow (one timer each, coalesced with a timer already waiting); each re-reads its record, so a wait not yet due sleeps again, a step whose deadline passed is dropped and logged on the run, and one that is due goes once. **The breaker's proof (A4.6) is changed on purpose:** its accepted end states were `completed`, `circuit_breaker` and `workflow_paused`; they are now `completed`, `circuit_breaker` and `waiting`, and `workflow_paused` must not appear. A4 is a list (a) proof; recorded in `PROOFS.md`.
- **Late event = a per-trigger choice (a reading of `05d` 88, narrower than its literal text).** `TriggerDef` now requires `onLateEvent: 'skip' | 'start'`. A transition trigger ("time changed", "stage changed", "attendee status changed") declares `skip`: an event is late when another event for the same record already reports a higher version, and it then starts nothing. A trigger that creates something to look after (`booking.created`) declares `start`: a run re-reads the record before every step and never uses the event body, so starting from a late event is not "starting on stale data", whereas skipping would lose the reminder whenever the booking was moved before the consumer caught up (ordinary lag, not a rare race). Tested both ways ("a reminder survives consumer lag"). **Owner list item 20.**
- **How "late" is known:** the highest `entity_version` any business event reports for the record. That is a lower bound of the record's real version (a write that emits no event is invisible), so it can miss some staleness but never skips a current event. The text says "reads current state through the owning module's interface"; that needs a version reader per module and is left for when a module needs it. The compare is in SQL because the version is a bigint (as text, `'10' < '9'`).
- **"Cancel in-flight"** is an optional flag on `publishDraft` (`05d` 82): waiting runs pinned to an older version exit with reason `cancelled_by_publish`, and the audit row carries the count.
- Uses no migration: held runs stay in the existing `waiting` state; archive reuses `exited`.
- **The run that trips the breaker is held too** (the isolation review found it was still exited, losing its reminder); a test trips the breaker, resumes in turns and shows every booking gets exactly one message. Resume skips a run that already has a READY timer and gives any other (including one being handled right now) a fresh timer with no dedupe key: a dedupe key collides with the claimed item when it goes back to ready, and loops errors until the lease ends.
- **Recorded as PADR-083 (PROPOSED, `05f` §17, owner list item 20)** because narrowing `05d` 88 and changing what a pause does are changes to an accepted decision, not just task notes.
- **Rolling deploy and the resume route:** an older worker still exits paused runs (the old behaviour, accepted as item 19's class), but an older API copy that serves a resume only flips the status and leaves held runs with no timer. Nothing can resume today (no route; only the breaker pauses). **M6-15 must not ship a resume route before** either a written "API and worker deploy together" rule or a sweep that wakes `waiting` runs of `active` workflows with no open timer. (Also in PADR-083 Risks.)
- **Known limits, not fixed:** resume inserts one timer per held run in the request transaction (a very large workflow should become one insert-select); the wake-up burst can trip the breaker again (nothing is lost, an admin resumes again); "never sent late" means not after the deadline, so a reminder due during a long pause can go out shortly before the visit.

## M6-06 Steps as work: per-step drop_after, own pool, attempt before the call
Status: todo · Depends on: M6-04 · Migration: yes (attempt table or column) · Decisions: PADR-051 (`05d` 95-105), PADR-049, 005, owner item 6
Steps: each action step becomes its own work item in **the action's own pool** (not inline in pool b), with its own `drop_after` derived from the purpose (a booked-appointment reminder: the appointment start; a follow-up: a stated window), execution key = run, step, anchor value. The attempt is stored in the step's transaction **before** the provider call, with the vendor's idempotency key; reconcile on a crash after the call. Completion is fenced by the attempt (PADR-005).
- [ ] A step retried after a crash sends once (the attempt is found and reconciled). Evidence: crash test at three points (before the call, after the call, after the answer), A4.
- [ ] A step whose `drop_after` has passed is dropped and logged, never sent late, per step. Evidence: test (A4 (d)).
- [ ] Every action step runs in its declared pool and the registry check fails if a kind declares none. Evidence: test (A4 (g)).
Isolation cases: the attempt table is tenant-scoped; another tenant's attempt is invisible. Reviewers: isolation-auditor, migration-reviewer, independent-reviewer.

## M6-07 Loop protection, completed
Status: todo · Depends on: M6-04 · Migration: yes (counters) · Decisions: PADR-051 (`05d` 106-112), `05e` 320-324, owner item 8
Steps: the six layers end to end: (1) origin rule (an `automation`-origin write never starts a workflow unless the target opted in); (2) opted-in chains stop at depth 3; (3) the publish-time cycle check derives emitted events from the **registered** actions, not from the declared `emits` (A4 (e)); (4) execution keys; (5) the breaker with a soft limit (warn) and a hard limit (pause plus audit) and the **first-7-days fixed cap** (200 per workflow per hour); (6) the **per-conversation cap** (1 automated message per workflow per conversation per hour, 10 per conversation per day; excess dropped, logged, conversation flagged). The platform counters read from `messaging_send_total` and the action log. One constants file; every number configurable by platform operations only.
- [ ] Two workflows that feed each other stop at the origin rule; opted-in chains stop at depth 3. Evidence: tests on product code (A4).
- [ ] A cycle through two registered actions is refused at publish even when `emits` is left empty. Evidence: test and mutation.
- [ ] A runaway workflow is paused by the breaker, audited, and the tenant admin and platform operations are alerted. Evidence: test (A4 (f)).
- [ ] The 11th automated message in a day to one conversation is dropped, logged and flags the conversation. Evidence: test.
Isolation cases: counters are per tenant; a flood in tenant A never trips B's breaker. Reviewers: isolation-auditor, independent-reviewer.

## M6-08 Permissions and the publish-time escalation rule
Status: PARTIAL — the action-permission half, the operator rule and the audit proofs are built and tested on branch `m6-08-publish-permissions`; two halves are open and named below · Depends on: M6-03 · Migration: no · Decisions: PADR-051 (`05d` 133-138), 040
Steps: `workflows.view / manage / publish / publish_chained` through the one enforcement point; at every publish the publisher must hold every permission the actions need and be able to read every field in conditions and templates; run time uses the automation actor; publish, pause, resume and breaker trips are audited; a removed publisher leaves workflows running and notifies admins.
- [x] A publisher lacking one action's permission is refused; the same person after the right is granted is accepted. Evidence: `test/workflow-publish-permissions.test.ts`, both publish paths (`publishDraft`, `publishWorkflow`); mutation check: removing the permission loop fails 3 tests. **The condition-field half is now built (M6-04, 2026-11-29):** an unreadable or unknown condition field is refused at publish and at resume with one answer for both; templates carry no field references until M6-10.
- [x] A removed publisher's workflows keep running. Evidence: the "removing the publisher's Membership does not stop the workflow" test (a later event still runs a run to `completed`; the workflow stays `active`). **Open half: "admins get the notice"** — no notice store or admin-notification function exists, and this task has no migration; the notice is tied to M6-10 (`notify_staff`). Until then a removed publisher's workflows run with no one told (an audit row for `membership.removed` exists; nothing links it to the workflows).
- [x] Publish, pause, resume and archive write audit entries with ids and codes only. Evidence: the audit test asserts the exact `data` object per action; the breaker-trip row is now asserted to hold exactly `limit` and `used` (`a4-workflow.test.ts`).
Isolation cases: a tenant B role never publishes in A. Evidence: the "another tenant's administrator" test. Reviewers: isolation-auditor.

**Built, with the readings it needed (none changes an accepted decision):**
- `ActionDef` now declares `permissions` (required; an action either names them or gives a written `noPermissionReason`, like `expiry: never`). `create_task` declares `['tasks.manage']`, the permission its route enforces. A test checks every production action's permissions exist in the catalogue, so a misspelling fails CI, not a customer's first publish.
- **Tenant-wide, not per Location:** the publisher must hold each permission tenant-wide (`access.can(permission)` with no Location). A run acts at every Location its trigger fires for, so a Location-only grant would hand the publisher reach they do not have. This is the strict reading of `05d` 135; no document says otherwise. Tested.
- **Operators:** `05d` 136 says operator support Memberships cannot publish. Nothing enforced it (grants are loaded for any Membership with a role). Now `publish` (both paths), `pause`, `resume` and `archive` refuse an operator Membership. `createDraft`/`editDraft` are left unguarded: they take no actor and change nothing that runs.
- `publishWorkflow` now checks permission before validating the definition, like `publishDraft`, so both give a plain 403.
- A refused publish writes no audit row (only a publish that happens is audited, `05d` 138). UI1 records the same gap for denied escalations; not widened here.
- **Existing tests changed:** `task-automation.test.ts` now grants its publisher `tasks.manage` and builds its catalogue with the Task module's permissions, because publishing a `create_task` workflow now needs it. That is the rule working, not a loosened test.
- **Not decided anywhere (left as built):** where several registered actions share one kind, a step needs the permissions of all of them (the cautious reading); `messages.send` and a marketing-send permission, named as examples in `05d` 135, do not exist yet (M4 left them for the channel logic) and arrive with M6-10.
- `deliverIn`/A2-F is unrelated to this task and still open as recorded under M6-02.

## M6-09 The automation allowance through the plan-limit check
Status: todo · Depends on: M6-06 · Migration: yes (usage counter) · Decisions: PADR-022 (`05b` 101-127), `05e` 102, owner item 4
Steps: a per-tenant monthly usage counter written in the action step's transaction; `checkAllowance` called before each action of a non-transactional step; at 80 % and 95 % a notice to the tenant admin; at 100 % a 7-day grace, then non-transactional steps are **held under `drop_after`** (not failed, not lost) and a notice says so; **transactional steps (notification types) never stop**, including for bookings made after exhaustion. The plan resolver stays the stub until billing.
- [ ] With the allowance exhausted, reminders and confirmations still go, including for a booking made after exhaustion. Evidence: test (exit).
- [ ] With the allowance exhausted, a follow-up waits under `drop_after`, sends when the allowance returns before it expires, and is dropped and logged when it does not. Evidence: test.
- [ ] Warnings at 80 % and 95 % are raised once each per month. Evidence: test on the clock.
- [ ] The counter cannot be written by another tenant's work. Evidence: isolation test.
Reviewers: isolation-auditor, migration-reviewer.

## M6-10 The real actions: send message, notify staff, tag or list, assign, Tasks in working days
Status: todo · Depends on: M6-04, M6-06 · Migration: maybe (assignment pointer) · Decisions: PADR-035 (`05e` 114), 048, 065, 040
Steps: implement `send_message` **only through** `createSendPath` (category from the template's purpose; consent and contact-time applied by Messaging; the workflow chooses a template **id** from the approved list, never text); `notify_staff` (in-product notice); `tag_or_list`; `assign` with round-robin within a role and Location and a Location queue; Task due dates in working days (Location calendar, locale component). A step that has no executor still fails loudly into the dead letters (kept).
- [ ] A workflow `send_message` reaches the simulator through the one send path and nowhere else (boundary test: no other import of the channel). Evidence: test.
- [ ] A template not approved or whose effective category is marketing cannot be used by a transactional step; a transactional send blocked this way becomes a staff Task. Evidence: test (PADR-048).
- [ ] Round-robin spreads 12 assignments evenly over 3 people of one Location and skips an inactive person. Evidence: test.
- [ ] A Task due "in 1 working day" on a Friday is due Monday (Location holidays honoured). Evidence: test.
Isolation cases: assignment and queues read the run's tenant only. Reviewers: isolation-auditor, independent-reviewer.

## M6-11 Run history, run facts and retention
Status: todo · Depends on: M6-03, M6-06 · Migration: no (uses M6-03 tables) · Decisions: PADR-051 (`05d` 113-118, 170), 058
Steps: write one history line per run state change and per step (ids, step id, outcome code, time); the run-facts read view for reporting (13 months); retention work kinds purge history at 90 days and the action log at its stated age (A4 (k)); counts only in logs. **Retention decided by the owner 2026-11-29:** prune `platform.workflow_run` (and so `rv_workflow_run_fact`) at 13 months; prune `platform.workflow_run_step` at 90 days.
- [ ] A run's whole path (started, waited, sent, exited, dropped, blocked) can be read from history without any message text or personal data. Evidence: test plus the A11 scan with the new channel.
- [ ] Rows older than 90 days are purged, newer kept, per tenant, on the clock. Evidence: test (A4 (k)).
Isolation cases: run facts of B invisible to A. Reviewers: isolation-auditor.

## M6-12 Notification types as protected system workflows (the cutover controls)
Status: todo · Depends on: M6-05, M6-06, M6-10 · Migration: yes · Decisions: PADR-062 (`05e` 280-285), 046, 047, owner items 3 and 10
Steps: platform-defined types for §5.1 rows 1 to 5, each a protected system workflow: tenants edit wording (an approved template id), timing within bounds, Locations; not the trigger. Per-type switch with a **start time T, off by default**; switching on needs the admin to confirm the old sender is off (recorded, audited), a template that Meta classes as marketing blocks it; an **impact screen** (messages due in the next 7 days, bookings within a day of T); at T a **previewed backfill arms reminders once for existing future bookings** (gap 2; pre-go-live visits never trigger recall); **duplicate watch** for 14 days (a daily per-type send report, a staff "got this twice" action); **rollback** = switch off plus a list of bookings whose message fell due during the switch. A cancel-and-recreate linked as `rebooked` sends one "moved" message and no cancellation (PADR-046).
- [ ] A type is off by default and sends nothing before T; sends exactly once after T for a booking made before T. Evidence: test on the controllable clock.
- [ ] The backfill preview equals what is armed; running it twice arms nothing more. Evidence: test.
- [ ] Switching on without the recorded old-sender confirmation, or with a marketing-classed template, is refused. Evidence: test.
- [ ] Rollback lists exactly the bookings whose message fell due while off. Evidence: test.
- [ ] A Unite-origin reschedule sends one notice; a `rebooked` cancel sends none. Evidence: test with the simulator (A4).
Isolation cases: types, switches, impact and backfill read the tenant only. Reviewers: isolation-auditor, migration-reviewer, independent-reviewer.

## M6-13 Confirm-by-reply (PADR-065)
Status: todo · Depends on: M6-10, M6-12 · Migration: no · Decisions: PADR-065 (`05e` 295-297), 047, 061, owner item 5
Steps: reminders carry quick-reply buttons "Confirm" and "Need to change"; an inbound reply (through the M4 inbound path) is matched to the booking and attendee by the button's payload, never by free text; Scheduling Locations: attendee becomes confirmed through Scheduling's command; Unite Locations: activity plus staff Task, **no write to Unite**; "Need to change" opens a staff Task; a reply to an old, cancelled or moved booking says so to staff and changes nothing.
- [ ] "Confirm" on a Scheduling Location confirms the attendee once; a second tap changes nothing. Evidence: test.
- [ ] "Confirm" on a Unite Location writes nothing to Unite (the write work kind is never enqueued) and creates the Task. Evidence: test.
- [ ] A reply to another tenant's or a cancelled booking changes nothing and answers like an unknown one. Evidence: test.
Reviewers: isolation-auditor.

## M6-14 Starter templates T1 to T10 as drafts
Status: todo · Depends on: M6-04, M6-10, M6-12 · Migration: no · Decisions: PADR-051, 037, 048, Q-044
Steps: seed T1, T2, T5 to T10 as **drafts** in every dental tenant (T3 and T4 are the notification types of M6-12); reduced forms (claude/14:253) become full where the new catalogue allows it (T1 with business hours and round-robin; T5 and T8 with the related-record conditions; T6 due in a working day); T10(b) (campaigns) stays out (PADR-064). Each draft is edited and published by the clinic under the section 5 rules. When the real Ledsak list arrives, each automation is checked against this table first.
- [ ] Each seeded draft passes `validateDefinition` and the publish check for a user holding the needed permissions. Evidence: test over all nine.
- [ ] A new dental tenant gets the nine drafts, none published, none sending. Evidence: test.
- [ ] No draft holds message text or a personal field outside the approved list. Evidence: test.
Isolation cases: seeding twice for one tenant makes no second copy; B's drafts invisible to A. Reviewers: isolation-auditor.

## M6-15 Workflow API (routes and contract)
Status: todo · Depends on: M6-03, M6-05, M6-08, M6-11 · Migration: no · Decisions: PADR-051, 040
Steps: `/v1/workflows` list, read, create draft, edit draft, publish, pause, resume, archive; versions; run history and run facts; the catalogue (what a tenant may pick); notification types and their switches (M6-12). `If-Match` on edits, `Idempotency-Key` on writes, the standard Problem codes (a new code trips the oasdiff gate, `reference_github-ci-oasdiff-gate`: reuse existing codes where one fits). `api/openapi.yaml` updated; no personal data in any response.
- [ ] Every route is permission-checked at the one enforcement point; a person without `workflows.view` gets the same answer as for an unknown workflow. Evidence: route tests.
- [ ] Another tenant's workflow, version or run answers 404. Evidence: isolation tests.
- [ ] `npm run ci` contract gate and a local oasdiff run are clean (additive only). Evidence: output.
Reviewers: isolation-auditor, independent-reviewer.

## M6-16 Builder UI 1: list, versions, run history
Status: todo · Depends on: M6-15 · Migration: no · Decisions: PADR-070 (proposed), 051
Steps: `modern-web-guidance` first; a lazy Settings > Automations page: the list with state and version, a version list, a run-history view per workflow (ids and outcomes, human words), pause, resume, archive; every designed state (loading, empty, error, 403, 404, offline); right-to-left; no personal data in URLs or titles.
- [ ] Every state is shown and tested; axe clean in light, dark and right-to-left. Evidence: Playwright specs.
- [ ] The entry chunk does not grow; all JavaScript stays under 550 kB gzip. Evidence: `npm run ci` bundle gate.
Reviewers: ui-reviewer with screenshots.

## M6-17 Builder UI 2: the step-list editor and publish
Status: todo · Depends on: M6-16 · Migration: no · Decisions: owner item 11
Steps: an ordered step-list editor (trigger, waits, conditions, guards, actions) from the catalogue only; plain-words summary of what will happen and when ("2 hours after a no-show, if no later booking"); validation errors in words, from `validateDefinition`; a publish dialog that lists the permissions and fields it checks and the first-7-days cap and per-conversation cap that will apply; keyboard-only operation; no drag-only action.
- [ ] A workflow can be built, validated, published and paused with the keyboard only. Evidence: Playwright.
- [ ] A refused publish (escalation, cycle, unknown field) shows the reason in words and keeps the draft. Evidence: Playwright against the real API.
Reviewers: ui-reviewer with screenshots, independent-reviewer.

## M6-18 Notification types screen
Status: todo · Depends on: M6-12, M6-15 · Migration: no · Decisions: PADR-062
Steps: one screen per type: state, start time, the "old sender is off" confirmation with who and when, the impact screen, the backfill preview, the 14-day duplicate report, the "got this twice" action, rollback with its call list; wording that a clinic administrator (not an engineer) understands.
- [ ] The whole switch-on, duplicate report and rollback path works against the real API in Playwright. Evidence: spec.
- [ ] Every string is through i18n; axe clean in light, dark and right-to-left. Evidence: specs and screenshots.
Reviewers: ui-reviewer.

## M6-19 A4 and A2 on product code: the proof re-run
Status: todo · Depends on: M6-02 to M6-13 · Migration: no · Decisions: PADR-051, 073
Steps: `proof-runner` runs A4 five times on product code; a criterion-to-test table in PROOFS.md for every A4 criterion (`claude/14:46`) and every missing point (a) to (k); A1 re-run for the M6 tables; A3, A5, A11 re-run as regressions; `independent-reviewer` checks each claim against evidence. A4 relabels to "PARTIAL – criteria met except milestone-bound gaps" only if the review agrees; **it is not called PASS while a gap is open** (PADR-073).
- [ ] Every A4 criterion and every point (a) to (k) has a passing test named in PROOFS.md. Evidence: the table; five green runs.
- [ ] `npm run ci` is green apart from the known load flakes named in `STAGE17.md`. Evidence: output.
Reviewers: independent-reviewer.

## M6-20 Exit demo: section 6 templates and a simulated clinic day on a controllable clock
Status: todo · Depends on: M6-14, M6-12, M6-13, M6-09 · Migration: no · Decisions: PADR-051, 062, 022
Steps: `test/m6-simulated-day.test.ts`: on the simulators (Unite, Gallabox) and the controllable clock, run the notification types and T1, T2, T5 to T9 end to end; then exhaust the allowance and show reminders still go (including a booking made after exhaustion) and follow-ups wait under `drop_after`; a Unite reschedule and a cancel-and-recreate; a pause and resume; a restore sending nothing. The defects the demo finds are fixed and listed in the task file, as the M5 demo did.
- [ ] The exit sentence of `claude/14:144` holds in one test file, five green runs. Evidence: output.
Reviewers: independent-reviewer.

## M6-21 Exit verification and `/stage-close M6`
Status: todo · Depends on: M6-19, M6-20 · Migration: no
Steps: `node tools/orchestrate/run.ts milestone M6`; independent milestone review; `docs/status/M6-CLOSE.md` (readiness table, gaps, owner decisions, the next-stage prompt); status and proof files match git; the owner list: `db:commit` of M6's migrations, PADR-082, the live cutover inputs (item 15), the merge, and the `prod` release under the milestone flow in `AGENTS.md` (`prod` does not exist yet and M1 to M5 were never released, so the first release needs the owner's list in `M1-CLOSE.md`, `M4-CLOSE.md` and `M5-CLOSE.md` settled; deploying to AWS stays the owner's action).
- [ ] `milestone M6` has no FAIL; no open high or medium finding. Evidence: output.
- [ ] `STAGE17.md`, `PROOFS.md` and this file match `git log`. Evidence: the diff.
Reviewers: independent-reviewer.

## Risks

- **The engine today is narrow** (one anchor, two guards): M6-04 is the largest task and may split in two once the catalogue is opened. A task that grows past one session is cut, as M1-18 was.
- **A message sent twice is a patient-trust problem, a message never sent is a safety problem.** The cutover (M6-12) is where both can happen; the duplicate watch, the 14-day report and the one-sender-per-type rule exist for that. The CRM cannot see Unite's own sender: only the clinic can switch it off.
- **Allowance counting is not defined in any accepted text** (owner item 4): until PADR-082 is accepted, M6-09 builds the counter but not the held-step behaviour.
- **The mentor-default numbers** (caps, 14-day watch, 7-day grace) are measured later (Q-039); they are constants in one place so the load test can change them.
- **Confirm-by-reply on Unite** stays read-only on the Unite side until the live proof; the clinic's staff act on the Task.
- **Plan-limit resolver is a stub** (billing, PADR-066, M10): every tenant is on one plan in M6.

## Deferred (and why)

- Hot-record alert (owner item 9): an operations item, not a workflow one.
- T10(b) one-off campaigns to a list: needs the campaign feature (PADR-064).
- Sending lists to Meta (Custom Audiences, Conversions API): a switched-off seam (`05e` §2.8).
- A free-form graph canvas, an HTTP or script action, an export action: PADR-051 excludes them.
- Per-tenant plan values and payment: billing milestone (Q-052, PADR-066).
- The live cutover per message type: the owner's action with the clinic, after the build.
