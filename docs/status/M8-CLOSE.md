# M8 Search — close note (2026-11-16, branch `m8-search`, NOT merged)

Written by Claude Code at the end of the first M8 build session. M8 is **built except two items** (the held-records page and erasure review screens of M8-10, and the milestone exit steps). Nothing here is released: `origin/m8-search` exists on GitHub but only at an early commit (09527b3, pushed by someone else); the newer 60 commits are local only, so push before the machine is lost, and `migrations/current.sql` holds migration 000037 (the owner's `db:commit`; `current.sql` must be empty on `main`).

## 1. What was built

M8-01 benchmark; M8-02 migration and the word-character proof; M8-03 ranked two-stage name search; M8-04 packs, version stamp, rebuild job; M8-05 phone formats and PIN per clinic; M8-06 tiers, searchable fields, named-field filter; M8-07 held search and the sweep over free text; M8-08 autocomplete, per-user rate, telemetry; M8-09 Companies and Leads; M8-10 the top-bar search box (not the held page or the review list); M8-11 A1 coverage and proof re-runs (done: A1, A3, A5, A7, privacy scan five times). Evidence per task: `docs/build/TASKS-M8.md`. A7 row: `docs/status/PROOFS.md` ("M8 re-run").

## 2. Gates (full local `npm run ci`, quiet machine, 2026-11-16)

Green: lint, types, boundaries, repo rules, knowledge index, dependency audit, migrations and catalog, backend tests (163 files, 2,637 tests), web build, privacy test, OpenAPI lint. **Red: the web bundle budget** (420.72 kB against 420 kB; the owner decides) and **one browser test per run** (`calendar-people`, a different test each time, each passes alone: the known load flake; in the last run it was the "Add anyway" and then the picker-states test). The GitHub checks and oasdiff on the whole branch were not run (billing); oasdiff ran clean in docker on the Companies and Leads change.

## 3. Reviews

Migration review (2 mediums fixed), isolation audit of M8-02 to M8-06 (2 highs, 1 medium fixed), independent review of M8-01 to M8-06 (3 highs, 4 mediums: fixed or recorded), details in `TASKS-M8.md` "Reviews". **Not run:** an isolation audit of M8-07 to M8-09 and the `ui-reviewer`; do these first next session.

## 4. Gaps, critical first

1. No critical gap for the A7 criteria on product code. The held-records page and the erasure review list have a backend but no screen.
2. A Contact rename reaches its Leads' search rows only through the hourly rebuild (up to an hour of the old name).
3. Held Leads are hidden by the route check, not by the row; `findHeld` does not list them.
4. Typo search misses three short-word misspellings (known, tested).
5. The search cursor shows the last candidate's id and rank (low, audit L1).
6. Service accounts and Location-scoped `retention_hold.view` holders get 403 on the held search.
7. The cap of 4 concurrent searches per tenant is not built (no primitive).
8. Free text of mixed scripts is normalised as one script.

## 5. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Approve and commit migration 000037 (`npm run db:commit`) | Commit after reading the migration review in `TASKS-M8.md` |
| 2 | Accept PADR-080 (no index under RLS, two-stage scan, token-table trigger) | Accept |
| 3 | The web bundle budget (420.72 kB against 420 kB) | Raise to 425 kB |
| 4 | 60 searches a minute per user (new value; Q-051 open) | Accept and record with PADR-022 |
| 5 | A Lead is found only when its Contact is visible to the caller | Accept |
| 6 | Accept the three typo misses | Accept |
| 7 | The clinic reviews `docs/status/SEARCH-VARIANT-SEED.md` | Schedule before go-live |
| 8 | Which Indic scripts after Devanagari | On demand, as packs |
| 9 | The database must be owned by `crm_owner` (infra requirement of the pg_trgm wrappers) | Record for the AWS set-up |
| 10 | How to merge: GitHub already has six branches besides `main` (limit five: `m8-plan` is a duplicate of `m8-search`'s early part) and the 60 newer commits are unpushed | Retire `m8-plan` (after merge) and one older branch with `npm run branches:retire`, push `m8-search`, open one PR |

## 6. Next session

Run `isolation-auditor` on M8-07 to M8-09 and `ui-reviewer` on the search box; build the held-records page and the erasure review list (M8-10); fix what they find; run `independent-reviewer` on the milestone; then `/stage-close M8` and the owner's merge.

Current session: M8 build (M8-01 to M8-09, the search box of M8-10, proof re-runs of M8-11)
Next session: M8-10 held-records page and erasure review list, then M8-12 exit
