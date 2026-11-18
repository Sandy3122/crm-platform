--! Previous: sha1:88771d1b2e5ad43f3f740e1cbd3e33bf75766b4d
--! Hash: sha1:072db64ecc5c61eb1511f169f0e421744a420fdc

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
--   name_text   the expanded name keys joined by spaces, kept by the trigger below from name_keys on every write. The
--               word-prefix test (`' ' || name_text like '% word%'`) and the word similarity read this one string.
--               Rows written before this migration hold '' until rewritten: the search rebuild job (M8-04) rewrites every
--               row whose index_version is not the build's ('' included). An older build never reads it.
set local lock_timeout = '5s';

--   index_version  the pack and engine version the row was written with (M8-04; src/platform/search/packs.ts). The rebuild
--               job (contact.search_rebuild) rewrites every row whose version is not the build's; '' marks a row written
--               before this column existed, so those are rewritten too.
alter table platform.search_entry
  add column if not exists name_text text not null default '',
  add column if not exists index_version text not null default '';

-- name_text is derived IN THE DATABASE from name_keys (migration review M1): during a rolling deploy an older build keeps
-- writing name_keys without name_text, and its rows would silently drop out of name search. The trigger covers every
-- writer, old or new (an older build's upsert lists name_keys in its update set, so it fires there too). SECURITY INVOKER.
create or replace function platform.search_entry_name_text() returns trigger
  language plpgsql set search_path = pg_catalog as
$fn$
begin
  new.name_text := array_to_string(new.name_keys, ' ');
  return new;
end
$fn$;
drop trigger if exists search_entry_name_text on platform.search_entry;
create trigger search_entry_name_text before insert or update of name_keys on platform.search_entry
  for each row execute function platform.search_entry_name_text();

-- crm_app needs two pg_trgm functions (PADR-053 names pg_trgm as the engine). The extensions live in schema public,
-- which the bootstrap closes to everyone. Instead of opening public to crm_app (which would expose every extension
-- function and anything added there later; migration review M2), two wrappers with SQL-standard bodies live in platform:
-- the body is bound when the function is created, so the caller needs EXECUTE on the wrapper only. Not SECURITY DEFINER.
-- The `set local pg_trgm.word_similarity_threshold` of the caller still applies inside the wrapper.
create or replace function platform.word_similarity(a text, b text) returns real
  language sql stable parallel safe strict
begin atomic
  select public.word_similarity(a, b);
end;
create or replace function platform.word_similar(a text, b text) returns boolean
  language sql stable parallel safe strict
begin atomic
  select a operator(public.<%) b;
end;
revoke all on function platform.word_similarity(text, text), platform.word_similar(text, text) from public;
grant execute on function platform.word_similarity(text, text), platform.word_similar(text, text) to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 37';
