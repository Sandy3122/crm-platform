# Stage 17 — Foundation and Proofs (build mode) — status and handover

Status: CLOSED 2026-11-03 as BUILT, NOT READY (owner decision; 05f §7). M1 has started under PADR-073 (accepted
2026-11-03): no list (a) proof is plain PASS, every open gap is tied to a milestone task. Every owner-decision item is
decided (05f §7.1); owner actions with dates are in 05f §7.3. History: IN PROGRESS (started 2026-10-16). Development readiness: NOT READY (independent review 2026-10-24 downgraded A3, A5, A8, A9 to PARTIAL, see 'Stage close'; earlier: A5 passes since 2026-10-21; A11 partial since 2026-10-22; A2 partial since 2026-10-23; A8 passes at command level since 2026-10-23; A4 partial since 2026-10-23; A6 partial since 2026-10-23; A7 partial since 2026-10-23; S17-11, S17-12 done 2026-10-23; migrations 000001-000012 committed (000011 `outcome_unknown` state and `meta_category` grant; 000012 `search_entry.field_values`, schema 12, both 2026-11-02), `current.sql` empty; A10 partial since 2026-10-24 (S17-17b); most other list (a)
proofs not run; dependency audit red, S17-20).
Scope: `docs/knowledge/claude/10b_CRM_STAGE_STATUS_STAGE15-.md` "Stage 17". Proof results: `docs/status/PROOFS.md`.
**Parallel track (2026-11-29/30): `docs/build/TASKS-M7.md`** (M7 Reporting and dashboards; built from a separate worktree beside the M6 session. In `main`: the backend reports (M7-02 to M7-11), migration 000043 with ad-level attribution and activity by origin (M7-15, part), and the Reports screens (M7-13, M7-14). Custom-field breakdowns (M7-12) are built on the field index, without the published view PADR-034 asks for (owner item). Migration 000044 adds lost leads by reason and by workflow (M7-15). Not built: the version-complete marker, a screen for the new reports, M7-16 (waits for Q-018). Close note and owner list: `docs/status/M7-CLOSE.md`. The next migration number is 000044 or later: check `migrations/committed` first.)
**Active task file: `docs/build/TASKS-M6.md`** (M6 Workflows and templates; plan approved by the owner 2026-11-28;
PADR-082 drafted the same day (`05f` §16, PROPOSED). M5 is done (merged, `prod` not released); its history is
below. **M6-02 (the A2-F delivery fence) built PARTIAL on `m6-slice-a-foundation` 2026-11-28:** the Membership
re-check at the completion and delivery fence (`ctx.deliverIn`, migration 000041, `withheld` state) is built and
reviewed (isolation-auditor's two important findings fixed: the fence is now locked before `deliver()` runs, and
the Membership row is locked `FOR SHARE` to close a removal race; migration-reviewer's required fix applied: a
non-concurrent index rebuild that would have locked the live work queue was dropped from the migration, and
`SUPPORTED_SCHEMA.min` raised to 41). **Not built: the permission half of PADR-074 Decision 3** — no `WorkKind`
declares a permission to re-check at delivery yet; left for the first M6 kind that needs it. Details and evidence:
`docs/build/TASKS-M6.md` M6-02.
**M6-06 built and merged 2026-11-30 (PR #122, no migration):** every workflow action declares its pool; an external step is handed to pool a with the step's execution key and deadline; a step has its own `drop_after`; a handed-off send is judged again just before the provider call (a visit cancelled or moved while pool a waited is dropped); A4 (d) and (g) built (crash tests at three points). **M6-10 slice 1 (the real `send_message`) merged 2026-11-30 (PR #126):** through the one send path, one send per attendee, a blocked transactional step ends the run with a code and makes one `deadline` Task, only four approved variable fields; **M6-10 slice 2 merged 2026-11-30 (PR #130):** `notify_staff` (an admin-alert Task), `assign` (round-robin, no migration) and due dates in working days; M6-10 stays PARTIAL for `tag_or_list` only (no tag or list entity exists; drafted as PADR-086, PROPOSED, `05f` §21, awaiting the owner; PADR-085 and PADR-087 are taken, and the next free number is PADR-088). **Moved-visit follow-up (branch `m6-moved-visit-task`):** a visit moved after its reminder was queued now makes a staff Task instead of being dropped silently. **Review status:** the isolation audits of M6-06 and both M6-10 slices ran and their findings are fixed; the `independent-reviewer` ran on 2026-11-30 over M6-06 and M6-10: it found the real crash after the provider call untested (high), a step with no wait able to be sent after the visit started (high), the moved-visit Task generic and untested in production, a paused or archived workflow not respected by an already-queued send, and stale status text; all are fixed with tests that fail when the fix is removed (branch `m6-moved-visit-task`). Its verdict was: M6-06 not closed, M6-10 closed with named gaps. The fixes have not been re-reviewed, so both stay BUILT, not closed. M6-09 and M6-11 lose their "open: the real send" halves in part (the reminder-after-exhaustion proof now runs on the real action). **Known red, 2026-11-30:** the browser gate (`web a11y ...`) failed 59 tests in a full run on `main` after PR #122 while the machine was also running the full test suite, and PR #122 merged without a green browser gate; the list of the 59 failing specs was lost with the run log, so it is NOT known whether they were load timeouts or a real regression (M7's new reports screens landed just before); the 15 failure folders left by a second, interrupted run are scattered over calendar, forms, contrast and lead specs, none in reports. M6-06 changed no file under `apps/web`. **Re-run done 2026-11-30 on `main` at two workers: 2081 passed, 6 failed (calendar-people x2, calendar 403 state, lead-book, lead-forms-meta-a11y, records-leads); every one of the six passes when run alone (checked), so these are the documented full-run timeouts and the gate holds. The 59 of the first run were load (the machine was also running the full test suite).** Note for next time: a git worktree with a symlinked `node_modules` makes Vite answer 403 for files outside its root, so the browser gate must run in the main checkout, never in a worktree. **M6 slice D (2026-11-29, branch `m6-d-history-usage-blocked`, migration 000042):** a real `blocked` run state (owner item 21 retires), run history (step lines, `workflow.history_prune`: step lines 90 days, finished runs 13 months with their action log, PADR-084) and the monthly automation-action counter with warnings, grace and hold (M6-09, plan stub = plan 1). M6-11 and M6-09 are PARTIAL: the A11 scan with the send channel, the admin notice and real reminder types wait for M6-10 and M6-12. Details and evidence: `docs/build/TASKS-M6.md` M6-09 and M6-11. **M6-07 built 2026-12-03 on branch `m6-owner-answers` (loop protection completed, A4 (e) and (f)):** the publish-time cycle check no longer trusts what a workflow declares — `ActionDef.emits` is now required on every action (or a written `noEmitReason`), so a loop through two registered actions is refused even when the definition declares no events; the breaker gained a soft limit at 0.8 of the hour's cap that warns once an hour and lets the action through; and the engine's notices now reach a person through an injected port the API and the worker wire to the Task module, which makes one `admin_alert` Task per notice key with only the fixed notice code as its title — that also closes the open half of M6-09 (the allowance warning was an audit row and a log line) and the admin-notice half of M6-08 for the breaker. The `05e` §12.1 per-conversation caps (10 per conversation per day across workflows, and — after PADR-088 — 1 per workflow per conversation per hour for a MARKETING send only) sit in the ONE send path, so no action can go around them: an excess automated message is dropped before any row is written, logged with a reason code only, and the conversation is flagged for staff; a dropped transactional send still makes the visit's staff Task. Sends by a person are never capped. The caps are platform-operations constants in `src/platform/automation/limits.ts` with a test asserting the numbers; no tenant setting or route can raise them. Evidence: `test/workflow-loop-protection.test.ts` (6), the `M6-07 the per-conversation cap` block in `test/workflow-send-message.test.ts` (4), the A4 (e) test in `test/proofs/a4-workflow.test.ts`, each with a mutation check. **Its migration is pending in `migrations/current.sql` and is the owner's `db:commit`** (`platform.workflow.soft_warned_at`; `inbound.message_attempt.workflow_id` and `.wa_conversation_id` with a guarded FK and a partial index; `inbound.whatsapp_conversation.automation_flagged_at` and `.automation_flag_code`; `platform.schema_version()` → 45, so `SUPPORTED_SCHEMA` is `{min: 45, latest: 45}`). **Known red on `main`, not from M6-07:** `apps/web/src/records/words.test.ts` fails on four `reports.origin.*` strings added by M7-18 (commit 38b5e32, already in `main`). The full suite after the review fixes is 4275 of 4278 (2026-12-03); besides that red, the only failures are two latency assertions in `test/proofs/a3-work-queue.test.ts`, the documented full-run load flake — the file passed 3 runs in a row alone, 15 of 15 each time. Open from A4 (f): the hot-record alert (owner item 9, operations) and a screen for the conversation flag. Reviews: `migration-reviewer` and `isolation-auditor` ran on 2026-12-03 and BOTH found the same high — the new foreign key would have broken contact erasure (the erasure deletes the conversation row, and NO ACTION would have refused that delete and rolled the whole erasure back, leaving the number behind). Fixed with `on delete set null (wa_conversation_id)` plus a regression test in `test/erasure.test.ts`; also fixed: one non-partial index that the foreign key can actually use, `lock_timeout` and the lock order of the two `inbound` tables, the cap's log line written for every drop, `isUuid` on the workflow id, and the notice `data` contract written down. **PADR-088 (ACCEPTED by the owner 2026-12-03, `05f` §22):** the hourly per-conversation rule applies to MARKETING sends only, because as written it refused messages a patient is owed (two children booked on one parent's number, two visits on one number in the same hour, a visit moved inside the hour); the daily cap of 10 still bounds every category and an attempt that `failed` no longer counts. The `independent-reviewer` is still owed before M6-07 is called closed.

**M5 Meta lead ads and hosted forms** (history, simulator first; plan approved by the owner 2026-11-23 (PR #92); built on branch `m5-lead-ads`. **2026-11-23: M5-01, M5-02 and M5-03 done** (Meta facts, the `LeadAdsChannel` with its simulator and Graph client, the subscription handshake, the real hourly sweep lister; reviews found one high and ten mediums, all fixed and re-checked); the pure parts of M5-06 (form mapping) and M5-07 (hosted submission and its limits) are built. M5-04 onwards wait for the owner's `db:commit` of migration 000039 and the three `tools/checks/` approvals in the task file. **M5 close (2026-11-23 evening): `docs/status/M5-CLOSE.md` — M5 partial (simulator half built and reviewed; M5-04 and M5-07 blocked on the owner's `tools/checks/` approval and `db:commit`).** Known reds (2026-11-28): none for a code reason. The three coverage proofs (`a1-m3`, `a1-m4`, `a1-m8`) and the web bundle budget are green (all JavaScript 484.09 kB against 550). Only the load flakes remain: the local PostgreSQL has `max_connections` 100 and a full `npm test` peaks near it, so 1 to 30 tests in a few files fail at random with "remaining connection slots are reserved" and pass alone at `--maxWorkers=2`; and a handful of the 1,970 browser tests time out in a full run and pass alone. `main` is not deployable until the owner commits migration 000039's successor 000040. **Later on 2026-11-23 (owner: "complete all the tasks in M5"):** M5-05 (tables, store, admin routes), M5-06 (Meta lead into Contact and Inquiry, custom values) and M5-08 (server-side website forms) built and reviewed on `m5-lead-ads` (PR #94 merged; M5 later merged by PRs #95 to #98). Refused by the permission system and left to the owner: `db:commit` (split 000039 from the M5 block), the three `tools/checks/` edits (M5-04 Page connect, M5-07 public route) and the fix of the three coverage proofs (count pending tables only while their own migration is pending); exact steps on PR #94. **Late on 2026-11-23 (`/next-task`, autonomous):** close-note gap 2 (leads that need attention: `GET /v1/integrations/lead-attention` and a dead-letter alert through the queue's new `WorkKind.onDeadLetter` hook) and gap 4 (Meta form questions read after each sweep, migration block 13g `inbound.form_question`, `GET .../lead-ads/routes/{id}/questions`) built with tests and reviews; M5-04 and M5-07 were unblocked on 2026-11-26 and merged (PRs #97, #98); `db:commit` of 000040 is still the owner's.) **2026-11-28 (`/next-task`, "complete all the tasks in M5"): M5 is built on the simulator.** M5-04 and M5-07 were merged earlier (PRs #97, #98); on branch `m5-gap6-answer-purge`: the answers purge (close-note gap 6), the three M5-04 lows, the Meta half of the Lead forms page (M5-09), the A10 Meta proof rows with (c) and (g) now PASS (M5-10), the exit demo `test/m5-simulated-day.test.ts` (M5-11) and the two defects it found (the Page's default Location, the Page's health and last success). Not done and the owner's: commit migration 000040, the Meta app and App Review, the live demo; list in `docs/status/M5-CLOSE.md` section 4. Before: `docs/build/TASKS-M4.md` (M4 merged into `main` by PRs #89 to #91, not released to `prod`: `docs/status/M4-CLOSE.md` §5). Earlier: `docs/build/TASKS-M1.md` (run `/next-task`; first task M1-01, the own-words check). Stage 17 tasks: `docs/build/TASKS-S17.md` (all done or carried into milestones). How the agentic build runs: `docs/build/WORKFLOW.md`.
**M1 progress (2026-11-12):** M1-01 to M1-18a done and merged into `main` (M1-18a: pull request #61). On 2026-11-11 the
owner cut the rest of M1-18 into three slices, each its own branch and pull request: **M1-18b** (read-only lists, details and
tabs for Contact, Company, Lead, Deal and Activity: done on branch `m1-18b-record-screens`, see `docs/build/TASKS-M1.md`),
**M1-18c** (create and edit forms; cut in two on 2026-11-12: **M1-18c1** client fix, form kit, Company and Contact forms: done on
branch `m1-18c1-form-kit`, merged in pull request #63; **M1-18c2** Lead, Deal and Activity forms, status actions, company link and unlink, with the confirm dialog: done on branch `m1-18c2-lead-deal-activity`, bundle now 159.64 and 319.3 kB against 170 and 350) and **M1-18d** (dev sign-in in `src/app/main.ts` with a dev-only mailer, a synthetic
seed and the real-API demo: **done 2026-11-12 on branch `m1-18d-dev-signin-seed`**, PADR-071 was already accepted; run `npm run setup:dev`, `npm run seed:dev`, `npm run dev:api` and the web app to sign in as the seeded synthetic person, the code goes to `.local/dev-mail.txt`). No proof row changes in M1-18a or M1-18b (UI only), so
`docs/status/PROOFS.md` is intentionally untouched. The web bundle gate is now two budgets (owner decision 2026-11-11): the
entry chunk 150 kB and all JavaScript chunks 300 kB, gzip (was one 250 kB total; now 130.0 and 279.8 kB). **Raised again by the owner
on 2026-11-12** (M1-18c1) to 170 and 350 kB (now 159.5 and 295.5 kB); the real first load stayed at 209.7 kB against 208 kB, because
the lazy form chunks made the bundler regroup shared code into the entry chunk. The web client now sends an `Idempotency-Key` on
every write (the server requires it) and asks `If-Match` on PATCH only. M1-18c1 changes no proof row (UI only), so
`docs/status/PROOFS.md` stays untouched.
**M1-19 done 2026-11-12 on branch `m1-19-two-tenant-demo`** (two-tenant demo, UAE and India): the Location API now carries `format_locale`, `currency`, `age_of_majority`; the Contact API carries `is_minor`; `npm run seed:dev` seeds both tenants (the India sign-in is `dev.staff.india@example.invalid`); the screens take the Location's region for dates, times, money and date of birth, and show the age group and a "Minor" badge. Additive API change only (oasdiff clean). No proof row changes, so `docs/status/PROOFS.md` is untouched. Details and named gaps: `docs/build/TASKS-M1.md`.
**M1-20 done 2026-11-12 on branch `m1-20-proof-reruns`** (proof re-runs; status files only, no code): A1 coverage of every M1 table confirmed; A3, A5 and A7 are "PARTIAL – criteria met except milestone-bound gaps" with every gap tied to an exit item (M3, M8, M10, M11, M14); A2 and A11 stay PARTIAL (owner decision). No proof is plain PASS. Details: `docs/status/PROOFS.md` section "M1-20 re-run and labels". Owner actions: decide the A2 reading (a running handler still delivers), the A11 Keycloak amendment, and confirm the A1 `ROUTER_COLUMNS` approval. Next: M1-21.
**M1-21 done 2026-11-12 on branch `m1-21-exit-verification`; the owner decided A2 and A11 on 2026-11-12 (PADR-074: a running handler finishes and its result is withheld at the delivery fence, M6 exit item A2-F; PADR-075: Keycloak events leave the A11 criterion while unused), so PADR-073 point 6 is met** (PADR-073 point 6; `docs/status/M1-CLOSE.md`: readiness table, gaps, eight owner decisions, the next-stage prompt). Exit checks: the real API and web app were walked for Contact, Company, Lead, Deal and Activity in both tenants (10 of 10), the merged 301/409 and erased 410 answers are tested over HTTP for every route that meets a merged or erased Contact (`test/m1-exit-contract.test.ts`), and four product defects the audit found were fixed (a Deal of an erased Contact was writable, including its parties and subject links; the Company list of a merged Contact answered 409; the hold history had no merged or erased answer). `npm run ci` green: 13 gates, 93 files, 1406 tests. No proof is plain PASS, development readiness stays NOT READY. Release to `prod` waits for the M1-21 and decision pull requests to be merged. Next: M2 (`/plan-milestone M2`).
**UI1 (Leadsaka-style Settings, proposed 2026-11-12; slice 1 reached `main` inside pull request #69 (the branch `ui1-settings-hub` stayed empty); follow-ups on `ui1-fix-lint-and-refs`):** spec `docs/ui/LEADSAKA_ADAPTATION.md`, tasks `docs/build/TASKS-UI1.md`. Slice 1 built on the backend that exists (no migration, no contract change): Settings panel and pages for Stages, Sources, Lost reasons, Locations (read only) and an honest Integrations overview. Bulk operations, custom fields, team and roles, and every connector need backend work first (separate tasks). PADR-076 (look and feel) is a draft in the spec, not recorded. No proof row changes (UI only). UI1-06 (Lead and Contact list upgrade, branch `ui1-06-list-upgrade`, 2026-11-13): compact density for every record list, outcome tabs with a loaded-count pill, a Filters panel (Stage, Source) with Reset and Apply on Leads. Not built, needs the API: real counts, multi-select, a Lead "Create" button (needs a contact picker). Details in `TASKS-UI1.md`. Then, on `ui1-settings-rest` (2026-11-13): UI1-04 Inactivity rule, UI1-05 Referrers, UI1-07 saved views (Leads list and Settings > Data; columns and a default view need a contract change), UI1-08 Profile (read only), UI1-09 Words (read only), and the five pages in the responsive audit. UI1-13 Team and Roles is built on `ui1-13-team-roles`: new routes `GET /v1/roles`, `GET /v1/members`, `PATCH /v1/members/{id}` (no migration, no new Problem code), isolation audit done, the Team and Roles pages. The web bundle budget for all JavaScript chunks was raised from 350 kB to 380 kB gzipped by the owner's decision (2026-11-13): the Settings pages of UI1 (about 10 lazy-loaded pages) took the total to 353.5 kB; the first-load chunk limit (170 kB, now 164 kB) is unchanged. UI1-12 Custom fields is built on `ui1-12-custom-fields` (new routes `/v1/custom-field-definitions`, new permission `custom_fields.manage`, isolation audit with four mediums fixed, the page); open for the owner: no production path gives any admin permission to a role (Team, Roles and Custom fields are unusable outside tests until a role bootstrap exists). UI1-10 first slice (bulk change of stage of Leads, 200 at a time) is built on `ui1-10-bulk-stage`: routes, work kind, new permission `inquiries.bulk`, migration 000029 drafted and reviewed (waits for the owner's `db:commit`), isolation audit with three mediums fixed, the Leads selection and bulk sheet. UI1-11 and 14 are not started: each needs a new API and, for migrations, the owner's decision.
**M2 started 2026-11-13:** task file `docs/build/TASKS-M2.md` (approved by the owner; pull request #78). M2-01 done and merged (PR #79). **On 2026-11-14 the owner chose one branch, `m2-02-scheduling-config`, for all M2 backend tasks, to be merged once (not yet merged; GitHub Actions is blocked by a billing problem, so there are no green checks and the merge waits for the owner), and authorised the migration commits on it.** Built on that branch, each with tests and reviews recorded in the task file: M2-02 (migration 000030, eight scheduling configuration tables), M2-03a (Tenant admin role bootstrap: the first admin of a tenant can finally hold permissions), M2-03 (Scheduling module: 30 configuration routes, `scheduling.view` / `scheduling.manage`, external-Location 422 guard through the new `location_booking_connection` table, migration 000031), M2-04 (pure availability computation, DST in two packs), M2-05 (availability search route), M2-06 (booking, attendee, attendance and slot-hold routes; `bookings.view` / `bookings.manage`; found and fixed a 500 in `cancelBooking`), M2-07 (overbooking report). M2-08 (service relationship projection and treating-doctor scope) and M2-09 (break-glass) are built and reviewed (no open high or medium); their migration 000032 is NOT yet committed (`db:commit` was refused by the permission system; the owner decides). Full `npm run ci` on 2026-11-14: all gates green except two known load flakes that pass alone (see the task file). Not started: M2-10 to M2-15 (calendar screens, drag and quick booking, group UI, A1 coverage, housekeeping, exit). Isolation reviews: no open high or medium on M2-03 to M2-07 after fixes. **Open for the owner:** (1) is booking free text (cancel and overbook reasons) in scope for erasure, and may it hold health details; (2) the role bootstrap runs as a second step after provisioning, not inside it (the provisioning role has no rights on the role tables); (3) M2-02's category change (`sick` removed from time off, fixed closure categories) still needs your confirmation; (4) the reservation default of 10 minutes is a constant, not yet a tenant parameter; (5) the dev seed now has an admin person per demo tenant who signs in with the ordinary e-mail code. A1, A4 and A8 were re-run by `proof-runner` at the M2 exit (five runs each, all green; they stay PARTIAL, see `docs/status/PROOFS.md`). **M2 built 2026-11-14 (all of M2-01 to M2-15):** M2-10 to M2-12 (calendar day and week per Location and resource, Move dialog and pointer drag, quick booking from a Lead, group-booking actions and overbook prompt), M2-13 (A1 coverage: 70 tests), M2-14 (`max_connections` 200, the orchestrate author-check fix, `ROUTER_COLUMNS` confirmed by the owner), M2-15 (exit demo on the real app, the independent review, `docs/status/M2-CLOSE.md`). Migrations 000032 and 000033 are committed. New decisions drafted for the owner: PADR-076, 077, 078 (next number PADR-079). The owner also fixed the all-JavaScript budget at 395 kB, and screenshots are git-ignored and never pushed. **The branch `m2-02-scheduling-config` is not merged and `prod` has no release marker: the open list is in `docs/status/M2-CLOSE.md` section 6.** Active task file after the merge: M3 (run `/plan-milestone M3`).

**M3 built 2026-11-14 (all of M3-01 to M3-16) on the branch `m3-unite-adapter`, not merged, no `prod` release:** the Unite adapter, simulator first: Contact search route, secret-store seam, migrations 000034 and 000035 (committed under the owner's standing authorisation of 2026-11-14), the HTTP client, admin routes, the poll, write and watch work kinds, the sync entry into Scheduling, the attention queue and rebook linking, paced slots and patient search, the Unite settings page, the queue screen and the sync badge. A9 now runs on product code (19 criteria) and a simulated clinic day passes; A9 stays PARTIAL until the live proofs (Q-046 B, the owner's). Independent review and two isolation audits: no open high or medium. Full local `npm run ci`: all gates green except **the web bundle budget (410.54 kB against 395 kB; not raised, the owner decides)**; the backend suite (149 files, 2365 tests) passes; GitHub Actions is still blocked by billing. **Open for the owner: `docs/status/M3-CLOSE.md` section 5** (PADR-079 accept, erased-patient rule, PADR-041 region, live proofs, AWS secret store, the money endpoint decision Q-055, bundle budget, migration authorisation, merge and release). **M3-17 (2026-11-15):** the vendor documents and the sandbox credentials arrived; the client was corrected against them and run read-only against the sandbox (register: `docs/status/UNITE-CONTRACT-GAPS.md`); no write and no money endpoint was sent. **M3-18 (2026-11-15):** the simulator, the local fake and the poll follow the real contract (two lists read through the pacer; already-cancelled appointments never known are not tracked; synthetic sandbox-shaped fixtures); a live-write switch (off by default) and a scan keep writes unsent; PADR-079 Amendment 1 and the PADR-046 and PADR-047 amendments are drafted (PROPOSED); the credential form has the optional `initial_token` and an environment label; `docs/architecture/UNITE_INTEGRATION_EXPLAINED.md` explains the whole integration in plain words. **M3-19 (2026-11-15):** the sync schedule is configurable per connection by the tenant's administrators (keep in step, at set times in each Location's time zone, or only on "Sync now"); migration 000036; PADR-046 amendment §13.4 (PROPOSED). The owner raised the web bundle budget to 420 kB. Details: `docs/status/M3-CLOSE.md` sections 5b to 5d. Next decision number: PADR-080. Next: the owner merges M3 (list in M3-CLOSE section 5), then `/plan-milestone M4`.
**M8 Search: `m8-search` merged into `main` by the owner (PR #85); the close-out is on branch `m8-close` (2026-11-18): isolation audit of M8-07 to M8-09 found a high (Lead search leaked hidden Leads through the page cursor), fixed and re-audited, plus the held-records page, the Erase action and the erasure review screen, `ui-reviewer` findings fixed. Gates: only the known reds plus a new `npm audit` high (picomatch, 2026-11-18). Migration 000037 is committed (`migrations/committed/000037.sql`; `current.sql` is empty; the owner to confirm the approval). M8-11 done 2026-11-18 (proofs five times green on the closed branch, race test added, a 4 s page budget); M8-12 in progress: independent milestone review found no high and six mediums (handled in `TASKS-M8.md` M8-12); open: the clinic's seed review, the owner items in `docs/status/M8-CLOSE.md` section 5, the merge. Earlier text, built 2026-11-16, no `prod` release:** M8-01 to M8-09, the top-bar search box of M8-10 and the proof re-runs of M8-11 (A1, A3, A5, A7, privacy scan five times green; A7 criteria met on product code, A7 stays PARTIAL: the clinic's variant-seed review, B8, the managed-database proof, the held page and review list in the UI). Migration 000037 is in `migrations/current.sql` (the owner's `db:commit`). Found and fixed: a tier leak through `clinical_record.view`, a field filter that ignored the read rule, paging that never ended for 3-word queries, feminine names matching masculine ones as typos, the old search rebuild losing PINs. PADR-080 drafted (PROPOSED; next number PADR-081). Open for the owner: `docs/status/M8-CLOSE.md` section 5 (migration commit, PADR-080, bundle budget 420.72 against 420 kB, the 60-a-minute rate, the merge). The own-words checks of 2026-11-16 (Webhooks on branch `m4-plan`, Search) were not answered in the owner's words. M4 WhatsApp is on hold (branch `m4-plan`).
**M4 WhatsApp, Gallabox first (2026-11-19):** the plan (`docs/build/TASKS-M4.md`), the Gallabox facts (`docs/status/GALLABOX-CONTRACT-FACTS.md`, two passes over the whole API documentation; nothing called live) and PADR-081 (PROPOSED, awaiting the owner) are merged into `main` (PR #88). **M4-01 steps 3 and 4 are built on branch `m4-whatsapp`:** `src/platform/messaging/` (provider-neutral `MessagingChannel`, typed errors, simulator, body cap and parked-identifier rule) with a contract suite (18 cases) and 9 mutation checks; independent review done, its design findings fixed. **2026-11-20: Gallabox support answered** (facts file section 12: no sandbox, a trial account gives the keys; no auto-replies unless a bot is set up; data is stored in the US; a single contact can be deleted but not its messages; retention is one account-wide setting). **2026-11-21 (later): M4-04, M4-05, M4-06, M4-07 are built and independently reviewed on `m4-whatsapp`** (client, inbound processing, template sync with health and reconcile, the one outbound send path), with one pending migration 000039 for the owner's `db:commit`; the M4-06 fix pass, M4-08 (the shared inbox API, with its message history and delivery state) and their fix passes are done; M4-09 (the inbox screens) is built, reviewed and merged (PR #89). **Known reds until the owner's `db:commit` of the single pending migration 000039:** `a1-m3-coverage` and `a1-m8-coverage` (their guards scan the pending migration); the web bundle (427.23 kB against 420 kB) as before M4. **2026-11-21: M4-03 is in progress on `m4-whatsapp`** (role `crm_connector`, migration 000038 draft, connect, pause, rotate and remove of a Gallabox connection, the token-first webhook route, 19 database tests plus five catalog mutation cases; independent audit done and fixed). M4-03 is done for everything that runs outside a request (the silence alert job was built 2026-11-21 and migration 000038 is committed). The admin HTTP routes and the connection checklist moved to M4-10 because a request cannot use the `crm_connector` role (no transaction inside a transaction); they become asynchronous work with a request table (migration 000039). PADR-081 was accepted by the owner on 2026-11-21. **M4-02 is split: the part that needs no table is built** (`src/platform/messaging/inbound.ts`, `gallabox-inbound.ts`, `test/inbound-hardening.test.ts`, 37 tests, independent review fixed); the route, the alert's work kind and the database tests move to M4-03. M4-01 stays open for the owner: send the Gallabox questions (the short list in the facts file) and accept or change PADR-081. **Known reds on `main` at the start of M4 (not caused by M4):** the web bundle is 427.23 kB gzipped against the 420 kB limit (the entry chunk is 194 B over its 170 kB limit); the owner decides whether to raise the limit or cut code, and M4-09 must split the inbox lazily either way. One Playwright test (`calendar-people.spec.ts:778`) failed once in a full run and passed 3 of 3 on rerun (a random failure).
**Known intermittent red (not a code failure):** the full test suite peaks at 101 connections on the local PostgreSQL
(`max_connections` 100), so `npm test` fails 1 to 10 tests at random ("remaining connection slots are reserved for roles
with the SUPERUSER attribute"). Seen on `main` (1 of 3 runs in a scratch worktree), on the M1-18a branch and on the M1-18b
branch (3 of 5 full runs). Measured on the M1-18b branch: `npx vitest run --maxWorkers=4` passed 81 files and 1239 tests; the
default (11 workers on a 12-core machine) fails at random. Fix is the owner's call: a higher `max_connections` in the local
setup, or fewer test workers in `vitest.config.ts`.
Seen again on the M1-19 branch (2026-11-12): in one of two full `npm run ci` runs the A5 late-commit proof ("under concurrent writers, every committed entry is numbered once", 15 of 51 entries), `test/contact.test.ts` "the feed can be numbered and read" and the A8 mutation check failed; all three pass at `--maxWorkers=4` and in the next full run. A5 is a list (a) proof: M1-20 re-runs it, so treat a red there under load as this known flake first, then confirm at 4 workers.

**Parallel track: `docs/build/TASKS-UI0.md`** — staff UI foundation (PADR-070, accepted 2026-11-03). UI0-01 through
UI0-11 done (2026-10-25); UI0-09 (API client, session, caches) done 2026-11-02 with the backend CSRF token,
`__Host-` cookie and `GET /v1/auth/session` it needed (open items in the task file).
**S17-27 proof gap triage done 2026-11-02** (table in TASKS-S17): thirteen "close now" tasks S17-28 to S17-40 (all done); the rest
are bound to a named milestone or need owner input. S17-28 to S17-37, S17-39 and S17-40 done 2026-11-02 (migrations 000011 and 000012; real code: search field filter and
held-search audit, webhook limits, sweep and `outcome_unknown` alerts, engine records and audits, nightly reporting
rebuild, one locking writer for room occupancy, required events). `npm run ci` green: 13 gates, 722 tests. S17-34 keeps
one point for the owner (record the attempt before the provider call). **S17-38 done: the independent check says A5 is
not a plain PASS, so no list (a) proof is PASS now. Next: the owner's decision on PADR-073, then M1 planning.**. No list (a) proof is plain PASS (A5 re-checked 2026-11-02); M1
starts after the "close now" tasks (PADR-073 draft, owner-decision item 16). S17-26 and UI0-09 were merged into `main` locally on 2026-11-02 (GitHub Actions blocked by billing;
all 13 local gates green on the merged `main`: 39 test files, 686 tests, 73 Playwright tests).
40 Playwright tests pass (a11y light+dark+RTL, contrast, keyboard, network, rtl, screenshots). Typecheck clean.

## Context check (2026-10-16)

- Q-054 repository: not created; work is in a local git repository; push when GitHub is connected.
- AWS accounts: not created; list (b) waits.
- Clinic inputs: the owner holds all access and data; each is collected at the milestone that needs it. No real
  patient data in development or test; for Ledsak only column headers or made-up rows.
- Q-053 accepted (India and UAE packs at launch). Q-052 later (billing milestone).

## Done

- [x] PADR-069 stack choices and the work-queue spike (own dispatcher chosen; pg-boss 12 fails tenant isolation by
      construction and gives caps instead of fairness). `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md`,
      `spikes/work-queue/README.md`.
- [x] Testing own-words check (3/4, counted).
- [x] Observability own-words check (3/4, counted, 2026-10-21): chose IDs and event codes plus an alert on a reminder
      that is stuck or never sent; wrongly allowed names "if needed" (rule: no personal data in logs, ever).
- [x] Repository skeleton, tooling, CI workflow with the PADR-057 C release gates (`.github/workflows/ci.yml`),
      local CI runner (`npm run ci`).
- [x] Cluster bootstrap (roles), migration 000001 (committed) and migration 000002 (provisioner
      policies, idempotency update grant, work-item failures column, feed retention; committed 2026-10-21).
- [x] Data-access layer (`src/platform/db`), tenant provisioning, catalog check, repository rules.
- [x] Proof A1 (database part) and proof A3 — see PROOFS.md.
- [x] Work queue: registry, claims, worker pools, retries, dead letters, pause, timeouts.
- [x] Outbox (`src/platform/events`), change feed and sequencer (`src/platform/feed`), audit helper
      (`src/platform/audit`) — A5 PASS 2026-10-21 (S17-01: dedupe-key lock wait and feed ordering fixed; provisioner policy made restrictive).
- [x] Platform logger, metrics and traces (S17-03, 2026-10-22): `src/platform/log` (event codes, field/label/attribute
      allow-lists, central redaction, pino private), work-queue metrics (`src/platform/work/telemetry.ts`), repo rules
      `no-console` and `pino-only-in-log`.
- [x] Liveness own-words check (3/4, counted, 2026-10-22): chose readiness = database + supported schema, no vendor checks; missed the rolling-deploy reason for a range and where vendor slowness is handled.
- [x] Telemetry privacy scan, proof A11 PARTIAL (S17-04, 2026-10-22): `tools/checks/privacy-scan.ts`, synthetic personal-data set,
      PostgreSQL terse server log; Keycloak events and load-balancer/WAF logs wait for Keycloak in CI and the AWS accounts.
- [x] HTTP server, liveness and readiness (S17-06, 2026-10-22): `src/platform/http` (Fastify, `/livez`, `/readyz`, graceful
      shutdown), `platform.schema_version()` and the supported schema range; migration 000003 committed.
- [x] Request pipeline, problem details, OpenAPI, A1 API part (S17-07, 2026-10-22): `api/openapi.yaml`, `src/platform/http/{auth,identity,problems}.ts`,
      Locations routes; cross-tenant 404 byte-identical to unknown (A1 API part covered). Pending: record the PADR-013 wording
      amendment (correlation id in a header, not the body).
- [x] Idempotency and rate limits (S17-08, 2026-10-22): `src/platform/http/{idempotency,rate-limit}.ts`, `Pipeline.runWrite`,
      housekeeping work kind `platform.idempotency_expire`, four new problem codes, pre-database limiter. Migration
      (index + schema version 4) committed with S17-09 as 000004.
- [x] Identity, sessions, proof A2 PARTIAL (S17-09, 2026-10-23): `src/platform/identity` (e-mail one-time-code provider behind the seam, PADR-071 accepted by the owner), `src/platform/mail`, `/v1/auth/*` routes, platform Membership re-check for user-started work. Migration (four sign-in tables, with S17-08) committed as 000004. C3 (e-mailed link) waits for a real link feature.
- [x] Locale component and country packs (S17-10, 2026-10-23): `src/platform/locale`. Packs (India, UAE) are code with a source and a review
      status per value and give STARTING values only; onboarding copies them into the tenant's own per-Location settings
      (`platform.location_locale`), which admins edit (checked on every save). Phones to E.164 (`libphonenumber-js`), hours
      expanded by IANA zone (tested on two test-only DST packs). Migration (table + schema version 5)
      committed as 000005. Follow-up: admin screen and `/v1/locations/{id}/locale` routes; pack upgrades; other countries.
- [x] Minimal shared components (S17-11, 2026-10-23): `src/platform/{policy,limits,cache,search,automation,booking}` and `reporting/rollups.ts`:
      permission and field catalogues with one enforcement point and the escalation rule, plan limits, cache keys, search table,
      trigger/action and rollup registries, booking source selector. Migration (roles, assignments, search table; schema version 6)
      committed as 000006. Gap: nobody yet gets the first admin role (see TASKS-S17 follow-ups).
- [x] Proof A8, bookings and the double-booking constraint (S17-12, 2026-10-23): `src/platform/booking/{commands,expiry}.ts`,
      seven tables with one exclusion constraint on `resource_occupancy`, reservation expiry as a pool (b) item. PASS at command and
      database level; no HTTP routes yet (need the booking-connection lookup). Found: concurrent inserts into the constraint deadlock
      (fixed by an ordered resource lock), and a bug in `zonedToUtc` for zones east of UTC (fixed). Migration committed as 000007.
- [x] Workflow engine and proof A4 PARTIAL (S17-13, 2026-10-23): `src/platform/automation/engine.ts` (event consumer, anchored timers,
      origin rule, chain depth 3, grace hold, execution key, soft circuit breaker, publish checks), booking commands emit
      `booking.created/rescheduled/cancelled` and `linkRebooking`; tables `workflow`, `workflow_run`, `workflow_action_log` and
      `booking.rebooked_booking_id` are in `migrations/current.sql` (schema 8, committed as 000008; `SUPPORTED_SCHEMA.min` is 8).
      Gaps in PROOFS.md A4. Found: the A5 flake still fails about 1 full run in 4; a positive-offset wait was dropped as expired
      (fixed); the one-run-per-record index silently swallows a second event.
- [x] Reporting engine and proof A6 PARTIAL (S17-14, 2026-10-23): `src/platform/reporting` (event consumer, dirty keys with one pending
      recompute per key, recompute P2 and rebuild P3 in pool d with 1 per tenant / 2 per copy / 30 s, dashboard, drill-down,
      portfolio, referral report with month close and adjustment lines), published views `rv_funnel_inquiry` and
      `rv_invoice_visit`, proof stubs for Inquiry, Invoice, Referrer; tables and views are in migration 000009 (schema 9,
      committed as 000009). Gaps in PROOFS.md A6. Found: `toMatchObject({})` matches any
      object (three empty-revenue assertions were too weak); `claim` serves only the kinds a pool registers.
- [x] Proof A7 — search PARTIAL (S17-15, 2026-10-23): `src/platform/search` (index, variants, scripts),
      `test/proofs/a7-search.test.ts` (35 tests). Covers: tiers, out-of-scope/tenant exclusion, held records,
      erasure, name variants (Arabic + Indian), phone normalization, Arabic/Indic scripts, statement timeout,
      Location scope on all three search paths, mutation-killing tests (M1 tier, M2 timeout, M5 held-only).
      Found and fixed: `findHeld` and `nameSweep` missing Location scope (HIGH); `nameSweep` missing statement
      timeout and page limit. Gaps in PROOFS.md A7: namedFieldFilter, audit record on findHeld, restore+rebuild,
      phone cross-format, Abdul Rahman variant, telemetry structural-only.
- [x] Claude Code setup (CLAUDE.md, rules, settings and hooks, subagents, skills, master prompts).
- [x] Agent-first context: byte-exact Project Knowledge snapshot in `docs/knowledge/`, generated decision locator and
      document map in `docs/architecture/`, tool-neutral `AGENTS.md` (imported by `CLAUDE.md`), `context-scout`
      subagent, `/next-task`, `/plan-milestone`, `/lookup`, Stop hook, `docs/build/` workflow and Stage 17 task file.
- [x] One-command developer setup (2026-10-17): `npm run setup:dev` creates `.env.local` from the Docker example,
      checks Node.js and PostgreSQL 18, creates roles and dev databases if missing (never drops them), applies
      migrations and runs the catalog check; every tool and the test run read `.env.local`. Tested twice here,
      including from no `.env.local` and no dev databases.

## Known red gates (updated 2026-10-24)

Local `npm run ci` is green. The dependency audit reports 0 vulnerabilities (S17-20 closed 2026-10-24). GitHub CI on `main`:
every job passes except `secret scan and static analysis`, where the CodeQL upload fails with "Code scanning is not enabled for
this repository" (private repository on a personal account). Owner chose 2026-10-24: CodeQL runs only when the repository variable
`CODEQL_ENABLED=true` is set (do so once a GitHub code-security plan is bought or the repository is public). The `actions: read` permission and migration 000010 are already in.

## Next steps

Now (2026-11-03): M1 in `docs/build/TASKS-M1.md`, M1-01 first. The Stage 17 plan below is history.

The ordered, agent-sized tasks with acceptance criteria are in `docs/build/TASKS-S17.md` (S17-01 … S17-19):
A5 run and migration commit → Observability check → telemetry and A11 → liveness check → HTTP layer → request
pipeline and A1 API part → idempotency and rate limits → identity and A2 → locale packs → minimal shared components →
A8, A4, A6, A7, A9, A10 → GitHub and first green CI (owner: Q-054) → stage close.

## Own-words checks (Stage 17)

| Date | Topic | Choice | Score | Counted | Missed |
|---|---|---|---|---|---|
| 2026-10-16 | Testing (missing FORCE on a new table) | B (correct) | 3/4 | yes | Why behavioural tests running as crm_app cannot see it (always under RLS); FORCE does not stop superusers or BYPASSRLS roles |
| — | Observability | — | — | — | — |
| 2026-10-22 | Liveness (readiness vs liveness when Unite is slow) | B (correct) | 3/4 | yes | Why the schema check is a range (old and new copies share one schema in a rolling deploy); that vendor slowness is handled by timeouts, retries and the work queue, not by health checks |
| 2026-10-24 | UI component sourcing (UI0-01) | Other (deferred to recommendation) | 2/4 | yes | Did not articulate in own words: (1) why a second primitive library (Radix in a Base UI project) must be rewritten (checklist #3); (2) why framer-motion is removed on a daily screen (checklist #3 — no animation library on daily screens); correctly identified self-hosting fonts |
| 2026-11-04 | Domain modeling (M1-01: family phone shared by a mother and her child) | C (correct) | 0/4 | no | Owner chose the right letter but gave no reason and asked for the answer to be explained instead. Explained: one normalized contact point linked to both Contacts, "shared" is worked out from the links (never stored); merge is for duplicates of one person; inbound messages from a shared number are held for staff. Gate for M1-04, M1-07, M1-08, M1-14 NOT met: redo with a one-line reason. |
| 2026-11-04 | Domain modeling, second scenario (erase a patient who also has a duplicate record) | none (owner: "you please tell me") | 0/4 | no | No letter and no reason; answer explained (merge, then anonymize the survivor, ledger blocks restore and import; no soft delete, no backup editing). Gate for M1-04, M1-07, M1-08, M1-14 still NOT met. |
| 2026-11-04 | Domain modeling gate (M1-04, 07, 08, 14) | owner waived | — | — | Owner decision 2026-11-04: "you no need to score anything, start implementing". The gate is waived by the owner for M1; the two checks above stay recorded as not counted. |
| 2026-11-23 | Lead ads intake (M5-01: Meta webhooks fail for 40 minutes during a deploy) | none (owner: "choose the best efficient and optimal one") | 0/4 | no | No letter and no reason; answer explained (B: the webhook is a pointer, the hourly 48 h sweep brings missed leads back, Meta drops undelivered webhooks after 36 h, the inbox keeps one entry per lead id). Owner went on with the recommended answers |
| 2026-11-16 | Search (M8: a health-tier word searched by a receptionist and by a dentist) | none (owner: "pick the best recommended one for UX") | 0/4 | no | No letter and no reason; answer explained (B: nothing, no count, no hint for the receptionist, the dentist finds it; the tier check sits inside the database query; a 403 is only for a named-field filter on a hidden field, never for the free-text box; filtering after the query leaks through counts and paging). Gate for the M8 build tasks not met by the owner's own words; the owner told the agent to go on with the recommended answers. |
| 2026-11-28 | Workflow loops (M6-01: a loop through an outside system; why a Unite poll seeing our own write-back is the dangerous case) | picked the offered explanation, not typed independently | 0/4 | no | Owner selected a multiple-choice option carrying the full explanation ("the engine can't see outside events until the next poll; a Unite poll may re-see our own write and loop it back as if new") rather than writing it in their own words. Gate for M6 build tasks not met by the owner's own words; owner approved the plan and proceeded with the recommended answers (see M6 plan approval, same date). |

## Findings so far (keep for the stage close)

- A5 was sensitive to any open transaction elsewhere in the cluster (the numbering watermark is cluster-wide; it failed 1 in 4 full
  runs once other test files ran long transactions). Fixed 2026-10-23: the late-commit test now runs the sequencer until nothing
  is left waiting, as the concurrent-writers test already did. Still proven: the entry of the later transaction is not numbered
  while the earlier one is open, and both are numbered once in start order. Mutation check: a sequencer without the watermark
  fails the test. Six full runs green. (Owner approval for the release-gate change: given with "fix all the issues".)
- Found 2026-10-23: the database pools had no `error` listener, so PostgreSQL ending an idle connection (failover, restart,
  administrator shutdown) was an uncaught exception that stops the process; it showed up as intermittent `57P01` errors at the
  end of full test runs. Fixed in `src/platform/db` with a listener; `test/db-pool-error.test.ts` ends the connections on
  purpose (without the listener it fails with unhandled errors).
- S17-17b (2026-10-24): the first A10 migration had id-only links between tenant tables (Postgres skips row security
  when it checks a foreign key), a route table the app could rewrite, and no way to store hosted-form entries. Fixed
  before commit; found by `migration-reviewer` and `isolation-auditor`. Also: running a migration check as the database
  superuser gives the tables the wrong owner, and the re-run guard then hides it — run dev checks as `crm_owner` only.
- Replayed Idempotency-Key responses are stored verbatim for 24 h: write handlers return identifiers and minimal fields.
- UI0-09 (2026-11-02): the CSRF token PADR-039 requires had never been built (only the SameSite cookie), and login
  CSRF was blocked only by Fastify's default body parsing. Both are now explicit and tested, with a walk over every
  /v1 write route so a new route cannot skip the check. Lesson: a client task is a good audit of the server contract.
- 2026-11-02 batch (S17-28..S17-40): running several test suites at once exhausts PostgreSQL connection slots and the pools
  then wait with no timeout (one A3 run hung 606 s): run one suite at a time. The dispatcher role may read `claimed_at`
  but not `finished_at` on `work_item` (column grants), so cross-tenant health checks use `claimed_at`. Row security is
  forced on `work_item`: a raw owner-role UPDATE in a test silently changes nothing, so assert the update count.
  A one-shot simulator fault is eaten by the runner's fresh read: aim faults at the call they are meant for.
- GitHub Actions has not run since 2026-10-29: every job stops with "recent account payments have failed or your
  spending limit needs to be increased" (main and PR #30 alike). Local `npm run ci` is the only gate until the
  owner fixes billing; PRs cannot show green checks until then.

- Spike: the lock step of a claim must repeat the full eligibility rule (READ COMMITTED re-check), or a second
  dispatcher re-claims live work; fair order is least-recently-served tenant within a priority class.
- A3: a pool must claim only the kinds it has registered (rolling deploys).
- Kysely creates its driver lazily: `Database.close()` before first use is a no-op, so shutdown tests must use the pool first.
- Kysely 0.29 refuses statements on a finished transaction; pinned by an A1 test.
- Standard policy form uses `nullif(current_setting('app.tenant_id', true), '')` (05f implementation note).
- The change-feed watermark (`pg_snapshot_xmin`) is cluster-wide: a long transaction anywhere delays numbering for
  every tenant; mitigated by statement and idle-transaction timeouts and the 60 s alert.

## Owner-decision list (draft, finalised at the stage close)

**CLOSED 2026-11-03.** The owner took the recommendation on every item below and on every open question in the task
files ("go with recommended"). The answers, with the one recorded change (PADR-071: second factor for tenant admins
and operator access), are in `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` §7. Owner actions and facts still owed,
each with the milestone that needs it, are in 05f §7.3; none blocks M1. The items below are kept as the record.

1. Confirm PADR-069 (stack choices and the own dispatcher). Recommendation: yes.
2. Correction to PADR-069 item 2: TypeScript 5.9.3 instead of 6.0, because openapi-typescript 7.13 only supports
   TypeScript 5.x; move up when the tools support it. Recommendation: yes.
3. GitHub (Q-054): DONE, repository connected, CI green on main (Node 24 and 26). Still open: CodeQL (needs a code-security plan or a
   public repository; then set `CODEQL_ENABLED=true`) and a required `release gates` check on `main` (needs GitHub Pro or public).
   Recommendation: public repository only after a secret and personal-data review; otherwise buy Pro.
4. Create the AWS accounts (production, non-production, backup; Hyderabad enabled) when ready, for list (b).
5. Accept PADR-070 (staff UI: shadcn/ui as the owned foundation; 21st.dev as a vetted source; Vite SPA; design
   system, states, client privacy rules; UI0 alongside Stage 17). Recommendation: yes. If no: say which part to change.
6. PADR-057 C amendment: add the UI gates (axe, keyboard flows, own-origin requests, screenshots, bundle budget,
   token contrast). Recommendation: yes. If no: UI quality depends on review alone.
7. Q-056 staff-UI languages at launch. Recommendation: English at launch, built i18n- and RTL-ready and tested;
   Arabic added when a customer needs it. If Arabic is required at launch: translation and RTL review join UI0 and M1.
8. Product name and logo for the staff UI (placeholder until supplied). 21st.dev membership: not yet (free tier is
   enough for UI0).
9. WITHDRAWN 2026-10-24 (audit is clean, S17-20 closed). Was: dependency audit gate (S17-20): new high advisory GHSA-vfj7-8cjw-p6xm in braces 3.0.3, reached only through
   graphile-migrate (development tool); no fixed version exists. Options: (A) gate production dependencies at high and
   development dependencies at critical; (B) keep the high bar for everything and add a written, dated exception for
   this one advisory (reviewed weekly, removed when a fix ships); (C) leave the gate red until upstream fixes it.
   Recommendation: B — development tools run in CI next to secrets, so a high advisory there should still stop the
   build by default; this one needs attacker-controlled glob patterns, which our own migration paths are not.
   If C: every CI run stays red and real failures hide behind it.
10. PADR-071 (ACCEPTED 2026-10-23 by the owner; was proposed 2026-10-22): staff sign in with the platform's own e-mail one-time code at launch,
    behind an identity-provider seam; Keycloak becomes a later provider. Amends PADR-010, 039, 044, 068 and 069 item 10;
    single factor, so PADR-039's MFA/AAL2 is not met (recorded launch exception). Third-party apps (PKCE) leave launch
    scope. Recommendation: accept, and require a passkey or authenticator app for tenant admins and operator support
    access. Open question: tenant admins and operator access, e-mail code only (like today's system) or a stronger method?
    Built as S17-09 (no CI Keycloak container). Still open: tenant admins and operator access, e-mail code only or a stronger method?

17. **DECIDED 2026-11-29: accepted as drafted.** PADR-082 (drafted 2026-11-28, `05f` §16): M6 workflow rules — which starter templates are notification
    types (point 1), what counts against the automation allowance (point 2), confirm-by-reply scope on Scheduling vs
    Unite Locations (point 3), the attempt-before-the-provider-call rule given Gallabox has no idempotency key
    (point 4), the terminal state `withheld` for A2-F (point 5), the 14-day duplicate watch (point 6). Recommendation:
    accept as drafted — each point narrows the gap by the smallest change to an already-accepted rule. Owner note
    the drafter raised: Gallabox has no idempotency key, so a crash after a send with no stored id ends as "not
    sent" plus an alert and a staff Task, never an automatic resend.

18. M6-03 (built 2026-11-28): two small items for the owner. **(a) DECIDED 2026-11-29: yes, `platform.workflow_version` added to `APPEND_ONLY` with a mutation case (`a1-tenant-isolation.test.ts`); `workflow_run_step` left out because it is pruned at 90 days.** (a, original wording) Add `platform.workflow_version` and
    `platform.workflow_run_step` to the `APPEND_ONLY` list in `tools/checks/db-catalog.ts` (today their
    immutability is proven by the grant and a test, not by the catalog gate — changes to `tools/checks/` need
    your approval). Recommendation: yes, both tables are append-only by design. (b) PADR-051 (`05d` 170) says run
    facts are "kept 13 months", but that cannot be read as the per-step history table, which the same decision
    (`05d` 113-118) prunes at 90 days. Recommendation: `platform.workflow_run` (and so the `rv_workflow_run_fact`
    view over it) is pruned at 13 months; `platform.workflow_run_step` (the per-step detail) at 90 days. M6-11
    builds both pruners and needs this settled first. **(b) DECIDED 2026-11-29: as recommended — `platform.workflow_run` and the `rv_workflow_run_fact` view kept 13 months, `platform.workflow_run_step` 90 days. M6-11 builds both pruners to these numbers.**

19. **DECIDED 2026-11-29: accepted.** During a rolling deploy, older app copies run workflow steps from the live definition, so a republish in that window can change in-flight runs on those copies (M6-03 migration review, medium). The owner accepts the risk: the window is minutes and republishing during a deploy is rare.

20. M6-05 (built 2026-11-29), **PADR-083 (DECIDED 2026-11-29: accepted as drafted, `05f` §17)**: `TriggerDef.onLateEvent: 'skip' | 'start'`, and a pause HOLDS runs instead of ending them. PADR-051 (`05d` 88) says a late event "cannot start a run on stale data". Read literally for every trigger, a `booking.created` event consumed after a reschedule would be skipped and the reminder never created (ordinary consumer lag). So each trigger declares its own policy: transitions skip, creators start (their run re-reads the record before every step). A narrowing of the literal text, not a change of intent. Recommendation: accept. If no: every late event starts nothing, and a reminder can be lost whenever a booking is moved before the consumer catches up.


21. **CLOSED 2026-11-29 (M6 slice D, migration 000042).** M6-04's blocked conditions are now the real run state `blocked` (reason `blocked_*`, or `chain_depth_exceeded`), audited and logged; only the notice to the workflow owner still waits for M6-10.

22. M6-04 (found 2026-11-29): **the typed field index can go stale.** Switching a field's `filterable` flag on after values exist leaves those records with no index row; switching it off and on leaves an outdated row. A workflow condition (and a list filter, before it) would decide on a missing or old value. Nothing rebuilds the index when the flag changes. Recommendation: close it in the `000042` slice (a rebuild from each module's stored values, or an `indexed_since` column that makes a condition block for records written before it). Until then: do not change `filterable` on a field a published condition uses.

23. **DECIDED 2026-11-29 (PADR-084, `05f` §18):** run history retention: finished runs and run facts 13 months, step lines 90 days, the action log deleted with its run. `tools/checks/db-catalog.ts` now has a `NO_UPDATE` list (the action log: never rewritten, may be deleted by the pass) with a mutation case. Owner approved the catalog change and the three ages.
24. M6-09 (built 2026-11-29): the plan resolver is a stub, every tenant is on plan 1 (10,000 actions a month) until billing; the counter is soft (can overshoot by the actions in flight); the notice to the tenant admin is an audit row and a log line until `notify_staff` exists (M6-10). Recommendation: accept. If no: a lock on the counter makes it exact and serialises each tenant's actions.
25. **DECIDED 2026-12-03: PADR-086 ACCEPTED as drafted (`05f` §21) — a closed list of tenant tags owned by the Contact module, `contacts.manage`, and a "list" is a saved view filtered by tag. One expand-only migration in `current.sql` for the owner to `db:commit`; the number is taken at commit time because M7's unmerged branch holds 000045. The custom-field alternative was declined (a merge loses the loser's tags). Built as M6-10 slice 3.** Original wording: **PADR-086 (drafted 2026-11-30, PROPOSED, `05f` §21): Contact tags and what "list" means.** `tag_or_list` has no entity behind it. Recommendation: a closed list of tenant tags owned by the Contact module, governed by `contacts.manage`, and a "list" is a saved view filtered by tag; one expand-only migration (000045) that you commit. Alternative: a yes/no custom field per tag (no migration, but a merge loses the loser's tags). Until you decide, `tag_or_list` stays declared and unbuilt, and M6-10 stays PARTIAL.
26. **DECIDED 2026-12-03: accepted as recommended, all of them.** M6-10 readings to accept or change (none changes an accepted decision; full text in `docs/build/TASKS-M6.md` M6-10): a template is chosen by name and language, not by id; four approved message fields (first name, date, time, clinic name); one send per attendee; publishing `send_message` needs `conversations.manage`; a transactional step that cannot send ends the run and makes ONE `deadline` Task per visit (so a clinic with many patients without a phone gets one Task each); a marketing step that cannot send is skipped and the run goes on; a working day is a day with business hours that is not a holiday; `notify_staff` is an admin-alert Task (no notice store); `assign` picks by role id, rotates from the audit trail and leaves an already-assigned record alone. Recommendation: accept all.
27. **ACKNOWLEDGED 2026-12-03 (owner): accepted as written; the named later fixes stay later fixes.** Limits you should know (M6-10): the `assign` rotation is read from audit rows, so audit retention would restart it fairly, and its turns query has no dedicated index (a partial index or a small pointer table is the later fix, a migration); after a reminder is queued, a moved visit makes a staff Task, and the finished run does not send the new time itself; M6-12's cancellation notice must read cancelled attendees, which the current `send_message` does not.
28. **DECIDED 2026-12-03: amend the wording, not the code — PADR-082 point 4.1 now reads `queued` then `pending` (`05f` §16 point 4.1, amended; the `submitting` references in point 3 follow it). No code change.** Original wording: **PADR-082 point 4.1 names the attempt states `pending` then `submitting`; the built send path (M4-07, PADR-081 item 6) uses `queued` then `pending`** and has no `submitting` state. This was recorded as a reading; the independent review says it is a different name for a term you accepted, so it needs your word. Recommendation: amend point 4.1 to say `queued` then `pending` (changing the built M4 code to add a state would be a larger, riskier change with no safety gain). If you want `submitting`, say so and it becomes a task.
29. **DECIDED 2026-12-03: build the first triggers — added as task M6-22 (booking created, rescheduled, cancelled; Contact created), to be built before M6-19 and M6-20.** **No workflow can run in production yet.** Production registers no trigger (M6-04: the trigger events no module emits as business events are not built), so no workflow can be published there, and every M6 action proven so far (send, notify, assign, tasks in working days) is proven in tests only. Recommendation: make the first triggers (a booking created, rescheduled, cancelled; a Contact created) an explicit M6 task before M6-19 and M6-20, which cannot be called passing without them.


11. Stage close result (2026-10-24): close Stage 17 as BUILT, NOT READY. Recommendation: yes; finish the gaps below as the first
    tasks of M1 planning, no AWS needed. If no: say which PARTIAL proofs must close before the stage is called closed.
12. Ledsak comparison gaps (2026-10-25): scope IP Restrictions and Product Catalogue into M9 (both are tenant settings
    features). Recommendation: M9 for both. Custom Entities is later-stage. Full comparison: `docs/status/LEDSAK_COMPARISON.md`.
13. Config-driven 4-level navigation framework (2026-10-25): owner provided the spec (Module > Group > Page > Tabs).
    Implement as the first task of M1 UI work, before building screens. Recommendation: yes; the spec is recorded in
    `docs/build/TASKS-UI0.md` and `docs/status/LEDSAK_COMPARISON.md`.
14. Industry-neutral SaaS branding (2026-10-25): the product is not healthcare-specific. Navigation labels, routes and
    settings use generic CRM terms (Leads, Deals, Contacts, Activities), not healthcare terms (Patients, Bookings,
    Enquiries). The dental vertical is a configuration layer, not the core identity. Recommendation: yes.
15. PADR-070 §1 recorded change (2026-11-02, owner decision at UI0-09): keep React Router 7 (data mode, 7.18.5) instead of
    TanStack Router; IDs-only route test, `requireSession` loader and fixed titles replace typed params; search text never in
    URLs (PADR-053; the navigation spec's "search = query parameters" line changes). Recommendation: yes, and plan the
    React Router 8 upgrade as a small dependency task (7.x still gets security updates). If no: about a day to switch routers.
16. PADR-073 (proposed 2026-11-02, S17-27): M1 entry rule. M1 starts once every "close now" gap (S17-28 to S17-40) is
    closed; proofs whose remaining gaps are all milestone-bound or outside are recorded "PARTIAL – criteria met except
    milestone-bound gaps"; each such gap is a named task in the milestone that owns it and closes before that exit;
    A2, A3, A5, A11 (no later re-run in claude/14) reach PASS before M1 exit or bind each gap to a task; every proof PASS
    before production go-live. Recommendation: accept. If no: M1 waits until features that M1-M8 build exist (a loop).
    Triage questions for the owner (recommended answer first): (a) staff invite e-mail (closes A2 C3) in M1, not M9;
    (b) mark PADR-071 accepted in 05f (STAGE17 says accepted, 05f still says proposed); (c) approve the `crm_router`
    allowlist in `tools/checks/db-catalog.ts` (A1); (d) keep the A6 criterion-8 check as a test in the release gate,
    not a `tools/checks` gate; (e) the engine acts as the system at delivery, no publisher Membership re-check (A4 h),
    decide before M6; (f) Meta facts before M4: webhook body maximum and whether a wamid encodes the phone number;
    (g) Unite sandbox access for the live A9 proofs before M3 exit.

## Stage close (S17-19, 2026-10-24)

Independent review (fresh agent, ran the proof tests 4 times, 326/326 green each) found four proofs overclaimed.
Corrected in PROOFS.md. Result at the review: **PASS: none. PARTIAL: A1-A11 all.** After S17-21: A5 PASS (platform level); the rest PARTIAL. List (b) B1-B13 not run. Development readiness: **NOT READY**.

Gaps, critical first (each closes with tests, no AWS):
1. A9 (critical): rebuild the proof as pipeline tests (sync, diff, held reminder, `missing_in_external`, grace hold, conflict refused,
   cancel not sent, no blind retry, request splitting); simulator "full mode" must differ from partial. Remove tautologies.
2. DONE 2026-10-24 (S17-21). Was: work queue is not wired in production (`http/main.ts` registers one kind, no `WorkerPool` runs). Wire pools and register every
   kind; add a test listing the real registry (fixes A3 CI criterion).
3. A3: platform `outcome_unknown` state or reword the criterion; real 15 s/25 s bulkhead timing measured from enqueue.
4. DONE 2026-10-24 (S17-21): A5 `CursorExpired` is a 410 `ProblemError`, tested through HTTP; suspension tested. A5 back to PASS (platform level).
5. PARTLY DONE 2026-10-30 (S17-26): webhook route, sweep (fake lister), paused-tenant processing, re-categorization hold and opt-out are built and tested; still open: deadline tasks and admin alert (task model), real Meta lister and WhatsApp traffic alert and `scheduleSweep` caller (M11), webhook rate limit/event cap, wamid in the parked table (owner question: does a wamid carry the phone number?), alert when the sweep keeps failing, a view/alert for `outcome_unknown` items, a later migration that validates `work_item_state_check`. Original note (A10 needed new features, not only tests; checked 2026-10-24): the webhook route does not exist (so 'rejected before storage' cannot be tested through HTTP); the sweep of lost webhooks needs a vendor-listing call (Meta leads) that is not built; template re-categorization needs a migration (the app cannot update `meta_category` today) and the deadline-task model; a paused-tenant test needs a consumer that holds work for it. Plan: build these with the M-milestone that owns each feature and keep A10 PARTIAL until then. Original list: a real sweep for lost webhooks; paused-tenant check that can fail; template re-categorization test; route-write role.
6. A8: funnel read for attendance; HTTP-level 409/422. A7: phone cross-format; fix the weak phone test. A2: job running at removal.
7. A1: router role "routing identifiers only" in the catalog. ~~A4, A6, A11: gaps already listed in PROOFS.md.~~ DONE 2026-10-27 (S17-25): A4 gaps (b) version-compare and (e) depth-limit silent skip proven by test; A6 gaps (d) enqueueRebuild wired, (f) 30 s cancellation proven (57014), (g) closed-month recomputation proven; A11 `capture-pg-log.sh` falls back to local PG log.

Lessons: a proof counted PASS needs a mutation check on its key assertion; tests that assert a value they just built prove nothing;
a code comment claiming a CI check exists must be verified (registry.ts).
S17-26 lessons: a mutation made with `sed` can silently not apply (code reformatted onto several lines) - confirm the break took effect; "current.sql must be empty on main" is in the migration rules but no CI check enforces it (the migration-reviewer found current.sql non-empty on main); the build's `SUPPORTED_SCHEMA.min` must rise with any migration the build needs.

Own-words checks: Testing 3/4, Observability 3/4, Liveness 3/4; UI0-01 not yet asked.

Decisions this stage: PADR-069 (recorded, awaiting confirmation), PADR-070 (proposed), PADR-071 (accepted), PADR-072 (proposed), PADR-073 (proposed 2026-11-02, M1 entry rule). Next number PADR-076 (PADR-074 and PADR-075 accepted 2026-11-12: A2 and A11 amendments).

## Ledsak comparison (2026-10-25)

Full comparison in `docs/status/LEDSAK_COMPARISON.md`. 121 screenshots analysed from `ledsak-ui/manifest.json`.
Results: 13 modules EXCEED, 2 MATCH (messaging channels, templates), 3 minor gaps (IP restrictions, product
catalogue, custom entities — none architectural). Settings screenshots confirmed as tenant-admin views, not
platform admin; maps to our M9 (tenant settings). Owner confirmed: Ledsak is the feature baseline; our CRM
must match or exceed every capability with better UX.

Three gaps to scope:
- IP Restrictions → add to M9 as a tenant setting (PADR-017 classifiable)
- Product Catalogue → add entity to M1 or M9 (field catalogue and RLS patterns support it)
- Custom Entities → vertical-extension seam (PADR-026) exists; tenant-facing UI is later-stage

Owner decisions recorded:
- Not using Keycloak OIDC (PADR-071 accepted 2026-10-23; e-mail OTP at launch, Keycloak as a later provider)
- Config-driven 4-level navigation spec provided (Module > Group > Page > Tabs)
- Industry-neutral SaaS (not healthcare-specific branding)

## Environment notes

- The Stage 17 workspace could not reach Docker Hub, Quay, Maven Central or nodejs.org; it ran PostgreSQL 18.4 from
  npm-packaged binaries and Node.js 22.22. On a developer machine use `docker compose up -d` (PostgreSQL 18 and
  Keycloak) and Node.js 24 LTS.
- Table types in `src/platform/db/schema.ts` are hand-written; switch to generated types (kysely-codegen) once
  the M0 schema settles.

11. A10 follow-ups (S17-17b), owner decisions: (a) crm_app can still insert routes, so the database cannot enforce
    "only the vendor sign-in callback creates routes" — move route writes to a narrow role, or accept the risk;
    (b) the `crm_router` allowlist in `tools/checks/db-catalog.ts` (release-gate change); (c) PostgreSQL 16 accepted
    in `tools/dev-setup.ts` and a `uuidv7` stand-in in `tools/db/` — recommendation: revert to PostgreSQL 18 only;
    (d) public hosted-form key lookup without a tenant in the request; (e) opt-out can be undone by the app role.
**M4 close (2026-11-22, branch `m4-settings-close`, not merged, no `prod` release):** M4-10 (WhatsApp settings API and screens, migration 000039 section 12), M4-11 (A1 M4 coverage, A3/A5/A10/A11 five times each) and M4-12 (simulated day, composition test, independent milestone review) are built; the reviews' real gaps are fixed (the Gallabox webhook was not mounted in production, inbound threads ignored the connection's Location, status webhooks and the consent mirror were not wired). Open for the owner: `docs/status/M4-CLOSE.md` section 5 (db:commit of 000039, A10 proof narrowing, Q-042, reminders and marketing producer in M6, bundle limit, PADR-078, production secret store). PADR-081 is ACCEPTED (2026-11-21); the next decision number is PADR-082.
