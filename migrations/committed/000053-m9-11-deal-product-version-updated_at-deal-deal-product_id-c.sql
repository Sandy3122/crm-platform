--! Previous: sha1:a7fd6da824d514226a77e5f258741b243be32215
--! Hash: sha1:f2b2d9c4cc7f9869f254fcc9e47c353097c211ce
--! Message: M9-11: deal.product version/updated_at, deal.deal.product_id composite link, grants, schema 53

-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-11: products can be changed and deactivated, and a Deal may name one product (owner decision 6). Expand only:
-- two new columns on deal.product (version for If-Match, updated_at), one new optional column on deal.deal, and
-- column-level UPDATE grants. Unlike M9-10, this build reads the new columns unconditionally (createDeal always
-- writes product_id; the product routes read version), so `min` moves to 53 too.
--
-- The SKU is NOT in the update grant: once set it never changes (same reasoning as contact.tag_definition.code).
-- deal.deal.product_id is a composite key (tenant_id, product_id), so a Deal can never point at another tenant's
-- product, even when written directly. The defaults are constants or stable (metadata only, no table rewrite); the
-- application passes the platform clock for updated_at.
-- ---------------------------------------------------------------------------------------------------------------
alter table deal.product add column if not exists version integer not null default 1;
alter table deal.product add column if not exists updated_at timestamptz not null default now();
alter table deal.deal add column if not exists product_id uuid;
do $m911product$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if not exists (select 1 from pg_constraint where conrelid = 'deal.deal'::regclass
                  and conname = 'deal_product_fk') then
    -- deal.deal is small (no production tenant yet): add and validate in one go
    alter table deal.deal add constraint deal_product_fk
      foreign key (tenant_id, product_id) references deal.product (tenant_id, id) not valid;
    alter table deal.deal validate constraint deal_product_fk;
  end if;
end
$m911product$;
create index if not exists deal_product_idx on deal.deal (tenant_id, product_id)
  where product_id is not null;

grant update (version, updated_at, name, price_minor, currency, active) on deal.product to crm_app;
grant update (product_id) on deal.deal to crm_app;

-- M9-11: the schema this migration leaves behind, the next after 000052. Its own statement (matching 000052).
-- SUPPORTED_SCHEMA {min: 53, latest: 53} — this build needs the new columns to exist.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 53';
