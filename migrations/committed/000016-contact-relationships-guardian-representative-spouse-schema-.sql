--! Previous: sha1:b1e42c103dcfc0d1765d3779675cfaba7faea817
--! Hash: sha1:78d61289843921299c3d1093f6a0967d7feec93f
--! Message: contact relationships: guardian, representative, spouse, schema version 16

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-06: relationships between Contacts (PADR-028, 040): guardian_of, authorized_representative_of, spouse_of.
-- One new tenant table in schema "contact"; no change to existing ones. The types that change access
-- (guardian_of, authorized_representative_of) are a fixed platform-defined set; spouse_of grants nothing.
-- A relationship gives access only while it is verified, not revoked, inside its validity window and (guardian_of)
-- the ward is under the age of majority of the ward's Location. The scope limits what it opens.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('contact.relationship') is not null then
    return;
  end if;

  create table contact.relationship (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid default uuidv7(),
    -- the guardian, representative or spouse ...
    from_contact_id       uuid not null,
    -- ... of this person (the ward or the person represented)
    to_contact_id         uuid not null,
    type                  text not null check (type in ('guardian_of', 'authorized_representative_of', 'spouse_of')),
    -- what the relationship opens: appointments, contact_details, health (spouse_of has none)
    scope                 text[] not null default '{}'
                          check (scope <@ array['appointments', 'contact_details', 'health']::text[]),
    -- how the authorization was recorded: a short code and an id or code of the evidence (never free text)
    authorization_source  text check (authorization_source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    authorization_ref     text check (authorization_ref ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    verified_at           timestamptz,
    verified_by           uuid,
    valid_from            timestamptz,
    valid_until           timestamptz,
    revoked_at            timestamptz,
    revoked_by            uuid,
    revoke_reason         text check (revoke_reason ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    version               integer not null default 1 check (version >= 1),
    created_by            uuid,
    created_at            timestamptz not null,
    updated_at            timestamptz not null,
    primary key (tenant_id, id),
    check (from_contact_id <> to_contact_id),
    check (valid_until is null or valid_from is null or valid_until > valid_from),
    check ((revoked_at is null) = (revoke_reason is null)),
    check ((verified_at is null) = (verified_by is null)),
    -- an access-changing type needs a recorded authorization source; spouse_of opens nothing
    check ((type = 'spouse_of' and scope = '{}')
           or (type <> 'spouse_of' and authorization_source is not null and cardinality(scope) > 0)),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, from_contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, to_contact_id) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.relationship');
  -- one live relationship of a type between two Contacts; a revoked one makes room for a new one
  create unique index relationship_live_idx on contact.relationship (tenant_id, from_contact_id, to_contact_id, type)
    where revoked_at is null;
  create index relationship_to_idx on contact.relationship (tenant_id, to_contact_id);
  create index relationship_from_idx on contact.relationship (tenant_id, from_contact_id);
end
$migration$;

-- Repeatable as written. Never deleted (the history stays). Only verification, revocation and validity change;
-- who, whom, type, scope and the authorization record can never be rewritten (a change is a new relationship).
revoke all on contact.relationship from crm_app;
grant select, insert on contact.relationship to crm_app;
grant update (verified_at, verified_by, valid_until, revoked_at, revoked_by, revoke_reason, version, updated_at)
  on contact.relationship to crm_app;

-- A relationship can only get narrower or stricter after it is made: a revocation is never undone, a
-- verification is never rewritten, the validity end never moves later. (Defense in depth: the grants already limit
-- the columns; this stops a buggy or hostile update inside them.) Repeatable as written.
create or replace function contact.relationship_guard() returns trigger
  language plpgsql as $$
begin
  if old.revoked_at is not null and (new.revoked_at is distinct from old.revoked_at
      or new.revoked_by is distinct from old.revoked_by or new.revoke_reason is distinct from old.revoke_reason) then
    raise exception 'a revoked relationship stays revoked' using errcode = '23514';
  end if;
  if old.verified_at is not null and (new.verified_at is distinct from old.verified_at
      or new.verified_by is distinct from old.verified_by) then
    raise exception 'a verification is never rewritten' using errcode = '23514';
  end if;
  if old.valid_until is not null and (new.valid_until is null or new.valid_until > old.valid_until) then
    raise exception 'the validity end never moves later' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists relationship_guard on contact.relationship;
create trigger relationship_guard before update on contact.relationship
  for each row execute function contact.relationship_guard();

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 16';
