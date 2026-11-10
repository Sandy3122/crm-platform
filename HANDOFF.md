# Handoff: M1-18a built and reviewed, pull request waiting for the owner; next is M1-18b

## Goal
Build the CRM platform's M1 milestone task by task (`docs/build/TASKS-M1.md`), one task per session: plan, build
with tests, run gates, get reviewed, commit, merge to `main`, retire old branches, move on.

## Done this session
- Owner split M1-18 into **M1-18a** (navigation framework + shared record-screen kit) and **M1-18b** (the five
  record screens). Owner decisions: labels = a front-end default map behind one function (a seam, no backend);
  `permission` is carried in the nav config but nothing is hidden yet (the browser has no permissions source).
- **M1-18a** built on branch `m1-18a-nav-framework` (all `apps/web` plus docs, no backend, migration or OpenAPI change).
  Full detail, evidence, review fixes and named gaps are in `docs/build/TASKS-M1.md` under "### M1-18a". Summary:
  - `apps/web/src/nav/`: one config (`config.ts`) drives routes, sidebar, bottom bar (with a "More" sheet), breadcrumbs,
    record tabs, titles and the command palette; `entities.ts` generic labels; `labels.ts` + `label-overrides.ts` the seam.
  - `apps/web/src/records/`: `RecordDetail`, `RecordList`, `RecordProblem`, `useRecord`, `useCursorList`: loading,
    empty, error, not permitted (403), not found (404), erased (410), merged (301 followed, tab kept, note shown).
  - Dev-only demo `src/gallery/mock-records.tsx` exercises every state; tests in `tests/nav.spec.ts` and
    `tests/record-states.spec.ts` (axe in light, dark, right-to-left; keyboard; privacy).
  - A browser run found a real bug in my path joining (`//settings/...`); unit tests now catch it.
  - `ui-reviewer`: no high finding; 4 medium + cheap lows fixed; the reviewer was asked to confirm at the final commit.
- `npm run ci` green on the final code (13 gates, 1197 tests, 143 Playwright tests); bundle 213.6 of 250 kB JS.

## Waiting for the owner (the release rule stops me from merging by myself)
- `node tools/orchestrate/run.ts done M1-18` shows two FAILs: the 2 open boxes are M1-18b's (the script only knows the
  parent id), and the commit-author check is the known parsing bug (verified directly: all commits are Seeram Sandeep, no
  footers). Please approve the merge of the M1-18a pull request once GitHub checks pass.
- Local test database connection ceiling (peak 101 of `max_connections` 100): `npm test` fails 1-10 tests at random on
  `main` and on this branch. Named in `docs/status/STAGE17.md`. Raise `max_connections` or use fewer workers (owner's call).
- `.claude/rules/frontend.md` line 8 still says "Patients / Enquiries / Bookings"; decision #24 and
  `docs/ui/DESIGN_SYSTEM.md` §6 say generic labels. It is under `.claude/`, so I did not edit it.
- Command palette list: one axe rule (`scrollable-region-focusable`) is excluded for that element in the test, with the
  reason (React Aria virtual focus). Works by keyboard; axe cannot see it.

## Key facts carried over
- A6 drill-down criterion is PARTIAL (owner accepted 2026-11-10, M7 follow-up). A5 is PARTIAL overall (see PROOFS.md).
- `tools/orchestrate/run.ts` `done` author check has a parsing bug (not touched without the owner's say).
- Branch retention: after merge, branches besides `main` will be 6 (`m1-14-deal`, `m1-15-list-filters-saved-views`,
  `m1-16-checkbox-fix`, `m1-17-change-feed`, `m1-27-migration-commit`, `m1-18a-nav-framework`): retire the oldest with
  `npm run branches:retire -- <branch>` only after `main` is pulled and `npm run branches:ready` passes.

## Next steps
- **M1-18b** Contact, Company, Inquiry (Leads), Deal and Task (Activities) list/detail screens on the M1-18a kit (register
  each screen in `apps/web/src/nav/routes.tsx` `SCREENS` by path). Plan first. Things to decide there: Inquiry, Task and Deal
  rows carry contact ids, not names (no batch endpoint): lazy `getContact` per row with de-duplication, or an additive API
  field; a date helper with the Location time zone; a browser test that a merged record keeps its tab. Use `frontend-builder`
  and `ui-reviewer` with screenshots (light, dark, right-to-left). Watch the bundle budget (213.6 of 250 kB).
- Then M1-19 (two-tenant demo, depends on 18b), M1-20 (proof re-runs), M1-21 (stage close).

Current session: M1-18a Staff UI navigation framework and shared record-screen kit
Next session: M1-18b Staff UI record screens (Contact, Company, Inquiry, Deal, Task)
