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
2. ~~A Contact rename reaches its Leads' search rows only through the hourly rebuild (up to an hour of the old name).~~
   **Closed 2026-12-07 (PR #143):** a rename or a Location move rewrites the Leads' rows in the same transaction.
3. ~~Held Leads are hidden by the route check, not by the row; `findHeld` does not list them.~~ **Closed 2026-12-07
   (PR #152):** the row carries the hold and the held search lists held Leads. Named: a Lead written at the same
   moment as a hold can miss the held list until the hourly rebuild.
4. Typo search misses three short-word misspellings (known, tested).
5. ~~Service accounts and Location-scoped `retention_hold.view` holders get 403 on the held search.~~ **Closed
   2026-12-07 (PR #143):** the held search works per Location (both permissions needed there); service clients are
   allowed and audited as `service_client`, which the owner is asked to confirm (section 5, item 14).
6. ~~The cap of 4 concurrent searches per tenant is not built (no primitive).~~ **Built 2026-12-05** on branch
   `m6-02-fence-and-m6-status`: four slots per tenant per API copy in the one rate limiter, taken and returned by
   `runSearch`, which is now the single path for both search limits on all three search routes.
7. ~~Free text of mixed scripts is normalised as one script.~~ **Closed 2026-12-07 (PR #152):** text is split into
   single-script runs (engine m8.2). Old rows where two scripts touch with no space are fixed when the rebuild
   reaches them.
8. ~~The erasure review list leaves out protected (clinical, health) text the eraser may not read, and does not say
   so (milestone review M2).~~ **The notice was built 2026-12-05**: the sweep returns `limited`, the 202 carries
   `review_limited`, and the review screen says the list may be short. `limited` is computed from the reader's own
   grants alone, so it never reveals that a hidden mention exists. Still an owner decision: WHO reviews the
   protected mentions (a person who holds the permission), which no code can decide (section 5, item 12).
9. The route's p95 is now measured (see section 8); free-text queries are still not. B8 (3x peak) is the go-live
   proof, and the word-character proof on the managed database is a go-live item.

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
| 12 | Erasure review: protected mentions (gap 8) | The notice is built (2026-12-05). What is left for you: NAME a person who holds the wider permission and reviews those mentions |
| 13 | Merge `m8-close` into `main` by pull request, then retention and the `release/M8` tag and `prod` fast-forward (needs 1 to 3 settled) | After items 2 and 3 |
| 14 | Service clients holding `retention_hold.view` may use the held search (added 2026-12-07, PR #143), as they may already read one held Contact | Confirm |

## 6. Next session

M8 is closed from the build side. After the owner settles items 2 and 3 (and 13): merge `m8-close`, `git pull`, `npm run branches:ready`, branch retention, then the milestone release and the next milestone (M4 WhatsApp is on hold; M9 per `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`).

## 7. Independent milestone review

Done 2026-11-18 (a fresh reviewer, six mutations run against the close-out fixes, all killed). No high; six mediums: route cost (a 4 s page budget added; route p95 and the concurrency cap still open), the protected-text gap (gap 8), the missing race test (added), stale status files and the uncommitted flake fix (fixed here), and the migration approval (owner, item 1). Verdict: M8 is not marked done until the clinic's seed review and the owner items are settled. Details: `docs/build/TASKS-M8.md` M8-12.

## 8. The review's code items, closed 2026-12-05

Built on branch `m6-02-fence-and-m6-status`: the 4-per-tenant concurrency cap, the route-level p95 bench, the
protected-mentions notice, held-search telemetry, the client's cache clearing after an erasure, and the two
missing tests (restore + rebuild for Leads and Companies, a log capture on the erasure route). Ten mutations were
run and each killed a named test. The per-item table, with the test and the mutation for each, is in
`docs/build/TASKS-M8.md` under M8-12.

**The route's p95, measured 2026-12-05** (`node test/bench/search-bench.ts 100000 40 --route`; two tenants of
100,000 search rows sharing the table, 40 runs per kind, local PostgreSQL 18 in Docker):

| | one `findCandidates` call | the whole POST /v1/search |
|---|---|---|
| common name token | p50 37 / p95 39 ms | p50 1486 / **p95 1501** / max 1548 ms |
| short prefix | p50 36 / p95 42 ms | p50 1474 / **p95 1497** / max 1497 ms |
| typo | p50 97 / p95 102 ms | p50 2539 / **p95 2593** / max 2644 ms |

The route is 38 to 65 times one call, because it reads batch after batch and re-checks every candidate against its
record. These are the WORST case on purpose: this corpus has search rows and no Contact records, so every candidate
is discarded and the loop runs to the 40-batch cap or the 4 s page budget - all 40 runs of all three kinds ended
with a null cursor. Nothing exceeded the budget, and the margin is thin for a typo (2.6 s of 4 s). What this says
for the product: the budget is doing real work and must stay; the number a user feels on a normal search is the
single-call number, because a page of real hits fills in one or two batches.

What the erasure log capture found is worth stating plainly: the erasure route writes **no log line at all**, on
either the accepted or the refused path. That is the safe answer, not a missing test - the test now holds it in
place, and proves the capture is live before claiming the name is absent from it.

Nothing in section 5 was decided by this work. Items 1 to 11 and 13 are unchanged; item 12's notice is built and
only the named reviewer is left.

## 9. The reviewers on that close-out work, 2026-12-06

The work in section 8 was written AFTER the milestone review, so it had not been reviewed by anybody. The three
reviewers the changed files need were run on it: `isolation-auditor`, `migration-reviewer` and `ui-reviewer`.
**Nothing high.** Six findings were real; all six are closed, each with a test that fails without the fix, and the
per-item table is in `docs/build/TASKS-M8.md` under M8-12. The two that matter to a person, said plainly:

1. **The erasure review list could call itself complete when it was not.** `review_limited` counted the TIERS the
   eraser can see, but the health tier opens on `health_data.view` OR `clinical_record.view`, while each protected
   word is stored under exactly one of them. So an eraser holding sensitive + health_data reached all three tiers
   and got no warning, while every clinical note naming the erased person stayed invisible to them. It now counts
   the text PERMISSIONS the words are stored under. This is the same class of mistake as the M8 audit's H1.
2. **A second tab went on showing an erased person.** Proved in a browser: `queryClient.clear()` empties the cache
   but tells no screen that is already drawn, so another tab's Leads list still showed the name and phone number
   2.5 s after the erasure and would have until somebody navigated. The erasure now also cancels what the screens
   on display have in flight - a read that left before the erasure would otherwise land the erased name afterwards
   and nothing would read again - and asks them to read again. One browser test with two tabs in one context holds
   it in place.

Also fixed: a CANCELLED Attendee counted as group revenue in `rv_contact_invoice` (a money bug in a view written
the day before), the pending migration's lock order, three A1 report-route cases that could not fail, and the
search cap's missing concurrent test. Written down rather than fixed: the cap is per API COPY, so with N copies one
tenant can have 4 x N searches against the one database; it stops one clinic draining a single copy's pool and is
not database-wide admission control. A shared counter waits for a measured trigger (PADR-053).

Nothing here changes section 5. No new owner decision came out of it.

## 10. Search gaps closed, 2026-12-07

Gaps 2, 3, 5 and 7 of section 4 are built and merged into `main` (PRs #143 and #152; #143 reached `main` through
the direct push recorded in `docs/status/STAGE17.md`). The table with tests and reviews is in
`docs/build/TASKS-M8.md` under M8-12. One new owner item came out of it (section 5, item 14). Still open: the
independent review of this close, the close itself (M8-12), and the `prod` release.

Current session: status files for the merges of 2026-12-07
Next session: M8-12 - the independent review and `/stage-close M8`
