--! Previous: sha1:78d61289843921299c3d1093f6a0967d7feec93f
--! Hash: sha1:1ba0a62c11dc43edbf1a658e58c508753a97718e
--! Message: contact merge requests: staff-confirmed merge record, schema version 17

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-07: staff-confirmed merge of duplicate Contacts (PADR-014, 029). One new tenant table in schema "contact";
-- no change to existing ones. A merge is two steps: staff propose (a row here, status 'proposed'), then a second
-- step confirms it (the merge runs in that transaction). The row stays as the merge record.
--  * Only one open proposal per losing Contact (partial unique index).
--  * The ids and codes only: no names, no reasons in free text.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('contact.merge_request') is not null then
    return;
  end if;

  create table contact.merge_request (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid default uuidv7(),
    -- the duplicate that goes away (becomes a tombstone pointing at the survivor) ...
    loser_id        uuid not null,
    -- ... and the Contact that stays
    survivor_id     uuid not null,
    status          text not null default 'proposed'
                    check (status in ('proposed', 'confirmed', 'cancelled', 'superseded')),
    proposed_by     uuid,
    proposed_at     timestamptz not null,
    -- who closed it (confirmed or cancelled) and when; a superseded proposal is closed by the system
    decided_by      uuid,
    decided_at      timestamptz,
    -- what the confirmed merge moved, as counts only (no ids of other people, no data)
    moved           jsonb check (moved is null or jsonb_typeof(moved) = 'object'),
    version         integer not null default 1 check (version >= 1),
    primary key (tenant_id, id),
    check (loser_id <> survivor_id),
    check ((status = 'proposed') = (decided_at is null)),
    check ((status = 'confirmed') = (moved is not null)),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, loser_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, survivor_id) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.merge_request');
  create unique index merge_request_open_loser_idx on contact.merge_request (tenant_id, loser_id)
    where status = 'proposed';
  create index merge_request_survivor_idx on contact.merge_request (tenant_id, survivor_id);
end
$migration$;

-- Repeatable as written. Never deleted (it is the merge record). Only the decision columns change.
revoke all on contact.merge_request from crm_app;
grant select, insert on contact.merge_request to crm_app;
grant update (status, decided_by, decided_at, moved, version) on contact.merge_request to crm_app;

-- A proposal starts open and a closed one stays closed; every change raises the version by one (defense in depth
-- inside the grants: crm_app may insert every column). Repeatable as written.
create or replace function contact.merge_request_guard() returns trigger
  language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'proposed' or new.version <> 1 or new.decided_by is not null or new.moved is not null then
      raise exception 'a merge request starts as an open proposal' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.status <> 'proposed' then
    raise exception 'a closed merge request stays closed' using errcode = '23514';
  end if;
  if new.version <> old.version + 1 then
    raise exception 'a merge request change raises the version by one' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists merge_request_guard on contact.merge_request;
create trigger merge_request_guard before insert or update on contact.merge_request
  for each row execute function contact.merge_request_guard();

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 17';
