--! Previous: sha1:301228ba39651ce4560f2077f768392cfb6179eb
--! Hash: sha1:d8e0a274546d3067b4a23a8c2c9c8554420dbc94
--! Message: M16-12b C0 the connections to the ad platforms and their sign-in

-- Write the migration here. Expand/contract only (PADR-025).

-- M16 C0 (PADR-030, 031, 101; plan m16-12b-14 section 4 and its changes 2 to 5): where a business's connections to Meta and Google
-- are kept, before any route, screen or call to either of them. Two new tenant tables and one new column. Nothing existing changes
-- its meaning.
--  * adresult.connection: one row per connection to an ad platform. `platform` (`meta`, `google`), `purpose` (`results`, `test`,
--    `whatsapp`; Google only `results`), the account it sends to (`account_id`: a Meta dataset id, or a Google customer number of
--    10 digits; `login_account_id`: a Google manager account; `wa_account_id`: the WhatsApp Business account, exactly for
--    `whatsapp`), the REFERENCE to its token in the secret store (`secret_ref`; never the token), `status` (`pending` while it is
--    being made, `active`, `needs_token` after a restore or a move, `removed`) and its health (`ok`, `access_expired`, `blocked`,
--    with a short code and when it changed). The health is kept here only, per connection: a broken WhatsApp token never stops the
--    results of lead forms (change 4). At most one `pending` and one `active` per business, platform and purpose (partial unique
--    keys with tenant_id), so a swap is one transaction without a gap. A `pending` or `active` row names a secret; a
--    `needs_token` row never does.
--    The reference is only ever emptied (change 2): a removed or swapped-out row keeps it until the store said the secret is gone.
--    A `pending` row that never finished ends `removed` after an hour; its secret is deleted, then its reference emptied (the
--    hourly clean-up; a row that was never active keeps its reference for that hour, because a slow save may still land). A
--    connection row is never deleted, only ended `removed`.
--    adresult.connection_guard below enforces: the reference is only emptied, never set to another one; a removed row stays
--    removed; only a `pending` row becomes `active`, so "live" never returns by a restore or a move (those load `needs_token`);
--    the application role inserts only `pending` or `needs_token` rows. That the store said "gone" before the reference is
--    emptied is the order of the code (src/modules/adresult/connections.ts), not of the database.
--  * adresult.google_sign_in: a Google sign-in in progress (10 minutes): the hash of its state, the member and a hash of the
--    session that started it, the accounts chosen, when it ends and when it was used. Not exported (it lives 10 minutes). No secret.
--  * adresult.setting.send_website_leads: whether website leads are sent to Meta (M16-13c), default false (no migration in 13c).
-- Rights: crm_app reads and inserts both tables and deletes sign-ins only (the hourly clean-up deletes old sign-ins; a connection is
-- never deleted, only ended `removed`); updates named columns only: never the platform, the purpose, the accounts or the creation
-- of a connection (another account is another connection). Offboarding deletes through crm_deleter (protect_tenant_table), after the outside step removed
-- every secret (NAMES_A_SECRET). No connector, router or eraser right.
-- Expand only and re-runnable. Code of schema 92 never reads the new tables or the column. CREATE TABLE with its foreign key takes a
-- SHARE ROW EXCLUSIVE lock on platform.tenant for moments; ADD COLUMN with a constant default changes only the catalog, under a
-- short ACCESS EXCLUSIVE lock on adresult.setting. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_c0$
begin
  if to_regclass('adresult.connection') is not null then
    return;
  end if;

  create table adresult.connection (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                 uuid default uuidv7(),
    platform           text not null check (platform in ('meta', 'google')),
    purpose            text not null,
    account_id         text not null,
    login_account_id   text,
    wa_account_id      text,
    secret_ref         text,
    status             text not null default 'pending',
    health             text not null default 'ok',
    health_code        text,
    health_changed_at  timestamptz,
    checked_at         timestamptz,
    connected_by       uuid,
    version            integer not null default 1 check (version >= 1),
    created_at         timestamptz not null default now(),
    updated_at         timestamptz not null default now(),
    primary key (tenant_id, id),
    -- named: a later step that adds a purpose, a status or a health replaces the check by its name
    constraint connection_purpose_known check (purpose in ('results', 'test', 'whatsapp')),
    constraint connection_google_results_only check (platform = 'meta' or purpose = 'results'),
    constraint connection_status_known check (status in ('pending', 'active', 'needs_token', 'removed')),
    constraint connection_health_known check (health in ('ok', 'access_expired', 'blocked')),
    constraint connection_health_code_valid check (health_code is null or health_code ~ '^[a-z0-9_]{1,64}$'),
    constraint connection_account_valid
      check ((platform = 'meta' and account_id ~ '^[0-9]{1,20}$') or (platform = 'google' and account_id ~ '^[0-9]{10}$')),
    constraint connection_login_account_valid
      check (login_account_id is null or (platform = 'google' and login_account_id ~ '^[0-9]{10}$')),
    constraint connection_wa_account_iff_whatsapp
      check ((purpose = 'whatsapp') = (wa_account_id is not null) and (wa_account_id is null or wa_account_id ~ '^[0-9]{1,20}$')),
    constraint connection_secret_ref_valid
      check (secret_ref is null or secret_ref ~ '^sec_(meta_events_token|google_ads_refresh)_[0-9a-f]{32}$'),
    constraint connection_secret_while_open check (status not in ('pending', 'active') or secret_ref is not null),
    constraint connection_no_secret_needs_token check (status <> 'needs_token' or secret_ref is null)
  );
  call platform.protect_tenant_table('adresult.connection');
  -- one working connection and one being made per business, platform and purpose: the swap is one transaction
  create unique index connection_one_active on adresult.connection (tenant_id, platform, purpose) where status = 'active';
  create unique index connection_one_pending on adresult.connection (tenant_id, platform, purpose) where status = 'pending';
  -- the clean-up: rows that still name a secret but do not use it
  create index connection_secret_left_idx on adresult.connection (tenant_id, created_at)
    where secret_ref is not null and status <> 'active';

  create table adresult.google_sign_in (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid default uuidv7(),
    state_hash        bytea not null check (octet_length(state_hash) = 32),
    member_id         uuid not null,
    session_ref       bytea not null check (octet_length(session_ref) = 32),
    account_id        text check (account_id ~ '^[0-9]{10}$'),
    login_account_id  text check (login_account_id ~ '^[0-9]{10}$'),
    expires_at        timestamptz not null,
    used_at           timestamptz,
    created_at        timestamptz not null default now(),
    primary key (tenant_id, id),
    constraint google_sign_in_state_unique unique (tenant_id, state_hash),
    constraint google_sign_in_ten_minutes check (expires_at > created_at and expires_at <= created_at + interval '10 minutes')
  );
  call platform.protect_tenant_table('adresult.google_sign_in');
  create index google_sign_in_expires_idx on adresult.google_sign_in (tenant_id, expires_at);
end
$m16_c0$;

alter table adresult.setting add column if not exists send_website_leads boolean not null default false;

-- Defense in depth inside the grants (as adresult.ad_result_guard of 000092): the reference to a secret is only ever emptied
-- (never set to another one, so a secret can never be left without the row that names it); a removed connection stays removed;
-- only a connection being made becomes active (a restore or a move loads `needs_token`, so "live" never comes back by itself);
-- the application role inserts only a connection being made or one waiting for its token (never `active` or `removed`).
-- A fixed search path: the function names only pg_catalog.
create or replace function adresult.connection_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if tg_op = 'INSERT' then
    -- the application role (a superuser is a member of every role, so it is left out, as in 000067)
    if pg_has_role(current_user, 'crm_app', 'member') and current_setting('is_superuser') = 'off'
       and new.status not in ('pending', 'needs_token') then
      raise exception 'a new connection is being made or waits for its token' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.secret_ref is distinct from old.secret_ref and new.secret_ref is not null then
    raise exception 'a connection''s secret reference is only ever emptied' using errcode = '23514';
  end if;
  if old.status = 'removed' and new.status <> 'removed' then
    raise exception 'a removed connection stays removed' using errcode = '23514';
  end if;
  if new.status = 'active' and old.status not in ('pending', 'active') then
    raise exception 'only a connection being made becomes active' using errcode = '23514';
  end if;
  if new.status = 'pending' and old.status <> 'pending' then
    raise exception 'a connection never goes back to being made' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists connection_guard on adresult.connection;
create trigger connection_guard before insert or update on adresult.connection
  for each row execute function adresult.connection_guard();

-- Repeatable as written (the grants are outside the guard on purpose).
revoke all on adresult.connection, adresult.google_sign_in from crm_app;
grant select, insert on adresult.connection to crm_app;
grant select, insert, delete on adresult.google_sign_in to crm_app;
grant update (secret_ref, status, health, health_code, health_changed_at, checked_at, version, updated_at)
  on adresult.connection to crm_app;
grant update (used_at) on adresult.google_sign_in to crm_app;
grant update (send_website_leads) on adresult.setting to crm_app;

-- SUPPORTED_SCHEMA {min: 93, latest: 93}: the export, the restore, the move, the offboarding and the hourly clean-up read
-- adresult.connection and adresult.setting.send_website_leads, which schema 92 does not have (42P01, 42703 on 92).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 93';
