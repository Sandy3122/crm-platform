# Tasks — M8 Search

Status: PLANNED 2026-11-16 (draft for the owner's approval; no code yet). M4 (WhatsApp) is on hold by the owner's decision of 2026-11-16; M8 does not depend on it. Source: claude/14 §4 M8 (lines 157-159), A7 criteria (14:49), shared component 13 (14:104), B8 (14:68); PADR-053 as amended (`05d` 274-314, `05e` 220, 239, 254, 265), PADR-036 (`05c` 31-59; `05d` 296-297), PADR-029 (`05b` 300-335; `05e` 29-37), PADR-042 (`05c` 192-215; `05d` 298), PADR-022 (`05b` 101-127), PADR-013 Stage 11 note (`05a` 393), PADR-015 Stage 11 note (`05d` 294); `docs/status/PROOFS.md` A7 (line 94; gaps f, g, h at 45). Brief from `context-scout`, 2026-11-16. Format follows `docs/build/TASKS-M3.md`.

## Readiness (PADR-073)

A7 is PARTIAL; gap (c) closed in M1-09; gaps (f) telemetry, routes, language packs and (g)/(h) counts, snippets, suggestions are bound to M8 and tasked below. A1 needs coverage for each new search path. M3 is merged into `main` (the Contact search route `POST /v1/search` is there).

## What already exists (do not rebuild)

- `src/platform/search/`: `index.ts` (one search layer: `writeSearchRow`, `findCandidates` with tier, Location and treating-scope predicates in the query, 5 s timeout, 50 cap, keyset cursor; `findHeld`, audited; `nameSweep`; `assertFilterPermitted`), `variants.ts` (versioned dictionary, Arabic and Indian variants, compound "Abd"), `scripts.ts` (Arabic normalisation, script detection).
- `platform.search_entry` (migrations 000006 and 000012: RLS, `name_keys`, `trigram_text`, `tsv`, phone digits and reversed digits, external refs, `field_values`, `held`, tier).
- `src/modules/contact/search-routes.ts` (`POST /v1/search`, Contacts, name, phone suffix, external ref; the add-person picker uses it) and `search-index.ts` (index written in the same transaction as every Contact change; `normal` tier only).
- Tests: `test/proofs/a7-search.test.ts`, `test/search-table.test.ts`, `test/contact-search-api.test.ts`, `test/contact-search-treating.test.ts`.

**Not built (verified by the scout):** no `pg_trgm` extension and no trigram or GIN index; `trigram_text` and `tsv` are written but never queried (name search is a prefix `LIKE`); no Arabic or Indic word-character proof on the database; the language "packs" are one code file; the route ignores the Location's default country for phones; the PIN within its clinic is not a route filter; only the `normal` tier is ever indexed, so the health-tier proof runs on test rows only; `searchable` custom fields are not indexed; no named-field filter route; `findHeld` and the erasure review list have no route; no autocomplete, snippets or counts; no per-user search rate or concurrency cap; no search telemetry; no rebuild job after a dictionary change; Companies and Inquiries are not indexed.

## Owner decisions and facts (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Branching | One branch `m8-search` for the milestone, merged once by pull request (as M2 and M3). |
| 2 | Which Indic script and languages are in the first pack ("at least one", 14:49; no list exists) | Arabic (UAE) and Devanagari with Hindi names in Latin letters (India) first; further scripts are added as packs later. Needs the owner's confirmation; a new script is a pack, not a code change. |
| 3 | Index choice and similarity thresholds (05d:281: set by measurement) | Measure on a synthetic corpus of 100,000 Contacts (M8-02); record the numbers and the choice in the task file; PADR-080 only if a rule changes. |
| 4 | Per-user search rate and the expensive-endpoint cap (values come from Stage 13) | Propose 60 searches a minute per user inside the UI's share and a cap of 4 concurrent searches per tenant; confirm against Stage 13 / Q-051 in M8-08 before coding; record as a PROPOSED amendment if the numbers are new. |
| 5 | Variant seed review with the clinic (exit item, 14:159; no owner question exists) | Owner action at M8-12: the clinic reviews the seed list of name variants; add it to the owner list. |
| 6 | Search of Companies and Leads (05d:285 lists them as launch entities) | Build them (M8-09) as additive `entity_type` values. |
| 7 | Migration number | The next free number at commit time (000037 if M4 stays on hold). The owner's `db:commit` is needed; the agent asks again if the permission system refuses. |

Facts the owner must supply: none to build. The clinic's review of the variant seed and B8 (3x peak load) are later.

## Rules for every M8 task

- Search text is never in a URL, log, metric, trace, work item, audit row or the change feed (A7 and A11). Time from the platform clock.
- Every query keeps the tier, Location, treating-scope and held predicates inside the SQL; the route re-checks each candidate against the record. Another tenant's record never appears or counts; another tenant's id answers the same 404.
- Counts, snippets, ranking and autocomplete use only the tiers the viewer holds; the free-text box never errors on a hidden match; a named-field filter on a hidden field answers 403 `filter_not_permitted`.
- One search layer: nothing outside `src/platform/search` queries `search_entry` (repo-rule test).
- `/new-tenant-table` for any new table; `isolation-auditor` after every task touching `src/platform/search`, indexes or routes; additive OpenAPI only, no new Problem code if an existing one fits (the oasdiff gate runs in GitHub only; test locally in docker).
- Migrations expand-only in `migrations/current.sql` → `migration-reviewer` → `db:commit` (owner's decision); `create index concurrently` needs `--! no-transaction`.
- Synthetic data only. `npm run ci` before done; commits of 2-3 files, author Seeram Sandeep, no AI or Co-Authored lines; screenshots are never committed.

---

## M8-01 Own-words check, synthetic corpus and baseline
Status: done 2026-11-16 (Claude Code, branch `m8-search`) · Depends on: none · Migration: no · Decisions: PADR-053, 036
**Evidence (2026-11-16):** `test/bench/search-bench.ts` (outside `npm test`): a seeded generator (Arabic and Indian names in English letters, Western, Arabic script, Devanagari; UAE and India phones), two tenants of 100,000 search rows each sharing the table, `ANALYZE` as the superuser, `findCandidates` timed as crm_app. Baseline on the old prefix engine (one tenant): p95 3-33 ms for hits (the scan stopped at the first 50 rows), 96 ms for a typo with no hit (a full scan that found nothing).
Steps: (1) the own-words check `Search` was asked on 2026-11-16 and not answered in the owner's own words (recorded in `STAGE17.md`, not counted; the owner said to go on with the recommended answers); (2) a seeded generator for 100,000 synthetic Contacts (Arabic, Latin Indian, Devanagari and Western names, phones in both packs) and a timing script that reports p50 and p95 per query kind; (3) record the baseline on the current prefix search.
- [ ] Generator is deterministic; no real names or numbers.
- [ ] Baseline p95 recorded in this file for name, phone, PIN and external-ref queries.
Reviewers: none.

## M8-02 Migration: pg_trgm, indexes and the word-character proof
Status: done 2026-11-16 (Claude Code, branch `m8-search`; migration committed as `migrations/committed/000037.sql` on `m8-close`, 2026-11-18) · Depends on: M8-01 · Migration: **next free number** · Decisions: PADR-053 (index by measurement; Arabic proof on the managed database)
**Evidence (2026-11-16):** measured with EXPLAIN as crm_app: under row-level security PostgreSQL uses an index only for leakproof operators; LIKE, `@>`, the pg_trgm operators and `@@` are not leakproof, so every GIN or trigram index goes unused (a sequential scan even when 4% of rows match). **Decision: no such index is created** (it would only slow writes); text comparisons are leakproof, so a token table with B-tree ranges is the measured next step if a tenant outgrows a scan. Migration (in `current.sql`, schema 37): `name_text` (kept by a trigger from `name_keys`, so an older build's writes stay findable during a rolling deploy), `index_version`, and two wrappers `platform.word_similarity` / `platform.word_similar` (SQL-standard bodies; crm_app has EXECUTE on them and NO usage on schema public). `migration-reviewer`: two mediums (rolling deploy, the schema grant), both fixed as described; lows noted below. Word characters proven on PostgreSQL 18 as crm_app: `test/search-scripts-db.test.ts` (Arabic and Devanagari: two lexemes, trigram similarity, prefix search, no cross-script match, no public USAGE, the trigger).
Steps: (1) `pg_trgm` and the GIN (or GiST, by measurement) indexes on `trigram_text` and `tsv`, and a phone index if the baseline needs it; (2) a database test that Arabic and Devanagari letters count as word characters for pg_trgm and the `simple` full-text configuration, and that a query in one script never matches another script; (3) record the measured choice and thresholds.
- [ ] `db-catalog` passes; `migration-reviewer` has no open high or medium.
- [ ] The Arabic and Indic word-character tests pass on PostgreSQL 18.
- [ ] A rebuild from empty works and an `EXPLAIN` shows the index used on the 100,000 corpus.
Reviewers: migration-reviewer, isolation-auditor.

## M8-03 Name engine: similarity, ranking and exact-first
Status: done 2026-11-16 (Claude Code, branch `m8-search`) · Depends on: M8-02 · Migration: no · Decisions: PADR-053
**Evidence (2026-11-16):** two-stage ranked engine in `findCandidates`: stage 1 cheap word-prefix tests (exact key 3, prefix 2 per word); stage 2 (only when the page is not full) similar spellings for words of 5+ letters, prefiltered by a three-letter piece, ranked by word similarity (below 2 per word). The cursor carries (rank, id). Typo threshold measured: misspellings score 0.50-0.90, different names up to 0.50 (ashok/asha, stalehold/stale), so **0.6**: no different name in the measured sets; three short-word misspellings (fatma/fatima, rashida/rasheida, priyanka/prianka) are known misses kept visible in the tests. `test/search-ranking.test.ts` 25 tests (order, threshold pairs, known misses, paging of 18 matches in pages of 7 with no repeat and non-increasing rank, another tenant never contributes). **p95 on two tenants of 100,000:** name common 40 ms, two words 42, scoped 78, short prefix 61, rare prefix 71, typo 129, Arabic 62, Devanagari 51, phone suffix 49, full phone 23, external ref 39 — all under 300 ms.
Steps: use the trigram and full-text columns in `findCandidates`: exact keys first, then similarity for typos and partial names, with the thresholds from M8-02; names 2+ characters; keep keyset paging and the 50 cap; no totals.
- [ ] "Mohammed" finds "Muhammad"; "Abdul Rahman" finds "Abdulrahman"; one typo finds the name; exact matches rank above similar ones.
- [ ] Mutation check: removing the tier predicate fails a named test.
- [ ] p95 on the 100,000 corpus at or under 300 ms, recorded.
Isolation: a similar name in another tenant never appears. Reviewers: isolation-auditor.

## M8-04 Script and language packs, and the rebuild job
Status: done 2026-11-16 (Claude Code, branch `m8-search`) · Depends on: M8-03 · Migration: no · Decisions: PADR-053 amendment (packs, a proof per supported script)
**Evidence (2026-11-16):** `src/platform/search/packs.ts`: four packs (arabic-latin, indian-latin, arabic-script, devanagari), each with id, dated version and script; `INDEX_VERSION` names the engine and every pack; every row carries it. `contact.search_rebuild` (pool d, priority 3, ordering and dedupe key, no payload) rewrites stale or missing rows of live Contacts in batches through `indexContact`; the worker's hourly loop enqueues it only when a stale row exists. **Bug found and fixed:** the old `rebuildContactSearch` dropped External References (a PIN search found nobody after a rebuild); it now uses `indexContact`. Tests: `test/search-packs.test.ts` 18, `test/contact-search-rebuild.test.ts` 3 (stale and missing rows rewritten, never enqueued twice, second run writes nothing, other tenant untouched). The seed list for the clinic's review is still to be written (`docs/status/SEARCH-VARIANT-SEED.md`, M8-12).
Steps: (1) split `variants.ts` and `scripts.ts` into packs (Arabic, Latin Indian names, Devanagari), each with its own version, seed and tests; (2) the seed list for the clinic's review written to a plain file (`docs/status/SEARCH-VARIANT-SEED.md`, synthetic names only); (3) a work kind that rebuilds search rows in batches after a pack version changes (pool d, idempotent, no personal data in the work item).
- [ ] Each pack has its own name-search test per script; search stays within the script.
- [ ] A pack version bump re-indexes every Contact; running the job twice changes nothing.
- [ ] Every `WorkKind` field declared; A3 re-run if the claim code changes.
Reviewers: isolation-auditor, independent-reviewer.

## M8-05 Phone and PIN filters through the route
Status: done 2026-11-16 (Claude Code, branch `m8-search`) · Depends on: M8-03 · Migration: no · Decisions: PADR-053, 015 Stage 11 note
**Evidence (2026-11-16):** a typed phone is read with the phone country of every Location of the tenant: each valid reading matches the full number exactly, the digits as typed also match as last digits (6+). PIN: `external_ref_scope` picks the clinic. Tests in `test/contact-search-api.test.ts` (UAE "050 123 4567", "+971 ...", "00971 ...", "501234567", last 7; India "99990 12345", "+91 ...", "0091 ...", last 6; 5 digits refused without echo; no cross-tenant number; the same PIN at two clinics). Mutation: removing the full-number match fails 3 named tests.
Steps: the route normalises a phone with the Location's default country (UAE and India packs: "+971 50…", "050…", "0091…" find one Contact); exact match, and suffix from 6 digits; PIN as an exact match within its clinic (the same PIN at two clinics is two people); additive fields in `SearchRequest`.
- [ ] Phone formats in both packs find one Contact; a 5-digit suffix is refused (400 with an existing code).
- [ ] A PIN of clinic A never matches clinic B.
Reviewers: isolation-auditor.

## M8-06 Tiers, health permission and `searchable` fields
Status: done 2026-11-16 (Claude Code, branch `m8-search`) · Depends on: M8-03 · Migration: no · Decisions: PADR-036 (`05d` 296-297, 539)
**Evidence (2026-11-16):** Contacts are indexed per tier: normal always (name, phone, references, normal searchable text), sensitive and health only when they hold searchable content. Free text takes active text fields flagged searchable whose permission is none or the tier's own; a field with another permission is reachable only through the named-field filter. `POST /v1/search` takes `text` and `field_id`/`field_value` (403 `filter_not_permitted` for a hidden, unknown or other-tenant field). Archiving a field marks the entity's rows stale (rebuilt by the hourly check: **gap**, up to an hour). Tests: `test/search-tiers-fields.test.ts` 8 (a health-only word: nothing for a receptionist, found by a dentist, no rank difference; unsearchable and own-permission fields never in free text; named filter and 403), route tests in `test/contact-search-api.test.ts`. Mutation: dropping the tier predicate fails a named test. Bug found and fixed while testing: a text-only search was refused as "no search term".
Steps: (1) index the sensitive and health tiers on product code (one row per record and tier); (2) feed `searchable` custom-field values into `trigram_text` and `field_values` (default on for normal text, off for sensitive and health); (3) the named-field filter through the route, 403 `filter_not_permitted` when the viewer cannot read the field; (4) counts, snippets and ranking only from readable tiers.
- [ ] A word that exists only in a health-tier field finds nothing for a receptionist, shows no count difference and no snippet, and finds the record for a holder of the health permission (A7).
- [ ] A hidden named-field filter answers 403; the free-text box never errors.
- [ ] A custom field flagged not searchable is never found.
Isolation: another tenant's field values are never indexed into this tenant's rows. Reviewers: isolation-auditor, independent-reviewer.

## M8-07 Held-records search and the erasure review list
Status: done 2026-11-16 (Claude Code with a backend-builder agent, branch `m8-search`) · Depends on: M8-06 · Migration: no · Decisions: PADR-042, 029
**Evidence (2026-11-16):** `POST /v1/search/held` (`src/modules/contact/held-search-routes.ts`): `retention_hold.view` tenant-wide and `contacts.view`, staff only; one `search.held_read` audit row per call with the result count only; each result re-checked (active, an open hold, in the caller's Locations); spends the per-user search rate. The erasure sweep also lists records whose free text mentions the erased name (ids only, never edits). `test/search-held-api.test.ts` 9 tests; mutation checks on the route's hold re-check and the sweep's text condition. **Open:** service accounts get 403 (the audit row names a Membership); a Location-scoped `retention_hold.view` gets 403 (the search layer asks tenant-wide, like the sweep); phones are not in the sweep; held Leads are not listed by the held search.
Steps: (1) a held-records search route for `retention_hold.view`, audited per use with the result count only; held records never appear in the ordinary search; (2) the erasure review list for `retention.manage`: the name sweep runs synchronously, holds the name in memory only and returns record IDs that mention the erased person (names in free text and phones, not only name keys); it never edits records.
- [ ] A held record appears only in the held search, which writes one audit row with no search text.
- [ ] After an erasure, the person is not found; the review list names records that mention them; after a restore and rebuild they are still not found.
Isolation: held and review results never cross tenants. Reviewers: isolation-auditor, independent-reviewer.

## M8-08 Autocomplete, per-user rate, concurrency cap and telemetry
Status: done 2026-11-16 (Claude Code with a backend-builder agent, branch `m8-search`) · Depends on: M8-06 · Migration: no · Decisions: PADR-036 (autocomplete), PADR-022 (owner row 4)
**Evidence (2026-11-16):** `POST /v1/search/suggest` (up to 10 names of Contacts the caller may see, from the Contact's own name only, the same re-check as `/v1/search`); a per-user search bucket of 60 a minute in the existing `RateLimiter` (429 `rate_limited` with Retry-After; search, suggest and held search share it); search telemetry (`src/platform/search/telemetry.ts`: latency, timeouts, result-count range per query kind, label allow-list, no text). `test/search-suggest-rate.test.ts`; mutation check on the label allow-list. **Open:** the cap of 4 concurrent searches per tenant is not built (no concurrency primitive exists); the 60-a-minute value is new (Q-051 open: owner list); no test fails if `compose.ts` stops passing the limiter.
Steps: autocomplete from readable tiers only (names the viewer can see, never words from free text); the per-user rate and the expensive-endpoint cap through the one plan-limit/rate component (no second limiter); search telemetry: latency, timeout count and result-count range per query kind, labels from the allow-list, no text.
- [ ] Autocomplete never suggests a hidden name or a word from free text.
- [ ] The 61st search in a minute by one user answers 429 with the existing limit code; another user is unaffected.
- [ ] The privacy scan (A11) finds no search text in logs, URLs or metrics; mutation check on the label allow-list.
Reviewers: isolation-auditor.

## M8-09 Companies and Leads in the one search layer
Status: done 2026-11-16 (Claude Code with a backend-builder agent, branch `m8-search`) · Depends on: M8-06 · Migration: no · Decisions: PADR-053 (`05d` 285)
**Evidence (2026-11-16):** Companies (by name; `companies.view` in any scope, as the list) and Leads (by their Contact's name; inside the caller's `inquiries.view` Locations AND only when the caller may also see the Contact, active and not held) through `POST /v1/search` (`entity_type` company / inquiry; name only; additive result fields, oasdiff clean in docker). Rows written in the owning transaction; `company.search_rebuild` and `inquiry.search_rebuild` with the worker's hourly check; indexers read FOR SHARE. `test/search-company-inquiry.test.ts` 20 tests. **Open:** a Contact rename reaches its Leads' rows only through the hourly rebuild (up to an hour of the old name); held Leads are hidden by the route check, not the row.
Steps: index Companies and Inquiries (Leads) in the owning transaction, with the same tier, Location and held rules; `entity_type` accepted by `POST /v1/search` (today other types answer 400); result shapes per type; the rebuild job covers them.
- [ ] Each entity type is found by name; erased or merged records are absent; another tenant's records never appear.
- [ ] oasdiff: no breaking change.
Reviewers: isolation-auditor, independent-reviewer.

## M8-10 Staff screens: search box, held search, erasure review
Status: done 2026-11-18 (Claude Code, branch `m8-close`; the bundle budget is over and waits for the owner) · Depends on: M8-07, M8-08, M8-09 · Migration: no · Decisions: PADR-070 staff UI
**Evidence 2026-11-18 (held page, erase and erasure review, `m8-close`):** Settings > Data > Held records (`retention_hold.view`; search sent only on Enter or the button, never while typing; all states; text only in component state), an Erase action with a confirmation dialog in the Contact header (`screens/contact/erase.tsx`; cached data of the erased Contacts is removed before navigating, so Back shows no data), and Settings > Data > Erasure review (`retention.manage`; ids and types only, in memory, one group per erasure, cleared on sign-out, says when the list was cut at 50). Client fix: `/v1/search/held` added to the no-idempotency-key list. `ui-reviewer` found 2 highs and 7 mediums; fixed: the cut-off notice, the Back cache, lists kept per erasure, row labels, dialog wording, clear-on-logout tests. `apps/web/tests/held-and-erasure.spec.ts` 27 tests, axe clean in light, dark, right-to-left. **Owner:** Erase button placement and visibility (M5), 'erase a contact' on the DESIGN_SYSTEM confirm list (M6), bundle (M8: all JS 427.23 kB against 420, entry 170.19 kB against 170).
**Progress (2026-11-16, frontend-builder agent):** the top-bar search box (`apps/web/src/components/layout/contact-search-box.tsx`, lazy): 2+ letters or 6+ digits after 250 ms, rows with name, date of birth and the last four phone digits, arrow keys, Enter opens the Contact, Escape closes; states too short, searching, results, more than shown, no match, 403, failure, offline; the text only in component state, cleared on logout, tenant switch, lock-and-switch and after opening; a plain WAI-ARIA combobox (React Aria's ComboBox cost about 11 kB). `apps/web/tests/top-bar-search.spec.ts` 19 tests; axe clean in light, dark and right-to-left; screenshots looked at, kept local. **Open:** the all-JavaScript budget is 420.72 kB against 420 kB (0.72 kB over; the owner decides: raise by about 1 kB or find savings); the entry chunk sits at the 170 kB limit; the held-records page, the erasure review list and entity tabs are not built; `ui-reviewer` and `/ui-check` not yet run; the i18n catalogues are empty (English fallback).
Steps: the top-bar search with autocomplete and entity tabs; the held-records search page for `retention_hold.view`; the erasure review list for `retention.manage`; run the `modern-web-guidance` skill first; all states designed; strings through i18n; no search text in URLs, page titles or browser storage; the bundle budget (420 kB) re-measured, screens loaded lazily.
- [ ] Playwright: accessibility in light, dark and right-to-left; keyboard; phone width; network (no third-party request); no search text in the URL.
- [ ] `/ui-check` and `ui-reviewer` with screenshots (kept local).
Reviewers: ui-reviewer.

## M8-11 A1 coverage and proof re-runs on product code
Status: done 2026-11-18 (Claude Code, branch `m8-close`) · Depends on: M8-02 to M8-10 · Migration: no · Decisions: PADR-073
**Progress (2026-11-16):** `test/proofs/a1-m8-coverage.test.ts` (23 tests, written by a test-writer agent): another tenant's identical data never changes A's results, order, pages or ranks on every `/v1/search` input; foreign ids answer like unknown ones; RLS on the new columns and the trigger; the rebuild kind and `markSearchStale` stay in their tenant; the work item holds no personal data; the wrappers read no table. Proof re-runs (A1, A3, A5, A7, A11 five times) not yet done.
**Evidence 2026-11-18:** five runs in a row on the closed branch, all green: A1, A3, A5, A7 proof files (8 files, 254 tests) and the search, contact-search and privacy-scan files (12 files, 230 tests); the new `test/search-erasure-race.test.ts` (2 tests, 3 runs of 6 rounds; fails on purpose when the `FOR SHARE` read in `indexContact` is removed). Local p95 (`test/bench/search-bench.ts`, two tenants of 100,000, `findCandidates`): name 49, two words 45, scoped 44, short prefix 47, rare prefix 52, typo 116, Arabic 47, Devanagari 44, phone suffix 41, full phone 18, reference 43 ms. **Not measured:** the route (`pageOfShown` can run several batches; a time budget of 4 s now ends a page early, tested) and B8. Full `npm run ci`: only the known reds (picomatch audit, bundle 427.23 against 420 kB, one load-flake browser test per run). A11 has no search part. Details: `docs/status/PROOFS.md` "M8-11 re-run".
Steps: A1 entries for every new search path and work kind; re-run A7 (all criteria on product code), A1, A3 (new work kind), A5 and A11 five times each through `proof-runner`; measure the local p95 on the 100,000 corpus; update `docs/status/PROOFS.md`.
- [x] Each A7 criterion has a passing test; A7 label stated honestly (B8 and the clinic's seed review stay open).
- [x] Local p95 at or under 300 ms for name, phone, PIN and external-ref queries, with the numbers recorded.
Reviewers: proof-runner, independent-reviewer.

## M8-12 Exit: review, close
Status: done (2026-12-07). The independent review of the close returned CLOSE WITH NAMED GAPS; the owner's open items were settled on 2026-12-07 by "take the recommended decision": PADR-080 ACCEPTED (item 2), the clinic's seed review deferred on the record to before go-live (item 7, list regenerated for m8.2 first), items 6, 12 and 14 answered (`docs/status/M8-CLOSE.md` section 5). A7 stays PARTIAL for the word-character proof on the managed database (go-live). No `release/M8` yet: `prod` waits for GitHub CI to run again (M6-CLOSE item 9). Earlier status: in progress: build side closed, waiting for owner items 2 and 7 (2026-12-07: the independent review of the close returned CLOSE WITH NAMED GAPS for the code and the proof; M8 is not done while the exit item "variant seed reviewed with the clinic" (owner item 7, claude/14:159) is open and PADR-080 is PROPOSED (owner item 2); owner items 6, 12 and 14 are open too) · Depends on: M8-11 · Migration: no · Decisions: 14 §4 M8 exit
Steps: `docs/status/M8-CLOSE.md` (readiness table, gaps, owner list: the clinic's variant-seed review, B8, further scripts, rate values); independent milestone review; `/stage-close M8`.
- [x] `node tools/orchestrate/run.ts milestone M8` has no FAIL; `npm run ci` green except named known reds. Evidence: milestone check 2026-12-07; backend 284 files / 4,875 tests twice on `main` 6619886.
**Independent milestone review (2026-11-18): not done as it stood; no high found.** Mutation check by the reviewer: six close-out fixes each killed by a named test. Mediums and what was done: M1 (route cost: `pageOfShown` up to 40 batches, each with its own 5 s timeout; the p95 bench times one call) fixed in part: a 4 s whole-page budget (`PAGE_BUDGET_MS`, ends the page early with a null cursor, counted as capped; tested), the route-level p95 and the 4-per-tenant cap stay open; M2 (the erasure review list leaves out protected text the eraser may not read, and says nothing about it) recorded as a gap and an owner decision (who reviews protected mentions); M3 (no concurrent rebuild-versus-erasure test) fixed: `test/search-erasure-race.test.ts`; M4 (status files stale) and M5 (flake fix uncommitted) fixed in this change; M6 (approval of migration 000037 cannot be verified from git: no slug, generic message) owner to confirm. Lows left open: stale test counts (fixed in PROOFS), a Lead's Location lags a Contact move until the hourly rebuild, restore + rebuild not tested for Leads and Companies, no log-capture test for the held search and the erasure route, held search records no telemetry, rows from before 000037 have an empty `name_text` until the startup rebuild has run, the web erase clears only the `['contacts', id]` caches. Still open for the exit: the clinic's review of `SEARCH-VARIANT-SEED.md` (claude/14 exit item), the owner's items, the merge.
Reviewers: independent-reviewer.

**The review's open items closed on branch `m6-02-fence-and-m6-status` (2026-12-05).** Medium M1's two remaining
halves and every low that was code rather than an owner decision are now built, with the tests and the mutation
checks named below. Ten mutations were run; each killed a named test.

| Review item | What was built | Test and mutation |
|---|---|---|
| M1, the 4-per-tenant cap | `MAX_CONCURRENT_SEARCHES_PER_TENANT = 4` and `RateLimiter.searchSlot` in the one limiter: four searches of one tenant per API copy, deliberately NOT divided by `copies` (the pool each slot protects is that copy's own). `runSearch` in `search-routes.ts` is now the one path for both search limits, and all three search routes go through it, so the slot is always returned in a `finally`. The bucket is charged first, so a caller out of searches takes no slot. An idle tenant keeps no map entry. | `test/search-concurrency-cap.test.ts` (6). Mutations: a cap of 5, no double-release guard, a kept zero entry, the slot taken before the bucket, and a route going back to `pipeline.run` - five fails. The first version of the "no entry" test passed on a kept zero entry, which is why the limiter now exposes `searchingTenants` and the test reads the map itself. |
| M1, the route p95 | `node test/bench/search-bench.ts [n] [runs] --route`: POST /v1/search timed end to end, including the candidate loop and its re-checks. **Measured 2026-12-05** on two tenants of 100,000 rows, 40 runs a kind: common token p95 **1501 ms**, short prefix **1497 ms**, typo **2593 ms** (max 2644), against 39 / 42 / 102 ms for one `findCandidates` call - 38 to 65 times, because the route reads batch after batch and re-checks each candidate. Worst case on purpose (no Contact records exist, so every candidate is discarded and all 120 runs ended at the cap or the budget). Nothing exceeded the 4 s budget; the typo margin is thin. | The bench is not part of `npm test` (PADR-053: measurement, not a gate). |
| M2, protected mentions | `NameSweepReview.limited`, computed from the reader's own grants alone (the tiers they hold, and whether their Locations are all of them), so it never reveals that a hidden mention exists. `review_limited` on the 202 of `POST /v1/contacts/{id}/erasure` (additive, no new Problem code) and a line on the review screen. | `test/search-held-api.test.ts`: the tier ladder (health only, then clinical, then sensitive: `limited` goes false only at the top) and a Location-scoped eraser. |
| low: restore + rebuild for Leads and Companies | nothing to build: the behaviour was right and untested. | `test/search-company-inquiry.test.ts`: a byte-for-byte snapshot shows the rows are DELETED and written back by the rebuild, not left stale, and the restore emits no business event. |
| low: no log-capture test for the erasure route | nothing to build. **The result is that the erasure route writes no log line at all**, on either the 202 or the 403 path. The test says so and checks the capture is live (the server's own start line), because "no line contains the name" passes just as well on a sink that was never connected. | `test/erasure-api.test.ts`: the erased name, phone and e-mail reach no log line and no audit row. Mutation: the erasure audit row carrying the name - three fails. |
| low: the held search records no telemetry | `held` added to `SEARCH_QUERY_KINDS` (a fixed code, so no caller's text can reach a label through it) and the held route shares the ONE telemetry, in `compose.ts` and in the tests. | `test/search-suggest-rate.test.ts`: `kind=held,result=1-9` and `kind=held,outcome=ok`, with no search text in the metric. Mutations: the route recording nothing, and `held` not being a fixed label - two fails. |
| low: the web erase cleared only `['contacts', id]` | `forgetCachedRecords()`: every cached answer goes, in this tab and in the others, because an erased person's name can be in any of them (the Leads list, a thread, a search page, a report's drill-down). The session and the registered stores stay - an erasure is not a sign-out, and one of those stores is the review list the screen is about to show. | `apps/web/src/api/clear.test.ts` (2 new). Mutations: clearing nothing, and the other tab signing out on an erasure - two fails. |

**The three reviewers run on the close-out itself (2026-12-06).** `isolation-auditor`, `migration-reviewer` and
`ui-reviewer` were run on the work in the table above, because that work was written after the milestone review.
Nothing high. What they found and what was done:

| Finding | What was wrong | What was done |
|---|---|---|
| isolation M-1, medium | `review_limited` counted TIERS, but the health tier opens on `health_data.view` OR `clinical_record.view`, while each protected word is stored under ONE of them. An eraser holding sensitive + health_data reached all three tiers, so the list was called complete, while every clinical note naming the person stayed invisible to them. | `src/platform/search/index.ts` counts the text PERMISSIONS the words are stored under, not the tiers. `test/search-held-api.test.ts`: both mirror cases; the test fails on the old condition. |
| isolation M-2, medium | Three A1 route cases could not fail: `/lost-reasons`, `/workflows` and `/queues` answered tenant A an empty list, and an empty answer contains no leak. | `test/proofs/a1-m7-routes.test.ts`: per-kind dimensions (`reason:<key>` for `inquiry_lost`), workflow runs and dead work items seeded, `integrations.view` in the catalogue, A's own marker asserted per route, and every answer compared against the one A got before B had any data. Five mutations, each killing the right case; a planted leak fails 12 of 12 routes. |
| isolation M-3, medium | The coverage list was built with a regular expression over one route file, so it never knew the three report routes the modules register. | The list is read from `api/openapi.yaml` (16 paths). Each path is either checked in the proof or named with the file that holds its case, and the proof opens that file. |
| isolation L-3, low | The cap had the limiter's own rules and a source check, but no test where searches really overlap (PADR-057). | `test/search-concurrency-cap.test.ts`: four searches held in flight by an ACCESS EXCLUSIVE lock on `platform.search_entry`, the fifth 429, three rounds, plus the failing path (the four time out and their slots still come back). Mutations: no `release()`, and a cap of 100 - both fail. |
| isolation L-4, low | The portfolio case checked only the list of tenant ids. | B's markers are now checked in the whole body and inside each per-tenant entry, both ways round. |
| isolation L-2, low | The cap's limit was not written down. | Below. |
| migration M1, medium | Lock order: the view replaces could WAIT behind a report reader while the transaction already held locks. | `migrations/current.sql`: the view block runs first, with a LOCK ORDER comment; `platform.work_item` stays last. |
| migration L1, low | `rv_contact_invoice` counted a CANCELLED Attendee, so one patient's invoice became unattributed group revenue. | The lateral excludes `status = 'cancelled'`; a `no_show` is still counted (the appointment and the money were theirs). `test/proofs/a6-reporting.test.ts`: a money test that fails on the old view. |
| migration M2, low | The new Contact-level invoice view had no cross-tenant test. | Added to A6's isolation list: it is a new read of tenant data and reaches `booking_attendee` through a lateral join. |
| ui, browser-proved | `queryClient.clear()` empties the cache but tells no screen already drawn: a second tab went on showing an erased person's name and phone until somebody navigated. | `apps/web/src/api/clear.ts`: drop what nobody watches, cancel what the screens on display have in flight (a read that left before the erasure would otherwise land the name afterwards and nothing would read again), then refetch. Not `resetQueries()`: that blanks the screen and unmounts open sheets. Four unit tests and one browser test (two tabs in one context); four mutations, the `clear()` one failing both. |
| ui, review screen | The limited note asked for a review nobody else can run; an empty list claimed nothing mentions the person when the reader saw only part of it; focus landed on `<body>` after an erase; "Done reviewing" was described only by its heading. | New wording naming the one useful action, a second key `settings.erasure.noneLimited`, focus to the page heading on arrival, and `aria-describedby` covering the notes. |

**The cap's real limit, written down plainly (isolation L-2).** `MAX_CONCURRENT_SEARCHES_PER_TENANT = 4` is per API
COPY and is deliberately not divided by `copies`, because the pool each slot protects is that copy's own. So with
N copies one tenant can have 4 x N searches against the one database at the same moment: at two copies, eight. The
cap stops one clinic from draining a single copy's pool; it is not a database-wide admission control and must not
be described as one. A database-wide limit needs a shared counter (PgBouncer or Redis), which PADR-053 and the
"scale features only on measured triggers" rule leave until a measured trigger exists. Nothing measured so far
asks for it: the route p95 above is 1.5 s to 2.6 s against a 4 s budget, on one copy.

**2026-12-07: gaps 2, 3, 5 and 7 of `docs/status/M8-CLOSE.md` section 4 are built and merged into `main`.**

| Gap | What was built | PR, tests, review |
|---|---|---|
| 2 | Renaming a Contact, or moving it to another Location, rewrites its Leads' search rows in the same transaction (a `ContactChangeHook` list wired from the composition root; the Contact module still imports no Lead code) | #143 (reached `main` through the direct push of 2026-12-07 00:07 IST, see `docs/status/STAGE17.md`); `test/search-company-inquiry.test.ts` and `test/search-held-api.test.ts`, 56 green; `isolation-auditor` no high, its medium and two lows fixed |
| 5 | The held search reaches only the Locations where the caller holds BOTH `contacts.view` and `retention_hold.view`; a Contact with no Location needs both tenant-wide; service clients holding `retention_hold.view` are allowed and audited as `service_client` (owner to confirm) | #143, same tests and review |
| 3 | A Lead's search row carries its Contact's retention hold, so ordinary search leaves held Leads out inside the query; the held search now lists held Leads (one audit row, count only) | #152; `test/search-held-leads.test.ts` (8); `isolation-auditor` one medium (a full scan per Contact write) fixed |
| 7 | Mixed-script text is split into single-script runs, each normalised with its own pack (engine version m8.2; the existing rebuild jobs rewrite old rows) | #152; `test/search-mixed-script.test.ts` (6) |

PR #152's full backend suite: 4,835 of 4,836 tests; the one failure was the erasure race test in
`test/erasure.test.ts`, which passed alone. **Corrected 2026-12-07:** it was a defect in the TEST, not the product,
and not the `docs/build/TASKS-M1.md:734` flake. When the erasure wins the race it supersedes the open merge proposal,
and the unconfirmed duplicate correctly stays active, but the test also scanned for the duplicate's name. PR #156
makes the test check each outcome and adds a deterministic case. oasdiff: no breaking change. Named, not built: a Lead written at
the same moment as a hold can miss the held list until the hourly rebuild (ordinary search stays safe through the
per-result re-check); old rows where two scripts touch with no space between them are fixed only when the rebuild
reaches them.

Still open on M8-12 after this, and none of it is code: rows written before 000037 have an empty `name_text` until
the startup rebuild has run (expected); the clinic's review of `SEARCH-VARIANT-SEED.md`; B8 at 3x peak and the
word-character proof on the managed database (go-live); the independent review of this close and the close itself;
and the owner items in `docs/status/M8-CLOSE.md` section 5.

**2026-12-07: the independent review of the M8 close. Verdict: CLOSE WITH NAMED GAPS for the code and the proof, but
M8-12 is NOT done.** Every A7 criterion has a named passing test on product code: A7 51 of 51 three times; the wider
set of 18 files 285 of 285; `test/contact-search-api.test.ts` 38 of 38, re-run by the reviewer. A7 stays PARTIAL for
one A7 criterion only: the word-character proof on the managed (AWS) database. The typo misses, the p95, the seed
review and PADR-080 are not A7 criteria; they are M8 exit or go-live items. What keeps M8-12 open:
- the exit item at claude/14:159, the clinic's review of the variant seed (owner item 7);
- PADR-080 is PROPOSED (owner item 2);
- owner items 6 (the typo misses), 12 (who reviews protected mentions) and 14 (service clients on the held search).
Findings applied the same day: **M-2** the route p95 has never been measured on a realistic corpus (the 2026-12-05
bench is a worst case with no Contact records); only `findCandidates` <= 300 ms is proven, so B8 must measure the
route. **L-1** the old A7 row in `PROOFS.md` is marked superseded. **L-2** "accepted by owner item 6 pending" now
reads "owner item 6 open". **L-4** `contact-search-api` was re-run, 38 of 38. **L-5** the header of
`docs/status/SEARCH-VARIANT-SEED.md` names engine m8.1, but the engine is now m8.2: regenerate the list before the
clinic reviews it (on the owner list). **L-6** `M8-CLOSE.md` no longer asks to merge `m8-close` (merged in PRs #86 and
#87, archived as `archive/m8-close`), and the bundle item is settled (the owner raised the all-JavaScript budget to 550
kB on 2026-11-26). No `release/M8` and no `prod` until owner items 2 and 7 are settled or deferred on the record; the
owner also holds `prod` (2026-12-07) until M1's A2 and A11 decisions are settled.

## Reviews (2026-11-16)

- `migration-reviewer` on `current.sql`: two mediums fixed (name_text kept by a trigger for older builds during a rolling deploy; the pg_trgm functions through two wrappers instead of USAGE on schema public). Lows left: a 5 s lock on `search_entry` while the column is added (expected, short); the database must be owned by `crm_owner` (an infra requirement); catalog rules for schema public need the owner's approval (tools/checks).
- `isolation-auditor` on M8-02 to M8-06: two highs fixed with tests (H1 a health word found through `clinical_record.view`: words of protected fields are now stored under their permission; H2 the named-field filter for a Location-scoped field grant: the filter now follows the read path), one medium fixed (M1 archived-field words: stale rows stop text and field matches at once), lows L2 and L3 fixed, L1 (the cursor shows the last candidate's id and rank) and L4 (timing inside one tenant) left open.
- `independent-reviewer` on M8-01 to M8-06: H2 paging of 3+ words (fixed: stage-2 ranks at most 1 per word), H3 tier mutations survived for Location-scoped viewers (fixed: tests guard the tier predicate for a scoped viewer and the permission tag), M2 pack edits without a version bump (fixed: content hash pinned per version), M4 masculine/feminine names as typos (fixed: a stored shorter form is never a typo match), M1 departure from PADR-053 without a record (PADR-080 drafted, PROPOSED). Open: the word-character proof on the managed database (go-live, AWS); mixed-script free text; a PIN typed without a clinic finds every clinic's person; only the primary phone is indexed.
- Not yet reviewed: the merged M8-07, M8-08, M8-09 code by an isolation auditor (agents were stopped at 19:30 by the owner; to run in the next session).

## Owner decisions added during the build

| # | Decision | Recommendation |
|---|---|---|
| 8 | PADR-080 (no index under RLS, two-stage scan, token-table trigger) | Accept |
| 9 | Commit migration 000037 (`npm run db:commit`) | Commit after reading the migration review above |
| 10 | 60 searches a minute per user (new value, Q-051) | Accept; record as an amendment of PADR-022 with Q-051 |
| 11 | A Lead appears in search only when its Contact is visible to the caller | Accept (a name match alone would show the person) |
| 12 | The three known typo misses at threshold 0.6 | Accept (a lower threshold shows strangers) |
| 13 | The web bundle: 420.72 kB against 420 kB after the search box (0.72 kB over) | Raise the all-JavaScript budget to 425 kB; the search box is a core screen |

## Risks

- A health word leaking through a count, a snippet or an autocomplete suggestion: every output path reads the viewer's tiers inside the query; tested on product code, not only on test rows.
- Index build on a large table locks writes: `create index concurrently`, expand-only; the search rows are derived and rebuildable.
- Trigram thresholds that are too loose return strangers' names: set by measurement; exact keys always rank first.
- A pack version change re-indexes everyone: the rebuild is batched, idempotent and runs in the lowest-priority pool.
- Search text in telemetry: labels are an allow-list; the privacy scan is the gate.

## Deferred (and why)

Cross-script matching (Arabic script finding "Mohammed"): PADR-053 builds only the seam, a transliteration key column; a separate search engine and a read replica (measured triggers only); B8 at 3x peak (go-live); further Indic scripts beyond the first pack (packs, on demand).
