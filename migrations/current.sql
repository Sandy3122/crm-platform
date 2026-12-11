-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-10: the tenant's product list (PADR-017, owner decision 6). Expand only: one new table, nothing else changes,
-- so an older release ignores it and keeps running. Nothing reads it yet (M9-11 adds the routes), so the schema
-- version stays 51.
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
