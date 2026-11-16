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
Status: todo · Depends on: none · Migration: no · Decisions: PADR-053, 036
Steps: (1) the own-words check `Search` was asked on 2026-11-16 and not answered in the owner's own words (recorded in `STAGE17.md`, not counted; the owner said to go on with the recommended answers); (2) a seeded generator for 100,000 synthetic Contacts (Arabic, Latin Indian, Devanagari and Western names, phones in both packs) and a timing script that reports p50 and p95 per query kind; (3) record the baseline on the current prefix search.
- [ ] Generator is deterministic; no real names or numbers.
- [ ] Baseline p95 recorded in this file for name, phone, PIN and external-ref queries.
Reviewers: none.

## M8-02 Migration: pg_trgm, indexes and the word-character proof
Status: todo · Depends on: M8-01 · Migration: **next free number** · Decisions: PADR-053 (index by measurement; Arabic proof on the managed database)
Steps: (1) `pg_trgm` and the GIN (or GiST, by measurement) indexes on `trigram_text` and `tsv`, and a phone index if the baseline needs it; (2) a database test that Arabic and Devanagari letters count as word characters for pg_trgm and the `simple` full-text configuration, and that a query in one script never matches another script; (3) record the measured choice and thresholds.
- [ ] `db-catalog` passes; `migration-reviewer` has no open high or medium.
- [ ] The Arabic and Indic word-character tests pass on PostgreSQL 18.
- [ ] A rebuild from empty works and an `EXPLAIN` shows the index used on the 100,000 corpus.
Reviewers: migration-reviewer, isolation-auditor.

## M8-03 Name engine: similarity, ranking and exact-first
Status: todo · Depends on: M8-02 · Migration: no · Decisions: PADR-053
Steps: use the trigram and full-text columns in `findCandidates`: exact keys first, then similarity for typos and partial names, with the thresholds from M8-02; names 2+ characters; keep keyset paging and the 50 cap; no totals.
- [ ] "Mohammed" finds "Muhammad"; "Abdul Rahman" finds "Abdulrahman"; one typo finds the name; exact matches rank above similar ones.
- [ ] Mutation check: removing the tier predicate fails a named test.
- [ ] p95 on the 100,000 corpus at or under 300 ms, recorded.
Isolation: a similar name in another tenant never appears. Reviewers: isolation-auditor.

## M8-04 Script and language packs, and the rebuild job
Status: todo · Depends on: M8-03 · Migration: no · Decisions: PADR-053 amendment (packs, a proof per supported script)
Steps: (1) split `variants.ts` and `scripts.ts` into packs (Arabic, Latin Indian names, Devanagari), each with its own version, seed and tests; (2) the seed list for the clinic's review written to a plain file (`docs/status/SEARCH-VARIANT-SEED.md`, synthetic names only); (3) a work kind that rebuilds search rows in batches after a pack version changes (pool d, idempotent, no personal data in the work item).
- [ ] Each pack has its own name-search test per script; search stays within the script.
- [ ] A pack version bump re-indexes every Contact; running the job twice changes nothing.
- [ ] Every `WorkKind` field declared; A3 re-run if the claim code changes.
Reviewers: isolation-auditor, independent-reviewer.

## M8-05 Phone and PIN filters through the route
Status: todo · Depends on: M8-03 · Migration: no · Decisions: PADR-053, 015 Stage 11 note
Steps: the route normalises a phone with the Location's default country (UAE and India packs: "+971 50…", "050…", "0091…" find one Contact); exact match, and suffix from 6 digits; PIN as an exact match within its clinic (the same PIN at two clinics is two people); additive fields in `SearchRequest`.
- [ ] Phone formats in both packs find one Contact; a 5-digit suffix is refused (400 with an existing code).
- [ ] A PIN of clinic A never matches clinic B.
Reviewers: isolation-auditor.

## M8-06 Tiers, health permission and `searchable` fields
Status: todo · Depends on: M8-03 · Migration: no · Decisions: PADR-036 (`05d` 296-297, 539)
Steps: (1) index the sensitive and health tiers on product code (one row per record and tier); (2) feed `searchable` custom-field values into `trigram_text` and `field_values` (default on for normal text, off for sensitive and health); (3) the named-field filter through the route, 403 `filter_not_permitted` when the viewer cannot read the field; (4) counts, snippets and ranking only from readable tiers.
- [ ] A word that exists only in a health-tier field finds nothing for a receptionist, shows no count difference and no snippet, and finds the record for a holder of the health permission (A7).
- [ ] A hidden named-field filter answers 403; the free-text box never errors.
- [ ] A custom field flagged not searchable is never found.
Isolation: another tenant's field values are never indexed into this tenant's rows. Reviewers: isolation-auditor, independent-reviewer.

## M8-07 Held-records search and the erasure review list
Status: todo · Depends on: M8-06 · Migration: no · Decisions: PADR-042, 029
Steps: (1) a held-records search route for `retention_hold.view`, audited per use with the result count only; held records never appear in the ordinary search; (2) the erasure review list for `retention.manage`: the name sweep runs synchronously, holds the name in memory only and returns record IDs that mention the erased person (names in free text and phones, not only name keys); it never edits records.
- [ ] A held record appears only in the held search, which writes one audit row with no search text.
- [ ] After an erasure, the person is not found; the review list names records that mention them; after a restore and rebuild they are still not found.
Isolation: held and review results never cross tenants. Reviewers: isolation-auditor, independent-reviewer.

## M8-08 Autocomplete, per-user rate, concurrency cap and telemetry
Status: todo · Depends on: M8-06 · Migration: no · Decisions: PADR-036 (autocomplete), PADR-022 (owner row 4)
Steps: autocomplete from readable tiers only (names the viewer can see, never words from free text); the per-user rate and the expensive-endpoint cap through the one plan-limit/rate component (no second limiter); search telemetry: latency, timeout count and result-count range per query kind, labels from the allow-list, no text.
- [ ] Autocomplete never suggests a hidden name or a word from free text.
- [ ] The 61st search in a minute by one user answers 429 with the existing limit code; another user is unaffected.
- [ ] The privacy scan (A11) finds no search text in logs, URLs or metrics; mutation check on the label allow-list.
Reviewers: isolation-auditor.

## M8-09 Companies and Leads in the one search layer
Status: todo · Depends on: M8-06 · Migration: no · Decisions: PADR-053 (`05d` 285)
Steps: index Companies and Inquiries (Leads) in the owning transaction, with the same tier, Location and held rules; `entity_type` accepted by `POST /v1/search` (today other types answer 400); result shapes per type; the rebuild job covers them.
- [ ] Each entity type is found by name; erased or merged records are absent; another tenant's records never appear.
- [ ] oasdiff: no breaking change.
Reviewers: isolation-auditor, independent-reviewer.

## M8-10 Staff screens: search box, held search, erasure review
Status: todo · Depends on: M8-07, M8-08, M8-09 · Migration: no · Decisions: PADR-070 staff UI
Steps: the top-bar search with autocomplete and entity tabs; the held-records search page for `retention_hold.view`; the erasure review list for `retention.manage`; run the `modern-web-guidance` skill first; all states designed; strings through i18n; no search text in URLs, page titles or browser storage; the bundle budget (420 kB) re-measured, screens loaded lazily.
- [ ] Playwright: accessibility in light, dark and right-to-left; keyboard; phone width; network (no third-party request); no search text in the URL.
- [ ] `/ui-check` and `ui-reviewer` with screenshots (kept local).
Reviewers: ui-reviewer.

## M8-11 A1 coverage and proof re-runs on product code
Status: todo · Depends on: M8-02 to M8-10 · Migration: no · Decisions: PADR-073
Steps: A1 entries for every new search path and work kind; re-run A7 (all criteria on product code), A1, A3 (new work kind), A5 and A11 five times each through `proof-runner`; measure the local p95 on the 100,000 corpus; update `docs/status/PROOFS.md`.
- [ ] Each A7 criterion has a passing test; A7 label stated honestly (B8 and the clinic's seed review stay open).
- [ ] Local p95 at or under 300 ms for name, phone, PIN and external-ref queries, with the numbers recorded.
Reviewers: proof-runner, independent-reviewer.

## M8-12 Exit: review, close
Status: todo · Depends on: M8-11 · Migration: no · Decisions: 14 §4 M8 exit
Steps: `docs/status/M8-CLOSE.md` (readiness table, gaps, owner list: the clinic's variant-seed review, B8, further scripts, rate values); independent milestone review; `/stage-close M8`.
- [ ] `node tools/orchestrate/run.ts milestone M8` has no FAIL; `npm run ci` green except named known reds.
Reviewers: independent-reviewer.

## Risks

- A health word leaking through a count, a snippet or an autocomplete suggestion: every output path reads the viewer's tiers inside the query; tested on product code, not only on test rows.
- Index build on a large table locks writes: `create index concurrently`, expand-only; the search rows are derived and rebuildable.
- Trigram thresholds that are too loose return strangers' names: set by measurement; exact keys always rank first.
- A pack version change re-indexes everyone: the rebuild is batched, idempotent and runs in the lowest-priority pool.
- Search text in telemetry: labels are an allow-list; the privacy scan is the gate.

## Deferred (and why)

Cross-script matching (Arabic script finding "Mohammed"): PADR-053 builds only the seam, a transliteration key column; a separate search engine and a read replica (measured triggers only); B8 at 3x peak (go-live); further Indic scripts beyond the first pack (packs, on demand).
