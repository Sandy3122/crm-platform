-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
-- Write the migration here. Expand/contract only (PADR-025).

-- M8-02 (PADR-053: "index choice and similarity thresholds are set by measurement"). Measured on two tenants of 100,000
-- synthetic Contacts each (test/bench/search-bench.ts; numbers in docs/build/TASKS-M8.md, M8-02 and M8-03):
--
--   * Under row-level security PostgreSQL may use an index only for leakproof operators. LIKE, array containment (@>),
--     the pg_trgm operators and full-text @@ are not leakproof, so for crm_app every GIN or trigram index on this table
--     goes unused (EXPLAIN as crm_app shows a sequential scan even when 4% of rows match). No such index is created:
--     it would only slow every write. The engine instead keeps the per-row tests cheap and runs the costly similarity
--     only when a page cannot be filled otherwise; every query kind stays under 300 ms at the 95th percentile.
--   * A token table with B-tree ranges (text comparisons ARE leakproof) is the measured next step if a tenant grows
--     past what a scan serves; it is not needed now (PADR-053: new structures only on measured triggers).
--
--   name_text   the expanded name keys joined by spaces, written by the search layer with name_keys. The word-prefix
--               test (`' ' || name_text like '% word%'`) and the word similarity read this one string. Derived data: rows
--               written before this column exist only in development databases (no production yet); the search
--               rebuild job (M8-04) rewrites them. An older build never reads it.
set local lock_timeout = '5s';

alter table platform.search_entry
  add column if not exists name_text text not null default '';

-- crm_app calls pg_trgm's word_similarity() and its <% operator (PADR-053 names pg_trgm as the engine). The extensions
-- live in schema public, which the bootstrap closes to everyone (`revoke all on schema public from public`). USAGE lets
-- crm_app look the functions up; CREATE stays revoked, so nobody can add objects to public. No other role is changed.
grant usage on schema public to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 37';
