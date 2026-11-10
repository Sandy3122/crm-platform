# Handoff: M1-17 done and merged; main CI green; next is M1-18

## Goal
Build the CRM platform's M1 milestone task by task (`docs/build/TASKS-M1.md`), one task per session: plan, build
with tests, run gates, get reviewed, commit, merge to `main`, retire old branches, move on.

## Done this session
- Finished the M1-14/M1-15 cleanup from the previous handoff: committed migration `000027`, merged via PR #58,
  branch retention (retired `m1-11-inquiry`, `m1-11b-inactivity`). `main`'s CI was green going into this task.
- Built and merged **M1-17 (real change-feed endpoint and `entity_type` check)**, branch `m1-17-change-feed`,
  PR #59, merged `2026-11-10T08:11:56Z`. Full detail, evidence and reviewer findings in `docs/build/TASKS-M1.md`
  under "## M1-17". Summary:
  - Real `GET /v1/changes` route (`src/platform/http/routes/changes.ts`), replacing the A5 proof test's test-only
    `/v1/test-feed` route. Gated by one new permission, `changes.view` (tenant-scoped; the feed has no Location
    dimension).
  - Migration `000028`: CHECK on `platform.change_entry.entity_type`, listing the 10 values every M1 module
    actually writes through `recordChange` (contact, consent, relationship, contact_merge, company, inquiry,
    referrer, task, deal, conversation). `FeedEntityType` union added in `src/platform/feed/index.ts` so a
    forgotten widening is a compile error, not a runtime failure.
  - OpenAPI contract (`/v1/changes`, `ChangeEntry`/`ChangePage`) added, additive only (confirmed with `oasdiff`
    against `main`).
  - Closes `docs/status/PROOFS.md` A5 gaps (2) (410 on a real route) and (3) (`entity_type` CHECK). A5 gap (1)
    (real write paths) stays open per module (restore/migration tooling still has none).
  - Reviewers: `isolation-auditor` (SAFE TO MERGE; two low findings fixed — an over-bigint cursor now answers 400
    not a database-overflow 500; the isolation test strengthened to cover overlapping tenant `seq` ranges and
    independent purge points, not just "the other tenant has zero rows"). `migration-reviewer` (COMMIT AFTER
    FIXES, applied — corrected a wrong NOT-VALID/VALIDATE comment, the idempotency guard now also checks the
    constraint definition, matching the 000018/000019 pattern).
  - New named gaps recorded (not built, by owner-approved scope decision, same pattern as the A6 drill-down
    PARTIAL): per-entity-type/per-record visibility filtering on the feed (the decision doc's "entries the
    caller cannot see are skipped" — deferred to a later milestone); `merged_into` on merge entries (the
    survivor id isn't stored on `change_entry`, only on `contact.contact.merged_into`, contacts only); a
    scheduled purge job (`purgeFeed` still has no caller outside tests).
- Migration `000028` committed via `graphile-migrate commit` (owner approved first, per the standing rule) on the
  same branch before merging, so `main`'s "current.sql must be empty" CI gate stayed green through this merge —
  unlike the M1-14/M1-15 merge, which needed a follow-up PR to fix it.
- Branch retention: was at 6 branches besides `main` after the M1-17 merge; retired `m1-12-task` (oldest, fully
  in `main`). `npm run branches:check` → "all work is in main". Current branches besides `main`:
  `m1-13-conversation`, `m1-14-deal`, `m1-15-list-filters-saved-views`, `m1-17-change-feed`,
  `m1-27-migration-commit`.
- `npm run ci` green locally (13 gates), 3+ consecutive full-suite green runs (1167/1167); GitHub CI green on
  `main` after the merge (run 42780753472, "release gates" passed).

## Found and flagged, not fixed (owner's call, left alone)
- `tools/orchestrate/run.ts`'s `done <ID>` check has a parsing bug: it splits `git log` output on a `\x1e`
  separator but doesn't strip the newline `git log` inserts before each record, so every commit but the first
  fails a `startsWith` author check — a false positive. Verified directly with `git log --format` that all of
  this session's commits are correctly authored. Did not touch `tools/orchestrate/` without the owner's say.

## Key facts carried over
- A6 drill-down criterion is PARTIAL — owner accepted 2026-11-10, M7 follow-up noted. See `docs/build/TASKS-M1.md`
  M1-15 and `docs/status/PROOFS.md` A6 row.
- A5 is still PARTIAL overall (gap (1) open per module; the three new M1-17 gaps above are also open) — see the
  A5 row and the "closes in" table in `docs/status/PROOFS.md`.

## Next steps
Per `docs/build/TASKS-M1.md`, the only open M1 task left at this depth is:
- **M1-18** Staff UI: navigation framework and record screens (depends on M1-05, done). Config-driven navigation
  framework first, then Contact/Company/Inquiry/Deal/Task list/detail screens with every designed state. Bigger,
  UI-side; needs `frontend-builder` and `ui-reviewer` with screenshots (light, dark, right-to-left).
- M1-19 (two-tenant demo) depends on M1-18; M1-20 (proof re-runs) depends on M1-09, M1-12, M1-15, M1-16, M1-17 (all
  done now) plus M1-16's own acceptance boxes, which are still unchecked in the task file — worth a look before
  M1-20 starts. M1-21 (stage close) depends on all of the above.

Use `/next-task` to claim M1-18 and plan it before editing (per the normal workflow — plan mode, owner approval,
then build with tests).

Current session: M1-14/M1-15 migration cleanup, then M1-17 (real change-feed endpoint and entity_type check)
Next session: M1-18 (staff UI navigation framework and record screens)
