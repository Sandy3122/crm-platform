// M17-14 (PADR-097 amendment 1 points 5 and 6): paying from inside the CRM. Money: full tests, on real PostgreSQL 18, through
// the real server; the provider calls are only queued here (they are covered by test/payments-online.test.ts). Synthetic
// data only; made-up keys are letters only.
// What must hold:
//   - every route needs `billing.pay` at the one permission point: without it 403, with it the route works;
//   - "Pay now" queues a hosted payment link for a due bundle (202) and answers the open one on a repeat (200); another
//     business's bundle is the same 404 as an unknown one; with the provider off it is 409 payment_refused provider_off;
//   - automatic renewal on and off from the business: 202, a repeat is 409 payment_refused (renewal_on / renewal_off);
//   - no card data and no key in any answer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordBundle } from '../src/platform/billing/admin.ts';
import { onlinePaymentKinds, setProviderEnabled, storeProviderKeys } from '../src/platform/billing/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

const clock = new TestClock('2026-12-26T09:00:00Z');
const registry = buildRuntime(clock).registry;
const secrets = new InMemorySecretStore();
const keys = testKeys();
const OPS = { operator: 'ops.handle', ticket: 'OPS-1714' };
const STRIPE_SECRET = 'sk_test_fakekey';
const STRIPE_HOOK = 'whsec_stripehooksigningsecret';

let t: TestDb;
let api: ApiHarness;
let payer = '';
let viewer = '';
let other = '';
let mine: Awaited<ReturnType<typeof makeTenant>>;
let theirs: Awaited<ReturnType<typeof makeTenant>>;
let dueBundle = '';
let theirBundle = '';

const unpaid = async (tenantId: string, startsOn: string) =>
  (
    await recordBundle(t.db, {
      tenantId,
      termMonths: 3,
      startsOn,
      amountMinor: 75_000,
      currency: 'AED',
      paid: false,
      actor: OPS,
      confirm: true,
      clock,
    })
  ).bundleId as string;
const get = (path: string, cookie: string) => fetch(`${api.base}${path}`, withSession(cookie));
const post = (path: string, cookie: string, key = uuidv7()) =>
  fetch(`${api.base}${path}`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': key }),
    body: '{}',
  });
const json = async (r: Response) => ({ status: r.status, body: await r.json() });
const enable = (enabled: boolean) =>
  setProviderEnabled(t.db, secrets, clock, { provider: 'stripe', enabled, production: false });

beforeAll(async () => {
  t = await createTestDb();
  for (const kind of onlinePaymentKinds({
    db: t.db,
    clock,
    registry: () => registry,
    secrets,
    fetch: (async () => new Response('{}', { status: 400 })) as typeof fetch,
    mailer: new OutboxMailer(),
    keys,
    appOrigin: 'https://app.example.invalid',
  }))
    registry.register(kind);
  api = await startApi(t.db, clock, { registry, permissions: platformPermissions() });
  mine = await makeTenant(t.db, 'Payco Own Business', 'AE');
  theirs = await makeTenant(t.db, 'Payco Other Business', 'AE');
  const now = clock.now();
  payer = await makeSession(t.db, mine.tenantId, mine.adminMembershipId as string, now, [
    'billing.view',
    'billing.pay',
  ]);
  const m2 = await makeTenant(t.db, 'Payco Viewer Business', 'AE');
  viewer = await makeSession(t.db, m2.tenantId, m2.adminMembershipId as string, now, ['billing.view']);
  other = await makeSession(t.db, theirs.tenantId, theirs.adminMembershipId as string, now, [
    'billing.view',
    'billing.pay',
  ]);
  dueBundle = await unpaid(mine.tenantId, '2026-12-01');
  theirBundle = await unpaid(theirs.tenantId, '2026-12-01');
  await storeProviderKeys(t.db, secrets, clock, {
    provider: 'stripe',
    mode: 'test',
    apiKeys: { secretKey: STRIPE_SECRET },
    hookSecret: STRIPE_HOOK,
    production: false,
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('billing.pay at the one permission point', () => {
  it('without billing.pay every route is 403; with it the online view answers', async () => {
    expect((await get('/v1/billing/online', viewer)).status).toBe(403);
    expect((await post(`/v1/billing/bundles/${dueBundle}/pay`, viewer)).status).toBe(403);
    expect((await post('/v1/billing/renewal', viewer)).status).toBe(403);
    expect((await post('/v1/billing/renewal/cancel', viewer)).status).toBe(403);
    const view = await json(await get('/v1/billing/online', payer));
    expect(view).toEqual({
      status: 200,
      body: { provider: { name: 'stripe', enabled: false }, links: [], renewal: null },
    });
  });
});

describe('Pay now', () => {
  it('with the provider off: 409 payment_refused provider_off, nothing queued', async () => {
    const r = await json(await post(`/v1/billing/bundles/${dueBundle}/pay`, payer));
    expect(r).toMatchObject({
      status: 409,
      body: { code: 'payment_refused', errors: [{ code: 'provider_off' }] },
    });
    expect((await json(await get('/v1/billing/online', payer))).body.links).toEqual([]);
  });

  it("another business's bundle, an unknown and a malformed id are the same 404", async () => {
    await enable(true);
    for (const id of [theirBundle, uuidv7(), 'not-an-id']) {
      const r = await json(await post(`/v1/billing/bundles/${id}/pay`, payer));
      expect(r, id).toMatchObject({ status: 404, body: { code: 'not_found' } });
    }
  });

  it('queues a link for the due bundle (202), and the repeat answers the same link (200); no key in the answer', async () => {
    const first = await post(`/v1/billing/bundles/${dueBundle}/pay`, payer);
    const a = await json(first);
    expect(a).toMatchObject({
      status: 202,
      body: { link: { bundle_id: dueBundle, state: 'requested', url: null } },
    });
    const b = await json(await post(`/v1/billing/bundles/${dueBundle}/pay`, payer));
    expect(b).toMatchObject({ status: 200, body: { link: { id: a.body.link.id } } });
    const view = await json(await get('/v1/billing/online', payer));
    expect(view.body.links).toHaveLength(1);
    expect(view.body.provider).toEqual({ name: 'stripe', enabled: true });
    expect(JSON.stringify([a.body, b.body, view.body])).not.toMatch(/sk_test|whsec_/);
    // the other business sees none of it
    expect((await json(await get('/v1/billing/online', other))).body.links).toEqual([]);
  });
});

describe('automatic renewal from the business', () => {
  it('on (202), on again 409 renewal_on, cancel (202) and again (202, the same), never on: 409 renewal_off', async () => {
    const on = await json(await post('/v1/billing/renewal', payer));
    expect(on).toMatchObject({
      status: 202,
      body: { renewal: { state: 'requested', term_months: 3, amount_minor: 75_000, currency: 'AED' } },
    });
    const twice = await json(await post('/v1/billing/renewal', payer));
    expect(twice).toMatchObject({
      status: 409,
      body: { code: 'payment_refused', errors: [{ code: 'renewal_on' }] },
    });
    const off = await json(await post('/v1/billing/renewal/cancel', payer));
    expect(off).toMatchObject({ status: 202, body: { renewal: { state: 'cancel_requested' } } });
    // cancelling twice is the same cancel (no second provider call)
    const offAgain = await json(await post('/v1/billing/renewal/cancel', payer));
    expect(offAgain).toMatchObject({ status: 202, body: { renewal: { state: 'cancel_requested' } } });
    // a business that never switched it on: 409 renewal_off
    const never = await json(await post('/v1/billing/renewal/cancel', other));
    expect(never).toMatchObject({
      status: 409,
      body: { code: 'payment_refused', errors: [{ code: 'renewal_off' }] },
    });
  });

  it('with the provider off, renewal cannot start but the business could still cancel above', async () => {
    await enable(false);
    const r = await json(await post('/v1/billing/renewal', other));
    expect(r).toMatchObject({
      status: 409,
      body: { code: 'payment_refused', errors: [{ code: 'provider_off' }] },
    });
  });
});

describe('review fixes: races and a suspended business', () => {
  let race = '';
  let raceTenant = '';
  let raceBundle = '';
  beforeAll(async () => {
    await enable(true);
    const b = await makeTenant(t.db, 'Payco Race Business', 'AE');
    raceTenant = b.tenantId;
    // roles.manage makes the session admin-tier: only a tenant admin gets into a suspended business at all (M11-07)
    race = await makeSession(t.db, b.tenantId, b.adminMembershipId as string, clock.now(), [
      'billing.view',
      'billing.pay',
      'roles.manage',
    ]);
    raceBundle = await unpaid(b.tenantId, '2026-12-01');
  });

  it('two Pay now at the same moment: one link made (202), the other answers it (200), never a 500', async () => {
    const [a, b] = await Promise.all([
      json(await post(`/v1/billing/bundles/${raceBundle}/pay`, race)),
      json(await post(`/v1/billing/bundles/${raceBundle}/pay`, race)),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 202]);
    expect(a.body.link.id).toBe(b.body.link.id);
    expect((await json(await get('/v1/billing/online', race))).body.links).toHaveLength(1);
  });

  it('two switch-ons at the same moment: one renewal (202), the other 409 renewal_on, never a 500', async () => {
    const both = await Promise.all([
      json(await post('/v1/billing/renewal', race)),
      json(await post('/v1/billing/renewal', race)),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(both.find((r) => r.status === 409)?.body.errors).toEqual([
      { field: 'request', code: 'renewal_on' },
    ]);
  });

  it('a suspended business can still pay and cancel renewal; starting renewal and other writes are 403 tenant_suspended', async () => {
    const root = await t.raw('postgres');
    try {
      await root.query(
        "update platform.tenant set state = 'suspended', suspended_at = $1, state_changed_at = $1 where id = $2",
        [clock.now(), raceTenant],
      );
      const pay = await json(await post(`/v1/billing/bundles/${raceBundle}/pay`, race));
      expect(pay).toMatchObject({ status: 200, body: { link: { bundle_id: raceBundle } } });
      const cancel = await json(await post('/v1/billing/renewal/cancel', race));
      expect(cancel).toMatchObject({ status: 202, body: { renewal: { state: 'cancel_requested' } } });
      const start = await json(await post('/v1/billing/renewal', race));
      expect(start).toMatchObject({ status: 403, body: { code: 'tenant_suspended' } });
      const other = await json(await post('/v1/locations', race));
      expect(other).toMatchObject({ status: 403, body: { code: 'tenant_suspended' } });
    } finally {
      await root.end();
    }
  });
});
