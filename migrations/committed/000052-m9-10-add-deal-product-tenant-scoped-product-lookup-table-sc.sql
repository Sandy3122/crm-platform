--! Previous: sha1:277a7d93c9ed30b8af583380e06f0c5a0d30d4ed
--! Hash: sha1:a7fd6da824d514226a77e5f258741b243be32215
--! Message: M9-10: add deal.product (tenant-scoped product lookup table), schema 52

-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-10: the tenant's product list (PADR-017, owner decision 6). Expand only: one new table, nothing else changes,
-- so an older release ignores it and keeps running. The migration still moves the schema version to 52 (statement
-- at the end): `latest` tracks the newest migration. Nothing reads the table yet (M9-11 adds the routes), so `min`
-- stays 51.
--
-- Owned by the Deal module (same schema as deal.deal): products are what a Deal's line items will point at, and
-- configuration lives with the module it configures. Money follows deal.deal: minor units, never negative, an
-- ISO 4217 code of three capital letters. The SKU is optional; when set it is never blank and is unique inside the
-- tenant. A plain unique key (NULLs distinct) lets any number of products have no SKU.
-- ---------------------------------------------------------------------------------------------------------------
do $m910product$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('deal.product') is not null then return; end if;

  create table deal.product (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid not null default uuidv7(),
    name        text not null check (length(btrim(name)) between 1 and 200),
    -- the clinic's own code for the item; optional, never blank
    sku         text check (sku is null or length(btrim(sku)) between 1 and 64),
    price_minor bigint not null check (price_minor >= 0),
    currency    text not null check (currency ~ '^[A-Z]{3}$'),
    active      boolean not null default true,
    created_at  timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, sku)
  );
  call platform.protect_tenant_table('deal.product');
  grant select, insert on deal.product to crm_app;
end
$m910product$;

-- M9-10: the schema this migration leaves behind, the next after 000051. Its own statement, outside the guarded
-- block above (that block returns early on a re-apply). Nothing reads deal.product yet, so builds on schema 51
-- keep working: SUPPORTED_SCHEMA {min: 51, latest: 52}.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 52';
