--! Previous: sha1:1cb311ec495eab76949560f1d7d6a134c487a6cf
--! Hash: sha1:37eeb2e8519b8fab1572c69f59a24c1b39cd2382
--! Message: M17-16/17 support access hand-off, founder look and the add-only look read log

-- Write the migration here. Expand/contract only (PADR-025).

-- M17-16/M17-17 (PADR-102 points 7 and 11, 05f section 49): support access with the business's approval and the founder
-- look reach a business only through a one-time hand-off code, exchanged on the CRM address for a tenant-bound, read-only
-- session that ends with its grant or look. Expand only: three new platform tables (no tenant_id column, no row level
-- security; reasoned entries in tools/checks/db-catalog.ts). Nothing here is shown to a business.
set local lock_timeout = '5s';

do $m17_16$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.founder_look') is null then
    -- one founder look (05f section 49): an owner opens one business read-only for 1 to 8 hours, without its approval.
    -- A look touches nothing in the business: no Membership, no session row, no audit row. This row is the look's state and
    -- what its view session is authorised from; the start and end are also rows of platform.operator_action, and each read
    -- a row of operator_look_read.
    create table platform.founder_look (
      id                uuid primary key default uuidv7(),
      operator_id       uuid not null references platform.operator (id),
      business_id       uuid not null,
      reason_code       text not null check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      ticket            text not null check (ticket ~ '^[A-Z]{2,10}-[0-9]{1,10}$'),
      duration_minutes  integer not null check (duration_minutes between 60 and 480),
      started_at        timestamptz not null,
      expires_at        timestamptz not null,
      ended_at          timestamptz,
      end_reason        text check (end_reason in ('ended', 'expired', 'operator_disabled')),
      constraint founder_look_length check (expires_at = started_at + make_interval(mins => duration_minutes)),
      constraint founder_look_end_has_reason check ((ended_at is null) = (end_reason is null))
    );
  end if;

  if to_regclass('platform.operator_handoff') is null then
    -- PADR-102 point 11: one row per minted hand-off code. The code (random, single use, about 60 seconds) is stored only as
    -- an HMAC; at the exchange the same row becomes the CRM view session (the HMAC of the cookie secret, set once). Bound to
    -- exactly one approved support-access grant (grant_id, an iam.operator_access_request id of that business, with the
    -- grant's operator Membership) or one look (no Membership). Kept like the read log that names it; a code never exchanged
    -- and a session left idle are ended 'expired' by the hourly sweep, and every live one when the business is deleted.
    create table platform.operator_handoff (
      id                  uuid primary key default uuidv7(),
      code_hash           bytea not null unique check (octet_length(code_hash) = 32),
      operator_id         uuid not null references platform.operator (id),
      business_id         uuid not null,
      membership_id       uuid,
      look_id             uuid references platform.founder_look (id),
      grant_id            uuid,
      created_at          timestamptz not null,
      code_expires_at     timestamptz not null,
      used_at             timestamptz,
      session_token_hash  bytea unique check (octet_length(session_token_hash) = 32),
      last_seen_at        timestamptz,
      ended_at            timestamptz,
      end_reason          text check (end_reason in ('logout', 'ended', 'refused', 'expired')),
      constraint operator_handoff_one_target check ((look_id is null) <> (grant_id is null)),
      constraint operator_handoff_membership_for_grant check ((grant_id is null) = (membership_id is null)),
      constraint operator_handoff_code_short check (code_expires_at > created_at
                                                    and code_expires_at <= created_at + interval '2 minutes'),
      constraint operator_handoff_session_after_use check (session_token_hash is null or used_at is not null),
      constraint operator_handoff_end_has_reason check ((ended_at is null) = (end_reason is null)),
      -- the target of the read log's foreign key: a read row names its session, operator and business together
      constraint operator_handoff_session_of unique (id, operator_id, business_id)
    );
  end if;

  if to_regclass('platform.operator_look_read') is null then
    -- 05f section 49 point 6: each read of a view session, written FIRST in its own platform transaction before the read
    -- runs (the read is refused when this row cannot be written). The route template and the path-parameter ids only:
    -- never contents, query text or a value that is not a uuid. Kept like platform.operator_action (our activity log): add-only,
    -- insert and select; a trigger refuses the rest, except one change: when the business is being deleted (offboarding
    -- step 5), its rows lose their record ids (path_ids emptied). Pruning old rows needs a reviewed migration (the keep time
    -- is the owner team's setting, 05f section 48 point 7): no role has a delete path today.
    create table platform.operator_look_read (
      id           uuid primary key default uuidv7(),
      at           timestamptz not null,
      handoff_id   uuid not null,
      look_id      uuid references platform.founder_look (id),
      grant_id     uuid,
      operator_id  uuid not null references platform.operator (id),
      business_id  uuid not null,
      method       text not null check (method in ('GET', 'HEAD', 'POST')),
      route        text not null check (route ~ '^/v1(/[A-Za-z0-9_:.-]+)*$' and length(route) <= 200),
      path_ids     uuid[] not null default '{}' check (cardinality(path_ids) <= 8),
      constraint operator_look_read_one_target check ((look_id is null) <> (grant_id is null)),
      constraint operator_look_read_session foreign key (handoff_id, operator_id, business_id)
        references platform.operator_handoff (id, operator_id, business_id)
    );
  end if;
end
$m17_16$ language plpgsql;

-- indexes, comments and grants: outside the guards, safe to apply again
-- 05f section 49: one open look per owner, in one business at a time (an expired one is ended before a new start)
drop index if exists platform.founder_look_open;
create unique index if not exists founder_look_one_open on platform.founder_look (operator_id) where ended_at is null;
create index if not exists founder_look_business on platform.founder_look (business_id, started_at desc);
comment on table platform.founder_look is
  'M17-17/05f s49: founder looks (owner only, one business at a time, read-only, 1-8 h, hidden from the business); ids, codes and times only';
grant select, insert on platform.founder_look to crm_app;
grant update (ended_at, end_reason) on platform.founder_look to crm_app;

create index if not exists operator_handoff_look on platform.operator_handoff (look_id)
  where look_id is not null and ended_at is null;
drop index if exists platform.operator_handoff_grant;
create index if not exists operator_handoff_grant_live on platform.operator_handoff (grant_id)
  where grant_id is not null and ended_at is null;
create index if not exists operator_handoff_operator_live on platform.operator_handoff (operator_id) where ended_at is null;
create index if not exists operator_handoff_business on platform.operator_handoff (business_id);
comment on table platform.operator_handoff is
  'M17-16/PADR-102 p11: one-time hand-off codes and the read-only CRM view sessions they become; HMACs only';
grant select, insert on platform.operator_handoff to crm_app;
grant update (used_at, session_token_hash, last_seen_at, ended_at, end_reason) on platform.operator_handoff to crm_app;

create index if not exists operator_look_read_look on platform.operator_look_read (look_id, at desc) where look_id is not null;
create index if not exists operator_look_read_business on platform.operator_look_read (business_id, at desc);
create index if not exists operator_look_read_handoff on platform.operator_look_read (handoff_id, operator_id, business_id);
comment on table platform.operator_look_read is
  'M17-17/05f s49 p6: add-only log of every read in a founder look or support view; route template and ids only';
grant select, insert on platform.operator_look_read to crm_app;
grant update (path_ids) on platform.operator_look_read to crm_app;

create or replace function platform.founder_look_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if old.ended_at is not null then
    raise exception 'an ended founder look stays ended' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists founder_look_guard on platform.founder_look;
create trigger founder_look_guard before update on platform.founder_look
  for each row execute function platform.founder_look_guard();

-- a code is used once; a session token is set once (at the use) and never changed; an ended view session stays ended
create or replace function platform.operator_handoff_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if old.ended_at is not null then
    raise exception 'an ended hand-off session stays ended' using errcode = '23514';
  end if;
  if old.used_at is not null and new.used_at is distinct from old.used_at then
    raise exception 'a hand-off code is used once' using errcode = '23514';
  end if;
  if old.session_token_hash is not null and new.session_token_hash is distinct from old.session_token_hash then
    raise exception 'a hand-off session token is set once' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists operator_handoff_guard on platform.operator_handoff;
create trigger operator_handoff_guard before update on platform.operator_handoff
  for each row execute function platform.operator_handoff_guard();

create or replace function platform.operator_look_read_add_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  -- M11-14 offboarding: a business being deleted keeps who read, when and which route, without its record ids. Read in the
  -- business's own context (row security shows the application role only that business's tenant row).
  if tg_op = 'UPDATE'
     and new.path_ids = '{}'::uuid[]
     and (new.id, new.at, new.handoff_id, new.look_id, new.grant_id, new.operator_id, new.business_id, new.method, new.route)
         is not distinct from
         (old.id, old.at, old.handoff_id, old.look_id, old.grant_id, old.operator_id, old.business_id, old.method, old.route)
     and exists (select 1 from platform.tenant t
                  where t.id = old.business_id and t.state = 'offboarding' and t.offboarding_step = 5) then
    return new;
  end if;
  raise exception 'the founder look read log is add-only' using errcode = '23514';
end
$$;
drop trigger if exists operator_look_read_add_only on platform.operator_look_read;
create trigger operator_look_read_add_only before update or delete on platform.operator_look_read
  for each row execute function platform.operator_look_read_add_only();
drop trigger if exists operator_look_read_no_truncate on platform.operator_look_read;
create trigger operator_look_read_no_truncate before truncate on platform.operator_look_read
  for each statement execute function platform.operator_look_read_add_only();

-- ===================================================================================================================
-- 104 WHEN COMMITTED. SUPPORTED_SCHEMA {min: 104, latest: 104}: the hand-off exchange, the view gate, the look and support
-- routes, the hourly view sweep and the offboarding step read and write platform.founder_look, operator_handoff and
-- operator_look_read (42P01 on 103).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 104';
