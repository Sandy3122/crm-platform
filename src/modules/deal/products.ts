// The tenant's product list (M9-11; PADR-017, owner decision 6). A product is tenant configuration, owned by the Deal
// module: a name, an optional SKU, a price in minor units and an ISO 4217 currency. A Deal may name one product
// (deal.deal.product_id). Nothing deletes a product: it is deactivated, so a Deal that already names it keeps it.
//
// RULES (tested in test/product-api.test.ts and test/proofs/a1-m9-product.test.ts):
//  * The SKU is unique per tenant and never changes once set (the database grants no UPDATE on it).
//  * Every change raises `version` by one; a write names the version it read (If-Match), a stale one is refused.
//  * Another tenant's product and an unknown id answer the same (row-level security hides the other tenant's row).
//  * The audit row holds ids and codes only; the product name is tenant text and stays out of it.
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { bad, type DealCtx, StaleDealVersion } from './commands.ts';

const CURRENCY = /^[A-Z]{3}$/;
export const MAX_PRODUCT_NAME = 200;
export const MAX_PRODUCT_SKU = 64;

export interface ProductRecord {
  id: string;
  name: string;
  sku: string | null;
  priceMinor: number;
  currency: string;
  active: boolean;
  version: number;
}

const COLUMNS = ['id', 'name', 'sku', 'price_minor', 'currency', 'active', 'version'] as const;

const toRecord = (r: {
  id: string;
  name: string;
  sku: string | null;
  price_minor: string | number;
  currency: string;
  active: boolean;
  version: number;
}): ProductRecord => ({
  id: r.id,
  name: r.name,
  sku: r.sku,
  priceMinor: Number(r.price_minor),
  currency: r.currency,
  active: r.active,
  version: r.version,
});

function checkName(name: unknown): string {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n.length === 0 || n.length > MAX_PRODUCT_NAME) return bad('name', 'invalid');
  return n;
}
function checkPrice(price: unknown): number {
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0)
    return bad('price_minor', 'invalid');
  return price;
}
function checkCurrency(currency: unknown): string {
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) return bad('currency', 'invalid');
  return currency;
}

/** The tenant's products, active and deactivated, by name. */
export async function listProducts(tx: TenantTx): Promise<ProductRecord[]> {
  const rows = await tx.db.selectFrom('deal.product').select(COLUMNS).orderBy('name').orderBy('id').execute();
  return rows.map(toRecord);
}

/** Another tenant's id, an unknown id and a malformed id are the same: undefined. */
export async function getProduct(tx: TenantTx, id: string): Promise<ProductRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('deal.product').select(COLUMNS).where('id', '=', id).executeTakeFirst();
  return r ? toRecord(r) : undefined;
}

export interface CreateProductInput {
  name: string;
  sku?: string | null;
  priceMinor: number;
  currency: string;
}

/** Creates a product. A SKU already used in the tenant is a field error (400 sku/duplicate), never a 500. */
export async function createProduct(c: DealCtx, input: CreateProductInput): Promise<ProductRecord> {
  const name = checkName(input.name);
  const sku = input.sku === undefined || input.sku === null ? null : input.sku.trim();
  if (sku !== null && (sku.length === 0 || sku.length > MAX_PRODUCT_SKU)) bad('sku', 'invalid');
  const price = checkPrice(input.priceMinor);
  const currency = checkCurrency(input.currency);
  const now = c.clock.now();
  // NULLs are distinct in the unique key: only a real duplicate SKU meets the conflict
  const made = await c.tx.db
    .insertInto('deal.product')
    .values({
      id: uuidv7(),
      name,
      sku,
      price_minor: price,
      currency,
      active: true,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'sku']).doNothing())
    .returning(COLUMNS)
    .executeTakeFirst();
  if (!made) return bad('sku', 'duplicate');
  const r = toRecord(made);
  await audit(c.tx, {
    ...c.actor,
    action: 'deal.product_created',
    entityType: 'deal_product',
    entityId: r.id,
    data: { version: r.version },
  });
  return r;
}

export interface UpdateProductInput {
  name?: string;
  priceMinor?: number;
  currency?: string;
  active?: boolean;
  /** refuse the change when the stored version is different (a lost update) */
  expectedVersion?: number;
}

/** Changes the name, price, currency or active flag. The SKU never changes. Unknown: not_found. */
export async function updateProduct(
  c: DealCtx,
  id: string,
  input: UpdateProductInput,
): Promise<ProductRecord> {
  const name = input.name !== undefined ? checkName(input.name) : undefined;
  const price = input.priceMinor !== undefined ? checkPrice(input.priceMinor) : undefined;
  const currency = input.currency !== undefined ? checkCurrency(input.currency) : undefined;
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('deal.product')
        .select(['id', 'version'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version)
    throw new StaleDealVersion(cur.version);
  const version = cur.version + 1;
  const r = await c.tx.db
    .updateTable('deal.product')
    .set({
      ...(name !== undefined ? { name } : {}),
      ...(price !== undefined ? { price_minor: price } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  const rec = toRecord(r);
  await audit(c.tx, {
    ...c.actor,
    action: input.active === false ? 'deal.product_deactivated' : 'deal.product_updated',
    entityType: 'deal_product',
    entityId: rec.id,
    data: { version, active: rec.active },
  });
  return rec;
}
