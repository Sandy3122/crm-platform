--! Previous: sha1:1ba0a62c11dc43edbf1a658e58c508753a97718e
--! Hash: sha1:b30a259a7e15d9ce08154f88ce020df45efb0b19
--! Message: retention holds, erasure ledger and fingerprints; feed removed_from_scope; schema version 18

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-08: retention hold and erasure ledger (PADR-029, 042; 05e §2.3; PADR-067 option b, accepted 2026-10-15:
-- the ledger keeps a keyed fingerprint of erased phones and e-mails, used only to block re-import).
-- Three new tenant tables in schema "platform" (the restore copy-back and imports read the ledger, PADR-021, 032):
--  * retention_hold: a hold on one record, with a reason CODE and a review date; never free text.
--  * erasure_ledger: UUIDs only (the record, its related records, who and when). keep_until = erased_at + the
--    erasure lag (35 days, the life of the longest-lived copy); while it is kept the id answers 410.
--  * erasure_fingerprint: HMAC-SHA-256 of a normalized phone or e-mail under a per-tenant key, with the key
--    version. No clear value.
-- The change feed gains the `removed_from_scope` operation (PADR-029 Stage 06 note): a held record leaves the
-- scope of clients that cannot see held records.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('platform.retention_hold') is null then
    create table platform.retention_hold (
      tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
      id              uuid default uuidv7(),
      -- the held record: an entity type code and its id (a Contact today; Inquiries and Deals later)
      entity_type     text not null check (entity_type ~ '^[a-z][a-z_]{1,39}$'),
      record_id       uuid not null,
      reason          text not null check (reason in ('dispute', 'legal_request', 'crm_duty', 'other')),
      -- when the tenant reviews the hold again (no fixed end date, PADR-029)
      review_on       date not null,
      placed_by       uuid,
      placed_at       timestamptz not null,
      released_by     uuid,
      released_at     timestamptz,
      release_reason  text check (release_reason in ('resolved', 'duty_ended', 'placed_in_error', 'other')),
      version         integer not null default 1 check (version >= 1),
      primary key (tenant_id, id),
      check ((released_at is null) = (release_reason is null))
    );
    call platform.protect_tenant_table('platform.retention_hold');
    -- one open hold per record
    create unique index retention_hold_open_idx on platform.retention_hold (tenant_id, entity_type, record_id)
      where released_at is null;
  end if;

  if to_regclass('platform.erasure_ledger') is null then
    create table platform.erasure_ledger (
      tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
      id              uuid default uuidv7(),
      entity_type     text not null check (entity_type ~ '^[a-z][a-z_]{1,39}$'),
      record_id       uuid not null,
      -- the ids of the records erased with it (contact points, relationships ...): ids only
      related_ids     uuid[] not null default '{}',
      erased_by       uuid,
      erased_at       timestamptz not null,
      -- the erasure lag: restores skip the id and the API answers 410 until then
      keep_until      timestamptz not null,
      primary key (tenant_id, id),
      unique (tenant_id, entity_type, record_id),
      check (keep_until > erased_at),
      check (cardinality(related_ids) <= 10000)
    );
    call platform.protect_tenant_table('platform.erasure_ledger');
  end if;

  if to_regclass('platform.erasure_fingerprint') is null then
    create table platform.erasure_fingerprint (
      tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
      kind         text not null check (kind in ('phone', 'email')),
      -- HMAC-SHA-256 of "<kind>:<normalized value>" under the tenant's fingerprint key
      fingerprint  bytea not null check (octet_length(fingerprint) = 32),
      -- which root key made it: lookups check every key version still configured, so a key rotation never
      -- silently stops the re-import block (PADR-041 rotation re-keys or keeps the old root for lookups)
      key_version  smallint not null check (key_version between 1 and 999),
      ledger_id    uuid not null,
      created_at   timestamptz not null,
      primary key (tenant_id, kind, key_version, fingerprint),
      -- composite key: a foreign key check ignores RLS, so a plain id could point into another tenant
      foreign key (tenant_id, ledger_id) references platform.erasure_ledger (tenant_id, id)
    );
    call platform.protect_tenant_table('platform.erasure_fingerprint');
    create index erasure_fingerprint_ledger_idx on platform.erasure_fingerprint (tenant_id, ledger_id);
  end if;

  -- widen the change-feed operations once (adding a value: old code never writes it)
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.change_entry'::regclass
       and conname = 'change_entry_op_check'
       and pg_get_constraintdef(oid) like '%removed_from_scope%'
  ) then
    alter table platform.change_entry drop constraint if exists change_entry_op_check;
    alter table platform.change_entry add constraint change_entry_op_check
      check (op in ('created', 'updated', 'deleted', 'merged', 'erased', 'removed_from_scope')) not valid;
    -- NOT VALID here (a short lock, no scan; new rows are checked at once); the next migration validates it in
    -- its own transaction under SHARE UPDATE EXCLUSIVE, which blocks no reads or writes.
  end if;
end
$migration$;

-- Repeatable as written. A hold is never deleted (it is the record of the decision); only release changes it.
revoke all on platform.retention_hold from crm_app;
grant select, insert on platform.retention_hold to crm_app;
grant update (released_by, released_at, release_reason, version) on platform.retention_hold to crm_app;
-- The ledger and the fingerprints are append-only for the app. Ledger rows are ids only and are not purged: after
-- keep_until the id answers 404 instead of 410, and the fingerprints (which point at the row) keep blocking re-import.
revoke all on platform.erasure_ledger from crm_app;
grant select, insert on platform.erasure_ledger to crm_app;
revoke all on platform.erasure_fingerprint from crm_app;
grant select, insert on platform.erasure_fingerprint to crm_app;

-- A hold starts open and a released one stays released; every change raises the version by one (defense in depth
-- inside the grants: crm_app may insert every column). Repeatable as written.
create or replace function platform.retention_hold_guard() returns trigger
  language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.released_at is not null or new.released_by is not null or new.version <> 1 then
      raise exception 'a retention hold starts open' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.released_at is not null then
    raise exception 'a released retention hold stays released' using errcode = '23514';
  end if;
  if new.released_at is null or new.release_reason is null then
    raise exception 'a retention hold changes only by being released' using errcode = '23514';
  end if;
  if new.version <> old.version + 1 then
    raise exception 'a retention hold change raises the version by one' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists retention_hold_guard on platform.retention_hold;
create trigger retention_hold_guard before insert or update on platform.retention_hold
  for each row execute function platform.retention_hold_guard();

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 18';
