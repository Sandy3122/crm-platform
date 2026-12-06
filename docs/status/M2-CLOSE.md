# M2 close — Scheduling and calendar (2026-11-14)

**Status: M2 is built, and it IS merged into `main` — pull request #81, merge commit `1c4820b`, 2026-11-14; the branch `m2-02-scheduling-config` was retired to the tag `archive/m2-02-scheduling-config`. It is NOT released to `prod`.** All tasks M2-01 to M2-15 have code, tests and reviews. The owner's list in section 6 (the gate-file approval, the three proposed decisions) is still open, and `prod` does not exist yet, so M2 has no release tag.

*Corrected 2026-12-05: this line used to say "NOT merged into `main`", which `git log main --merges` had already contradicted since 2026-11-14. The rest of the file was written before the merge and is unchanged.*

Written by the main session (Claude Code). Facts come from `git log`, `docs/build/TASKS-M2.md`, `docs/status/PROOFS.md` and the runs named below, all on 2026-11-14. The independent milestone review (an Opus reviewer that had not seen the work) said **"may close after five fixes"**; the fixes and where they are:

1. A test for "attended moves the funnel" over the real stack: `test/funnel-attended-e2e.test.ts`, 6 tests (done).
2. Status files made to match git: `docs/build/TASKS-M2.md`, this file, `docs/status/STAGE17.md` (done in this change).
3. Amendment records for the deviations from PADR-033, PADR-007 and PADR-061: PADR-076, 077 and 078 in `docs/decisions/05f_*.md` §10 to §12, status PROPOSED (done; the owner decides, section 6).
4. The demo walked on the real API and web app, and this file (done, section 3). The doctor demo is API-only; see the gap list.
5. `npm run ci` and the merge into `main` (section 1; the merge waits for the owner).

## 1. Gates

Local release gates, `npm run ci`, run 2026-11-14 on the branch:

- First exit run: every gate PASS except two, and both were caused by the run itself, not by the code. The unit and proof suite: **127 files, 2030 tests passed**. The web browser suite had 10 failures while the computer was asleep (two tests lasted about 50 minutes) and the telemetry privacy gate failed because other agents' test runs wiped its capture folder while CI was running. The failing web specs, run alone, gave **94 of 94 passed** (`theme`, `top-bar-locations`, `session`, `settings`, `settings-team`).
- Clean final run: computer kept awake, nothing else running: every gate PASS except one browser test. Unit and proof suite **128 files, 2036 tests passed**; browser suite **1382 passed, 1 failed** in 9.9 minutes. The one failure was a timing assumption in `lead-book.spec.ts` (the happy-path test read the availability call before the free times had loaded, under load); it passed 3 of 3 alone, and the test now waits for the free times first (commit `990ebed`). The full browser suite was not run a third time after that one-test fix.
- Earlier on the same branch: the run of the M2-02 to M2-09 work (1793 of 1794 backend tests, one known load flake) and the two flakes fixed since: `test/contact.test.ts` and `test/proofs/a1-m2-coverage.test.ts` read the change feed after 20 quick tries; the sequencer numbers entries only when no older transaction is open anywhere in the cluster, so under load the read came too early. Both now wait for the sequencer (commit `ac76911`).
- `max_connections` is now 200 (compose and the local script; the Docker Postgres was recreated, data kept), which was the cause of the old "too many clients" random reds.
- Bundle (gzip): entry 168.76 of 170 kB, all JavaScript 391.06 of 395 kB (the owner raised it from 380 on 2026-11-14), CSS 12.26 of 50 kB.
- Migrations on the branch: 000030, 000031, 000032, 000033, all committed (the owner approved each `db:commit`); `migrations/current.sql` is empty.
- oasdiff against `origin/main`: no breaking change (new paths and enum values only). One line in `api/oasdiff-ignore.txt` (M2-08, the `treating_doctor` enum value) is a gate file and **needs the owner's approval** before the merge.

## 2. Readiness evaluation

Proofs (the full text is in `docs/status/PROOFS.md`; each ran five times in a row at the exit, all green):

| Proof | Result | Note |
|---|---|---|
| A1 Tenant isolation | PARTIAL – criteria met except milestone-bound gaps | New: 11 M2 tables, 34 routes (foreign, unknown and malformed ids answer the same status, headers and body, with a control on the other tenant), 12 body/query-id cases, the change feed: `test/proofs/a1-m2-coverage.test.ts`, 70 tests. Nine M1 route tests were upgraded from status-only to full-response comparison. No leak was found. |
| A4 Workflow engine | PARTIAL | Regression re-run only; no change in M2. Gap (i) is not closed by the attendee-cancel route. |
| A8 Double booking | PARTIAL – criteria 1 to 6 pass | 38 tests, the concurrent ones five times. HTTP-level 409 and 422 are closed (`test/booking-api.test.ts`). The funnel half of criterion 6 is now proven end to end in `test/funnel-attended-e2e.test.ts`, not in the A8 file. |

M2 exit criteria (claude/14 §4) against the evidence:

| Criterion | Evidence | Verdict |
|---|---|---|
| A8 on product code | the A8 file, `booking-api.test.ts` (20 concurrent identical requests: one 201, the rest 409), five runs | PROVEN |
| Scheduling Location: book, drag, mark attended, funnel moves | live walk (section 3), mocked-API specs for the drag, `funnel-attended-e2e.test.ts` | PROVEN, with the limits in section 4 (the funnel is a read view; no Reports screen exists, M7) |
| Unite Location: the same buttons return 422 | API: every scheduling write answers 422 and stores nothing (`booking-api.test.ts`, `dev-seed-scheduling.test.ts`); UI: the "kept in another system" words are shown after the attempt (mocked specs; the seeded Unite Location now has a resource and two imported bookings so the live path is reachable) | PROVEN over the API; UI proven against mocks |
| A doctor sees only treating patients, plus audited break-glass | `treating-scope-api.test.ts` (23), `break-glass-api.test.ts` (21), the seeded doctor in `dev-seed-scheduling.test.ts` | PROVEN AT THE API ONLY: there is no break-glass screen, and the booking, Scheduling and lead routes stay closed to a doctor (fail closed) |

Tests added in M2 (backend 2030 passing in the exit run; web unit 349; browser specs: calendar 41, move 47+, people 57+, lead-book 71, theme 10, plus the earlier ones). Reviews recorded in the task file: `migration-reviewer` for 000030 to 000033, `isolation-auditor` at the exit (verdict MERGE AFTER FIXES: F1 eligibility delete without the 422, F2 erasure left visit free text, F5 lock order, F8 dev seed guard; all fixed with tests, F4 documented), `ui-reviewer` (Opus) on every UI task with all findings fixed, the independent milestone review above.

## 3. The exit demo, walked on the real app (2026-11-14)

Real API on a spare port, real web app, Playwright browser, the rebuilt dev database seeded with `npm run seed:dev` (two synthetic tenants). Screenshots stay on this machine (git-ignored by the owner's decision).

| Step | Result |
|---|---|
| 1 Day and Week views with colours by service, closed holiday | PASS |
| 2 Booking sheet, Move dialog, move onto a taken slot refused in words | PASS |
| 3 Mouse drag with the ghost block, drop onto a taken slot refused with the page alert, block stays | PASS |
| 4 Group booking: add person, mark attended, remove, fill to 6 of 6, "full: add anyway?" prompt, over-capacity add with a reason (7 of 6) | PASS |
| 5 Attended moves the funnel | PASS for the read view (`platform.rv_funnel_inquiry` got booked and attended after the worker ran); the Lead's stage stays "Contacted" and there is no Reports screen yet |
| 6 Lead "Book appointment", link to the Lead, "Open in calendar" on the booked day | PASS |
| 7 Unite Location | PARTIAL then: the seed gave it no resource. Fixed in the seed (a chair and two imported bookings); API proof stands (422, nothing stored) |
| 8 India tenant in a fresh browser: IST times, no UAE data, UAE ids answer 404 | PASS |
| 9 Doctor persona | NOT POSSIBLE then (no doctor in the seed). Fixed: the seed now has a doctor per tenant (treating scope on Chair 1, break-glass, Location names); proven at the API |

What the walk found and what was done: React Aria console warnings in the Move dialog (fixed), a tooltip left after a drag (fixed), the refusal alert moving the grid (fixed, it is an overlay now), "Attended 3" unclear (reads "Attended 3 of 3"), IN demo on a Location that was not first in the list (the seed now puts it on the first-listed one) and an empty "today" (bookings now start today when the Location is still open). Also found and fixed on the owner's report the same day: **the light/dark theme could not be switched** (the user-menu items had no action); the menu and the command palette now set Light, Dark or System and remember the choice on this device (`apps/web/src/lib/theme.ts`, `theme.spec.ts`).

## 4. Gaps, critical first

**No critical gap is open.** No list (a) proof fails.

Open items that the owner should know (none blocks the merge unless the owner says so):

1. **Break-glass step-up is not built** (PADR-071 Decision 4 says a fresh sign-in code within 10 minutes). Required before any real tenant uses break-glass.
2. **The break-glass alert is a log event plus a counter that nothing exports.** Export or a log alarm before the first real tenant.
3. **No Contact search route.** The add-person picker lists loaded pages and filters in the browser. Needed before a clinic with thousands of Contacts uses it; recommended early M3.
4. **Relationship N is a constant (12 months) and there is no rebuild entry point;** the hold is a constant (10 minutes). Both become tenant parameters (PADR-076, PADR-078); the parameter registry needs `months` and `minutes` units.
5. **"Mark attended" and "Mark no-show" cannot be undone** (and attended moves the funnel). Either an undo route or add them to the confirm list in `docs/ui/DESIGN_SYSTEM.md`.
6. **No break-glass screen, and the doctor can use only the Contact routes** (bookings, Scheduling and leads stay closed to a doctor).
7. **The Lead page shows no linked bookings;** the Lead's stage does not move to "Booked" on its own (the funnel read view does).
8. A booking cannot change resource on reschedule (a drag stays in its own column); the Move dialog cannot list the booking's own overlapping times (availability counts its own occupancy). Both need a small backend change if wanted.
9. Quick booking from a **Conversation** is not built because no Conversation screen exists; it moves to M4 (PADR-078).
10. ar and hi strings do not exist (the catalogues are empty project-wide); right-to-left shows English words with a mirrored layout.
11. A group booking's cancel or slot text that names an erased person stays while someone not erased is still on that booking (the rule is in `test/erasure-booking-free-text.test.ts`).
12. 40P01 (deadlock) is not mapped to a retryable answer anywhere; the one known cycle was fixed by lock order.
13. Pen drag is allowed but untested; a time that occurs twice when clocks go back is not handled (UAE and India have none).

## 5. Decisions recorded in this stage

- **Proposed, for the owner (section 6):** PADR-076 (relationship projection refreshed in the booking transaction), PADR-077 (break-glass is a per-Contact grant), PADR-078 (reservation hold parameter, quick booking from a Lead first). Next number: PADR-079.
- **Taken by the owner in this stage:** one branch for all M2 backend tasks; the migration commits (000030 to 000033); `max_connections` 200, the `tools/orchestrate/run.ts` author-check fix and the `ROUTER_COLUMNS` confirmation (2026-11-14); the all-JavaScript budget 380 to 395 kB; screenshots never go to GitHub (git-ignored, untracked); recommended answers for the overbook prompt (offered after the API refuses), the removal route for attendees, own grid with React Aria drag, the front-desk dev user without `scheduling.manage`.
- **Taken by the agents under those answers (listed so the owner can overrule):** drag uses `useMove` from `react-aria` pinned at 3.53.1 (React Aria's drag hooks cost +22 kB; `useMove` +0.6 kB); a new backend action `POST /v1/bookings/{id}/attendees/{attendeeId}/cancel` (a removed person can be added again, the last attendee cannot be removed); week starts on Monday for every Location; the native date input.

## 6. Owner-decision list (one list; recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Approve the line in `api/oasdiff-ignore.txt` for the `treating_doctor` enum value (a gate file; M2-08) | Approve |
| 2 | PADR-076, PADR-077, PADR-078 (rows 9 to 11 in `docs/build/TASKS-M2.md`) | Accept all three |
| 3 | PADR-055 E (decision 8): add "first tenant whose Locations use Scheduling" to the recovery-replica trigger (05e:186), because region loss is now real data loss for Scheduling-owned bookings | Add it |
| 4 | Undo for "Mark attended" and "Mark no-show", or add both to the confirm list | Add them to the confirm list now; an undo route with the funnel later |
| 5 | Contact search route (`POST` with the text in the body) | Build early in M3 |
| 6 | Step-up before break-glass; export of the break-glass counters | Both before any real tenant |
| 7 | Make the top-bar Location button the Location selector (then every screen filters by Location) | Not yet; decide with the shared inbox |
| 8 | Merge the branch into `main` (a pull request), then release `prod` with the tag `release/M2` (and the missing `release/M1`) | After items 1 and 2 and green checks |

## 7. Project Knowledge documents to update at the next `/sync-knowledge`

- 05a lines 248 and 254 (PADR-007 break-glass wording), 05b lines 420, 421, 425, 437 (PADR-033 projection, N, rebuild), 05e lines 181, 185, 207 (PADR-061 hold and quick-booking entries): the exact new text is in PADR-076, 077 and 078.
- The decisions index and locator (new rows 076 to 078 once accepted); AGENTS.md "next number" is already PADR-079.
- `docs/ui/DESIGN_SYSTEM.md`: the calendar patterns (grid, Move dialog as the dragging alternative, page alert overlay) and, if accepted, the two attendance actions in the confirm list.
- `docs/ui/COMPONENT_POLICY.md` and `apps/web/COMPONENTS.md`: `react-aria` is a direct, pinned dependency now; the all-JavaScript budget is 395 kB.

## 8. Next stage

M3 (see `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4). Suggested first tasks before it: the Contact search route, the parameter units and the two tenant parameters, the relationship rebuild work kind. Run `/plan-milestone M3` after the owner has decided section 6.

Current session: M2-15 Exit: demo, reviews, proof labels, close
Next session: M3 planning (`/plan-milestone M3`), after the owner's decisions in section 6
