// M9-11: the tenant's product list over HTTP (`/v1/products`) and the optional product on a Deal (`product_id`),
// through the real composed server. Synthetic data only.
//
// Written from the task criteria before the code. Assumed beyond the task text (the builder may pick otherwise; change
// the line, not the intent): a product body is { id, name, sku (null when none), price_minor, currency, active,
// version }; `version` starts at 1 and every PATCH bumps it, and the ETag is `"<version>"` (If-Match, as on a Deal);
// list answers { data: [...] }; a Deal answers `product_id` (null when none) on GET and in the list.
//
// Criteria, each with its tests below:
//   1. a product is created, listed and deactivated (PATCH active:false); a duplicate SKU is a field error, not a 500;
//      the SKU never changes once set; PATCH needs If-Match; deals.view lists, deals.manage writes, nothing else
//   2. a deactivated product cannot be NEWLY referenced by a Deal (create, or an update that changes product_id); a Deal
//      that already references it is untouched by an update that does not change product_id
//   3. a Deal references no product (unchanged behaviour) or a product of its own tenant only: another tenant's active
//      product answers exactly like an id that does not exist
//   4. isolation: tenant B cannot list, update or deactivate tenant A's product (404 identical to an unknown id) and
//      still reads and writes its own; the composite key behind it is in test/deal-isolation.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ComposedApi, composeApi } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { grantPermissions, makeSession, stable, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface Product {
  id: string;
  name: string;
  sku: string | null;
  price_minor: number | string;
  currency: string;
  active: boolean;
  version: number;
}
const clock = new TestClock('2026-12-11T09:00:00Z');
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage', 'inquiry_settings.manage'];
const MANAGE = [...CONTACTS, ...INQUIRIES, 'deals.view', 'deals.manage'];
const VIEW = [...CONTACTS, 'deals.view'];

let t: TestDb;
let app: ComposedApi;
let base: string;
let A: Tenant;
let B: Tenant;
let managerA: string;
let viewerA: string;
let noDealsA: string;
let managerB: string;
let seq = 0;

async function member(tenantId: string, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, membershipId, clock.now(), []);
  }
  return makeSession(t.db, tenantId, membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  const log = createLogger({
    clock,
    destination: { write: () => true } as never,
  }).with({ tenantId: 'platform', correlationId: 'test' });
  const config = loadConfig({});
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock });
  base = `http://127.0.0.1:${await app.server.listen()}`;
  A = await makeTenant(t.db, 'Product API A', 'AE');
  B = await makeTenant(t.db, 'Product API B', 'IN');
  managerA = await member(A.tenantId, MANAGE);
  viewerA = await member(A.tenantId, VIEW);
  noDealsA = await member(A.tenantId, CONTACTS);
  managerB = await member(B.tenantId, MANAGE);
}, 60_000);
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
});

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => send('GET', cookie, path);
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });

async function newProduct(cookie: string, extra: Record<string, unknown> = {}): Promise<Product> {
  const n = ++seq;
  const res = await send('POST', cookie, '/v1/products', {
    name: `Whitening kit ${n}`,
    price_minor: 25_000,
    currency: 'AED',
    ...extra,
  });
  expect(res.status, `creating product ${n}: ${JSON.stringify(extra)}`).toBe(201);
  return (await res.json()) as Product;
}
const listProducts = async (cookie: string): Promise<Product[]> => {
  const res = await get(cookie, '/v1/products');
  expect(res.status).toBe(200);
  return (await res.json()).data as Product[];
};
const patchProduct = (cookie: string, p: { id: string; version: number }, body: unknown) =>
  send('PATCH', cookie, `/v1/products/${p.id}`, body, { 'if-match': `"${p.version}"` });
const deactivate = async (cookie: string, p: Product) => {
  const res = await patchProduct(cookie, p, { active: false });
  expect(res.status, 'deactivating').toBe(200);
};

// a Contact, an Inquiry of theirs, then Deals on it
async function inquiryOf(cookie: string, tn: Tenant): Promise<string> {
  const c = await send('POST', cookie, '/v1/contacts', {
    name: `Product Lead ${++seq}`,
    location_id: tn.locationIds[0],
  });
  expect(c.status).toBe(201);
  const i = await send('POST', cookie, '/v1/inquiries', {
    contact_id: (await c.json()).id,
    location_id: tn.locationIds[0],
  });
  expect(i.status).toBe(201);
  return (await i.json()).id as string;
}
const createDeal = (cookie: string, inquiryId: string, extra: Record<string, unknown> = {}) =>
  send('POST', cookie, '/v1/deals', {
    inquiry_id: inquiryId,
    amount_minor: 300_000,
    currency: 'AED',
    ...extra,
  });
async function newDeal(cookie: string, tn: Tenant, extra: Record<string, unknown> = {}) {
  const res = await createDeal(cookie, await inquiryOf(cookie, tn), extra);
  expect(res.status, JSON.stringify(extra)).toBe(201);
  return (await res.json()) as { id: string; version: number };
}
const readDeal = async (cookie: string, id: string) => {
  const res = await get(cookie, `/v1/deals/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; product_id: string | null; amount_minor: number | string };
};
const patchDeal = (cookie: string, d: { id: string; version: number }, body: unknown) =>
  send('PATCH', cookie, `/v1/deals/${d.id}`, body, { 'if-match': `"${d.version}"` });
/** the field errors of a 400 */
const fieldErrors = async (res: Response) => {
  expect(res.status).toBe(400);
  return ((await res.json()).errors ?? []) as { field: string; code: string }[];
};

describe('products over HTTP', () => {
  it('creates a product (idempotent), lists it and deactivates it; the price and the deactivation show in the list', async () => {
    const key = uuidv7();
    const body = { name: 'Scaling visit', sku: 'SCALE-1', price_minor: 18_000, currency: 'AED' };
    const first = await send('POST', managerA, '/v1/products', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    const p = (await first.json()) as Product;
    expect(p).toMatchObject({ name: 'Scaling visit', sku: 'SCALE-1', currency: 'AED', active: true });
    expect(Number(p.price_minor)).toBe(18_000);
    const again = await send('POST', managerA, '/v1/products', body, { 'idempotency-key': key });
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect((await again.json()).id).toBe(p.id);

    expect((await listProducts(viewerA)).filter((x) => x.id === p.id)).toHaveLength(1);

    const res = await patchProduct(managerA, p, { name: 'Scaling and polish', price_minor: 20_000 });
    expect(res.status).toBe(200);
    await deactivate(managerA, { ...p, version: p.version + 1 });
    const after = (await listProducts(viewerA)).find((x) => x.id === p.id);
    expect(after).toMatchObject({ name: 'Scaling and polish', sku: 'SCALE-1', active: false });
    expect(Number(after?.price_minor)).toBe(20_000);
    expect(after?.version).toBe(p.version + 2);
  });

  it('a duplicate SKU in the tenant is a field error on sku (400), not a 500; the same SKU in another tenant is fine', async () => {
    await newProduct(managerA, { sku: 'DUP-API-1' });
    const dup = await send('POST', managerA, '/v1/products', {
      name: 'Another',
      sku: 'DUP-API-1',
      price_minor: 1,
      currency: 'AED',
    });
    expect(await fieldErrors(dup)).toEqual([{ field: 'sku', code: 'duplicate' }]);
    expect(await newProduct(managerB, { sku: 'DUP-API-1' })).toMatchObject({ sku: 'DUP-API-1' });
  });

  it('the SKU never changes once set, and a PATCH without If-Match (428) or with a stale one (412) changes nothing', async () => {
    const p = await newProduct(managerA, { sku: 'KEEP-1' });
    // the SKU may be refused (400) or ignored; it must never change
    await patchProduct(managerA, p, { sku: 'CHANGED-1', name: 'Renamed attempt' });
    expect((await listProducts(managerA)).find((x) => x.id === p.id)?.sku).toBe('KEEP-1');

    const now = (await listProducts(managerA)).find((x) => x.id === p.id) as Product;
    expect((await send('PATCH', managerA, `/v1/products/${p.id}`, { active: false })).status).toBe(428);
    const stale = await send(
      'PATCH',
      managerA,
      `/v1/products/${p.id}`,
      { active: false },
      { 'if-match': '"9999"' },
    );
    expect(stale.status).toBe(412);
    expect((await listProducts(managerA)).find((x) => x.id === p.id)).toMatchObject({
      active: true,
      version: now.version,
    });
  });

  it('deals.view lists, deals.manage writes; a person with neither is refused', async () => {
    const p = await newProduct(managerA);
    expect((await get(viewerA, '/v1/products')).status).toBe(200);
    expect(
      (await send('POST', viewerA, '/v1/products', { name: 'Nope', price_minor: 1, currency: 'AED' })).status,
    ).toBe(403);
    expect((await patchProduct(viewerA, p, { active: false })).status).toBe(403);
    expect((await get(noDealsA, '/v1/products')).status).toBe(403);
    expect((await listProducts(managerA)).find((x) => x.id === p.id)?.active).toBe(true);
  });

  it('a deals.manage grant scoped to one Location is not enough to write products (403): the product list is tenant-wide', async () => {
    const oneLocation = await member(A.tenantId, MANAGE, A.locationIds[0]);
    const p = await newProduct(managerA);
    expect(
      (await send('POST', oneLocation, '/v1/products', { name: 'Scoped', price_minor: 1, currency: 'AED' }))
        .status,
    ).toBe(403);
    expect((await patchProduct(oneLocation, p, { active: false })).status).toBe(403);
    expect((await listProducts(managerA)).find((x) => x.id === p.id)?.active).toBe(true);
  });
});

describe('a Deal and its optional product', () => {
  it('a Deal with no product behaves as before (product_id null) and can be given one and have it cleared', async () => {
    const plain = await newDeal(managerA, A);
    expect((await readDeal(viewerA, plain.id)).product_id).toBeNull();

    const p = await newProduct(managerA);
    const withProduct = await newDeal(managerA, A, { product_id: p.id });
    expect((await readDeal(viewerA, withProduct.id)).product_id).toBe(p.id);
    const list = await (await get(viewerA, '/v1/deals?limit=200')).json();
    expect(list.data.find((d: { id: string }) => d.id === withProduct.id).product_id).toBe(p.id);

    const set = await patchDeal(managerA, plain, { product_id: p.id });
    expect(set.status).toBe(200);
    expect((await readDeal(viewerA, plain.id)).product_id).toBe(p.id);
    const cleared = await patchDeal(
      managerA,
      { id: plain.id, version: plain.version + 1 },
      { product_id: null },
    );
    expect(cleared.status).toBe(200);
    expect((await readDeal(viewerA, plain.id)).product_id).toBeNull();
  });

  it('a deactivated product cannot be newly referenced, on create or on an update that sets it', async () => {
    const dead = await newProduct(managerA);
    await deactivate(managerA, dead);
    const inquiryId = await inquiryOf(managerA, A);
    expect(await fieldErrors(await createDeal(managerA, inquiryId, { product_id: dead.id }))).toEqual([
      { field: 'product_id', code: 'inactive' },
    ]);
    // the refused create left no Deal on that Inquiry, so the same Inquiry still takes a plain one
    expect((await createDeal(managerA, inquiryId)).status).toBe(201);

    const d = await newDeal(managerA, A);
    expect(await fieldErrors(await patchDeal(managerA, d, { product_id: dead.id }))).toEqual([
      { field: 'product_id', code: 'inactive' },
    ]);
    expect((await readDeal(managerA, d.id)).product_id).toBeNull();
    // moving a Deal from a live product to a deactivated one is a new reference too
    const live = await newProduct(managerA);
    const onLive = await newDeal(managerA, A, { product_id: live.id });
    expect(await fieldErrors(await patchDeal(managerA, onLive, { product_id: dead.id }))).toEqual([
      { field: 'product_id', code: 'inactive' },
    ]);
    expect((await readDeal(managerA, onLive.id)).product_id).toBe(live.id);
  });

  it('a Deal that already references a product is untouched when the product is deactivated later: an update that leaves product_id alone, or sends it unchanged, still succeeds', async () => {
    const p = await newProduct(managerA);
    const d = await newDeal(managerA, A, { product_id: p.id });
    await deactivate(managerA, p);

    const unrelated = await patchDeal(managerA, d, { amount_minor: 410_000 });
    expect(unrelated.status, 'an update that does not mention product_id').toBe(200);
    const sameId = await patchDeal(
      managerA,
      { id: d.id, version: d.version + 1 },
      { amount_minor: 420_000, product_id: p.id },
    );
    expect(sameId.status, 'an update that sends the same product_id').toBe(200);
    const after = await readDeal(managerA, d.id);
    expect(after.product_id).toBe(p.id);
    expect(Number(after.amount_minor)).toBe(420_000);
    // it can still be cleared: leaving a deactivated product is never refused
    const cleared = await patchDeal(managerA, { id: d.id, version: d.version + 2 }, { product_id: null });
    expect(cleared.status).toBe(200);
  });

  it("another tenant's active product answers exactly like an id that does not exist; the tenant's own product is accepted", async () => {
    const bProduct = await newProduct(managerB);
    expect(bProduct.active).toBe(true);
    const unknownId = uuidv7();
    const foreign = await fieldErrors(
      await createDeal(managerA, await inquiryOf(managerA, A), { product_id: bProduct.id }),
    );
    const missing = await fieldErrors(
      await createDeal(managerA, await inquiryOf(managerA, A), { product_id: unknownId }),
    );
    expect(foreign).toEqual([{ field: 'product_id', code: 'unknown' }]);
    expect(foreign).toEqual(missing);
    // on an update too
    const d = await newDeal(managerA, A);
    expect(await fieldErrors(await patchDeal(managerA, d, { product_id: bProduct.id }))).toEqual(foreign);
    expect((await readDeal(managerA, d.id)).product_id).toBeNull();
    // B uses its own product, and A's product is just as foreign to B
    const own = await newDeal(managerB, B, { product_id: bProduct.id });
    expect((await readDeal(managerB, own.id)).product_id).toBe(bProduct.id);
    const aProduct = await newProduct(managerA);
    expect(
      await fieldErrors(
        await createDeal(managerB, await inquiryOf(managerB, B), { product_id: aProduct.id }),
      ),
    ).toEqual(foreign);
  });
});

describe('isolation', () => {
  it("tenant B cannot list, update or deactivate tenant A's product (404 like an unknown id) and still reads and writes its own", async () => {
    const aProduct = await newProduct(managerA, { name: 'Isolation probe A' });
    const bProduct = await newProduct(managerB, { name: 'Isolation probe B' });

    const seenByB = await listProducts(managerB);
    expect(seenByB.map((x) => x.id)).toContain(bProduct.id);
    expect(seenByB.map((x) => x.id)).not.toContain(aProduct.id);
    expect((await listProducts(managerA)).map((x) => x.id)).not.toContain(bProduct.id);

    for (const body of [{ active: false }, { name: 'Taken over' }, { price_minor: 1 }]) {
      const foreign = await patchProduct(managerB, aProduct, body);
      const unknown = await patchProduct(managerB, { id: uuidv7(), version: aProduct.version }, body);
      expect(foreign.status, JSON.stringify(body)).toBe(404);
      // same answer as an id that does not exist, apart from the id inside the problem's own instance
      const norm = async (r: Response) =>
        JSON.stringify(await whole(r)).replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
          '<id>',
        );
      expect(await norm(foreign)).toBe(await norm(unknown));
    }
    const untouched = (await listProducts(managerA)).find((x) => x.id === aProduct.id);
    expect(untouched).toMatchObject({ name: 'Isolation probe A', active: true, version: aProduct.version });

    // and B's own product can be changed, so the refusals above are not "nothing works"
    expect((await patchProduct(managerB, bProduct, { active: false })).status).toBe(200);
    expect((await listProducts(managerB)).find((x) => x.id === bProduct.id)?.active).toBe(false);
  });
});
