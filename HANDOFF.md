# Handoff: M1-15 built and reviewed (5 rounds, SAFE TO MERGE), not committed — on branch m1-15-list-filters-saved-views

## Goal
Build the CRM platform's M1 milestone task by task (`docs/build/TASKS-M1.md`), one task per session: plan, build
with tests, run gates, get reviewed, commit, merge to `main`, retire old branches, move on.

## Done
- M1-15 (List filters and saved views) fully built and reviewed on branch `m1-15-list-filters-saved-views`
  (created from `main` at commit `75575cf`), **not yet committed** — the owner asked to review before any commit.
- New: `src/platform/views/index.ts` (saved views, greenfield), `platform.saved_view` table in
  `migrations/current.sql` (appended after M1-14, schema stays 27 — one pending schema number for the whole
  stacked file), `GET /v1/inquiries` gained a `field_id`/`eq`/`gte`/`lte` custom-field filter,
  `src/modules/inquiry/commands.ts` gained `listInquiriesByIds` and `visibleInquiryIds`,
  `src/platform/fields/index.ts`'s `queryFieldIndex` gained an additive `recordIds` restriction.
- `isolation-auditor` ran **five rounds** on this task, final verdict SAFE TO MERGE. Round 1: 7 findings (free
  text in a URL as a filter value; a shared saved view exposing filter values to a viewer who can't read the
  field; a broken `queryFieldIndex` paging contract; weak A6 test permissions; missing isolation tests; raw
  500s on bad input; misc doc/process items) — all fixed. Round 2: confirmed those fixes, found ONE required
  issue (a count-leak side channel in the custom-field filter) plus 6 low-severity follow-ups — the 6 fixed
  immediately, the required one took two MORE wrong attempts (reordering a completeness check) before round 3
  named the real defect (the typed index's 200-row cap was applied across the WHOLE TENANT before any
  Location/hold narrowing, inside the shared query itself — no amount of reordering a check that runs AFTER
  that could fix it). Round 4 confirmed the real fix (push the Location/hold-narrowed candidate set into the
  query BEFORE its cap, via a new `recordIds` parameter) and found one more required issue (a 500 once a
  viewer's scope holds ~65,000+ Inquiries — a Postgres bind-parameter limit, not a leak) plus two low findings
  (a per-Location retention-hold permission was checked too conservatively; the completeness check used a
  stale/approximate count instead of the exact one). Round 5, narrowly scoped to those three round-4 findings,
  confirmed all fixed. Full detail in `docs/build/TASKS-M1.md` M1-15, "N1, in three attempts".
- `migration-reviewer`: verdict COMMIT, two low fixes applied (dropped a redundant index, added `revoke all`).
- `npx vitest run`: 1162/1162, confirmed clean on a fresh run (after retrying past the known local flake, see
  below). `npm run ci`: all gates green on the final run. `npm run typecheck`/`lint`/`boundaries`: clean.
  `docker run tufin/oasdiff breaking` against `main`: no breaking changes.

## Key decisions
- **A6 drill-down criterion is PARTIAL — owner accepted this 2026-11-10.** The composition that would close it
  is proven sound in tests, but `drillDownFunnel` itself is unchanged (no live route exists, same as before
  this task). The owner chose to accept PARTIAL with a named M7 follow-up (wire a live route to the
  already-proven composition) rather than close it now with real funnel-cell list filters (bigger than this
  task). See `docs/build/TASKS-M1.md` M1-15 and `docs/status/PROOFS.md` A6 row.
- **M1-14 and M1-15 must be committed together as one `000027`** if/when the owner runs `db:commit` — both
  share the same pending schema number. Committing M1-14 alone first would require M1-15 to move to 28.
- **A hard lesson from this task, worth remembering**: my own first fix for the count-leak finding looked
  correct to me and passed its own test, twice, before an independent reviewer found it was still wrong both
  times — the test itself wasn't strong enough to tell a correct fix apart from an incorrect one (it never
  forced actual truncation). Self-verification was not enough for this kind of cross-scope correctness issue;
  only an independent, adversarial review caught it. Weigh that when deciding how much to trust a single
  reviewer pass on security-adjacent logic in future tasks.
- Pre-existing, unrelated CI flakiness found and investigated during this session, all tracing to resource
  contention in this local environment (many background processes run alongside the test suite here): the
  vitest step occasionally hits Postgres's local connection limit; the web build/Playwright step occasionally
  runs 20-30x slower and times out; once, the telemetry privacy scan found empty capture files even though the
  preceding vitest run reported all green. The connection-limit case reproduced identically on a clean `main`
  baseline (via `git stash`) before any M1-15 change existed — none of this is caused by this task, none of it
  is in STAGE17's known reds. Retrying the same command cleared it every time this session.
- `.claude/settings.json` was committed directly to `main` by the owner earlier this session (commit `75575cf`,
  pushed). `HANDOFF.md` stays uncommitted on purpose, as always.

## Files
- `docs/build/TASKS-M1.md` — full M1-15 write-up (evidence, all four review rounds, owner decisions needed).
- `docs/status/PROOFS.md` — A6 row updated to PARTIAL for gap (a) with the composition evidence.
- `src/platform/views/index.ts`, `src/modules/inquiry/{commands,routes}.ts`, `src/platform/fields/index.ts`,
  `src/platform/retention/index.ts`, `src/app/main.ts`, `migrations/current.sql`, `api/openapi.yaml` — the
  implementation.
- `test/saved-views-api.test.ts` (new), `test/inquiry-api.test.ts`, `test/proofs/a6-reporting.test.ts` — tests.

## Next steps
1. Owner: decide the A6 PARTIAL question above.
2. Owner: review the diff on `m1-15-list-filters-saved-views`, then say go/no-go for commit + PR + merge
   (per the release rule, this would normally auto-merge once green and reviewed, but the owner asked to look
   first this time).
3. After that: M1-16 is already done; next open M1 task is M1-17 (real change-feed endpoint and `entity_type`
   CHECK) or M1-18 (staff UI navigation framework) — check `docs/build/TASKS-M1.md` for the current `todo` list.
   Use `/next-task` to claim it.
