# M8 Search — close note (2026-11-18, branch `m8-close`)

Written by Claude Code at the end of the M8 close-out. M8-01 to M8-10 are built and merged (`m8-search`, PR #85) or on `m8-close`; M8-11 (proof re-runs) is done; M8-12 (this note and the milestone review) waits on the owner items in section 5 and the clinic's seed review. Nothing is released to `prod`.

## 1. What was built

M8-01 benchmark; M8-02 migration and the word-character proof; M8-03 ranked two-stage name search; M8-04 packs, version stamp, rebuild job; M8-05 phone formats and PIN per clinic; M8-06 tiers, searchable fields, named-field filter; M8-07 held search and the sweep over free text; M8-08 autocomplete, per-user rate, telemetry; M8-09 Companies and Leads; M8-10 staff screens: top-bar search box, Settings > Data > Held records, the Erase action and Settings > Data > Erasure review; M8-11 proof re-runs. Evidence per task: `docs/build/TASKS-M8.md`. A7 rows: `docs/status/PROOFS.md` ("M8 re-run" and "M8-11 re-run").

## 2. Gates (full local `npm run ci`, 2026-11-18)

Green: lint, types, boundaries, repo rules, knowledge index, migrations and catalog, tests, web build, privacy test, OpenAPI lint. **Red, all known:**
- Dependency audit: picomatch (21 high, inside lingui, graphile-migrate and vitest; dev tooling only; no non-breaking fix). Owner decision: wait for upstream upgrades or pin with overrides.
- Web bundle: 427.23 kB against 420 kB (entry 170.19 kB against 170). Owner decision (item 3).
- One browser test per run (calendar, calendar-people, held-and-erasure: a different one each time, each passes alone; the load flake). The held-and-erasure axe test was made deterministic (reduced motion, waits for the toast to leave) and passed 4 of 4.
The GitHub checks and oasdiff on the whole branch were not run locally (billing); oasdiff ran clean in docker on the Companies and Leads change.

## 3. Reviews

Migration review, isolation audit of M8-02 to M8-06, independent review of M8-01 to M8-06 (2026-11-16); isolation audit of M8-07 to M8-09 (a high found and fixed: Lead search leaked hidden Leads through the page cursor), `ui-reviewer` on the new screens (2 highs and 7 mediums fixed) (2026-11-18). Independent milestone review: see section 7. Details in `TASKS-M8.md` "Reviews".

## 4. Gaps, critical first

1. No critical gap for the A7 criteria on product code.
2. A Contact rename reaches its Leads' search rows only through the hourly rebuild (up to an hour of the old name).
3. Held Leads are hidden by the route check, not by the row; `findHeld` does not list them.
4. Typo search misses three short-word misspellings (known, tested).
5. Service accounts and Location-scoped `retention_hold.view` holders get 403 on the held search.
6. The cap of 4 concurrent searches per tenant is not built (no primitive).
7. Free text of mixed scripts is normalised as one script.
8. The erasure review list leaves out protected (clinical, health) text the eraser may not read, and does not say so (milestone review M2). Owner decision: who reviews protected mentions, or a notice in the list.
9. Not measured: p95 of the route and free-text queries; B8 (3x peak) is the go-live proof. Word-character proof on the managed database is a go-live item.

## 5. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Migration 000037 | Already committed as `migrations/committed/000037.sql`; `current.sql` is empty. Confirm you approved it |
| 2 | Accept PADR-080 (no index under RLS, two-stage scan, token-table trigger) | Accept |
| 3 | The web bundle budget (427.23 kB against 420 kB) | Raise to 430 kB |
| 4 | 60 searches a minute per user (new value; Q-051 open) | Accept and record with PADR-022 |
| 5 | A Lead is found only when its Contact is visible to the caller | Accept |
| 6 | Accept the three typo misses | Accept |
| 7 | The clinic reviews `docs/status/SEARCH-VARIANT-SEED.md` | Schedule before go-live |
| 8 | Which Indic scripts after Devanagari | On demand, as packs |
| 9 | The database must be owned by `crm_owner` (infra requirement of the pg_trgm wrappers) | Record for the AWS set-up |
| 10 | Dependency audit red (picomatch) | Accept as known red until upstream fixes; no production exposure (build tooling) |
| 11 | Erase button placement and visibility (M5), "erase a contact" on the DESIGN_SYSTEM confirm list (M6) | Accept |
| 12 | Erasure review: protected mentions (gap 8) | Add a notice "some records you may not read can also mention this person", and name a reviewer who holds the permission |
| 13 | Merge `m8-close` into `main` by pull request, then retention and the `release/M8` tag and `prod` fast-forward (needs 1 to 3 settled) | After items 2 and 3 |

## 6. Next session

M8 is closed from the build side. After the owner settles items 2 and 3 (and 13): merge `m8-close`, `git pull`, `npm run branches:ready`, branch retention, then the milestone release and the next milestone (M4 WhatsApp is on hold; M9 per `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`).

## 7. Independent milestone review

Done 2026-11-18 (a fresh reviewer, six mutations run against the close-out fixes, all killed). No high; six mediums: route cost (a 4 s page budget added; route p95 and the concurrency cap still open), the protected-text gap (gap 8), the missing race test (added), stale status files and the uncommitted flake fix (fixed here), and the migration approval (owner, item 1). Verdict: M8 is not marked done until the clinic's seed review and the owner items are settled. Details: `docs/build/TASKS-M8.md` M8-12.

Current session: M8 close (M8-11 proof re-runs, M8-12 exit)
Next session: merge `m8-close` and release M8 (owner decisions 2, 3, 13), then the next milestone
