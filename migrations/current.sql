-- Write the migration here. Expand/contract only (PADR-025).

-- ---------------------------------------------------------------------------------------------------------------
-- M6-10 slice 3: Contact tags (PADR-086, ACCEPTED by the owner 2026-12-03). Expand only: two new tables, no
-- existing table is touched, so an older release keeps running unchanged while this is applied.
--
-- A tag is a label from a closed list the tenant keeps (point 1). Staff and workflows only ever attach or remove an
-- existing tag ID, so no free text and no personal data can reach a Contact through a tag. The LABEL is tenant
-- configuration (like a choice option's label) and never goes to the feed, an event, the audit data or a log line.
-- ---------------------------------------------------------------------------------------------------------------
do $m610tags$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch, and the two tables are made in one step
  if to_regclass('contact.contact_tag') is not null then
    return;
  end if;

  create table contact.tag_definition (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id         uuid not null default uuidv7(),
    -- the stable code automations and imports name; lower-case, never a label and never a person's words
    code       text not null check (code ~ '^[a-z][a-z0-9_]{1,62}$'),
    label      text not null check (length(label) between 1 and 60),
    -- retired: it can no longer be added, but Contacts that carry it keep it (point 1: never deleted while in use)
    retired    boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, code)
  );
  call platform.protect_tenant_table('contact.tag_definition');
  grant select, insert on contact.tag_definition to crm_app;
  -- only the label and the retired flag may be rewritten: a code other systems already name never changes under them
  grant update (label, retired, updated_at) on contact.tag_definition to crm_app;

  create table contact.contact_tag (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    contact_id      uuid not null,
    tag_id          uuid not null,
    added_at        timestamptz not null,
    -- the origin that attached it (`user`, `automation`, `import` ...): a code, so a tag's provenance is readable
    added_by_origin text not null check (added_by_origin ~ '^[a-z][a-z_]{1,30}$'),
    -- (tenant, contact, tag) as the primary key IS the uniqueness of point 1 and the (tenant, contact) index of
    -- point 11 at the same time: reading a Contact's tags is a prefix scan of this key, so no second index is made.
    primary key (tenant_id, contact_id, tag_id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, tag_id) references contact.tag_definition (tenant_id, id)
  );
  -- the other direction (point 11): "who carries this tag", for the Contact-list filter and a saved view's audience
  create index contact_tag_by_tag on contact.contact_tag (tenant_id, tag_id, contact_id);
  call platform.protect_tenant_table('contact.contact_tag');
  -- insert and delete, no update: a tag is attached or taken off, never rewritten in place. Erasure (PADR-086 point
  -- 6) deletes the person's rows through this same grant, inside the erasure transaction.
  grant select, insert, delete on contact.contact_tag to crm_app;
end
$m610tags$;

-- The schema this migration leaves behind. The build's `SUPPORTED_SCHEMA` is raised to {min: 46, latest: 46}: this
-- build WRITES `contact.contact_tag` and reads `contact.tag_definition`, which schema 45 does not have, so it
-- cannot run against 45 (the same reason 000041 and 000045 raised `min`, not only `latest`).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 46';
