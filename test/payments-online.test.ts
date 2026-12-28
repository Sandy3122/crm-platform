// M17-12 + M17-13 (PADR-097 amendment 1, 05f §51): Razorpay and Stripe behind the payment port. Money: full tests, on real
// PostgreSQL 18, with the providers' HTTP mocked (no network; test-mode shapes from the providers' documentation, see the
// sources at the top of src/platform/billing/razorpay.ts and stripe.ts). Synthetic data only; made-up keys are letters.
//
// Criteria (docs/build/TASKS-M17.md M17-12, M17-13), each with its tests below:
//   M17-12  a forged or replayed callback records nothing; the same payment event twice records one payment; a stale Stripe
//           timestamp is refused; providers off: no link can be made, manual billing still works; the business is found
//           from OUR row (a payload naming another business records nothing); a wrong amount goes to decision-due
//   M17-13  each successful charge records the next bundle and invoice; a failed charge never changes the business's state,
//           puts it on decision-due and e-mails its billing administrators; cancelling stops the next charge
// Also: the callback log is add-only for the application role; keys are never returned.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { recordBundle, recordBundlePayment } from '../src/platform/billing/admin.ts';
import {
  autoRenewalOf,
  endAutoRenewalNow,
  forgetProviderHookSecrets,
  listDecisionDue,
  NOT_YET_WINDOW_MS,
  OnlinePaymentRefused,
  onlinePaymentKinds,
  paymentLinksOf,
  providerSettings,
  requestPaymentLink,
  setBusinessProvider,
  setProviderEnabled,
  startAutoRenewal,
  stopAutoRenewal,
  storeProviderKeys,
} from '../src/platform/billing/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1712' };
const RZP_HOOK = 'razorpayhooksigningsecret';
const STRIPE_HOOK = 'whsec_stripehooksigningsecret';
const RZP_KEY_SECRET = 'razorpaykeysecretvalue';

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let root: Awaited<ReturnType<TestDb['raw']>>;
const clock = new TestClock('2026-12-26T09:00:00Z');
const registry = buildRuntime(clock).registry;
const mail = new OutboxMailer();
const secrets = new InMemorySecretStore();

// ---- the providers, mocked -------------------------------------------------------------------------------------------
interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
const calls: Call[] = [];
let seq = 0;
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
  const body = typeof init?.body === 'string' ? init.body : '';
  calls.push({ method, url, headers, body });
  const n = ++seq;
  const p = new URL(url).pathname;
  if (url.startsWith('https://api.razorpay.com/')) {
    if (method === 'GET' && p === '/v1/payment_links') return json({ count: 0, payment_links: [] });
    if (method === 'POST' && p === '/v1/payment_links')
      return json({ id: `plink_rzp${n}`, short_url: `https://rzp.io/i/link${n}`, status: 'created' });
    if (method === 'POST' && p === '/v1/plans') return json({ id: `plan_rzp${n}` });
    if (method === 'POST' && p === '/v1/subscriptions')
      return json({ id: `sub_rzp${n}`, short_url: `https://rzp.io/i/sub${n}`, status: 'created' });
    if (method === 'POST' && /^\/v1\/subscriptions\/\w+\/cancel$/.test(p))
      return json({ status: 'cancelled' });
  }
  if (url.startsWith('https://api.stripe.com/')) {
    if (method === 'POST' && p === '/v1/prices') return json({ id: `price_st${n}`, object: 'price' });
    if (method === 'POST' && p === '/v1/payment_links')
      return json({
        id: `plink_st${n}`,
        object: 'payment_link',
        url: `https://buy.stripe.com/test_link${n}`,
      });
    if (method === 'DELETE' && /^\/v1\/subscriptions\/\w+$/.test(p)) return json({ status: 'canceled' });
    if (method === 'POST' && /^\/v1\/payment_links\/\w+$/.test(p)) return json({ active: false });
  }
  return json({ error: { code: 'not_mocked' } }, 400);
};

// ---- signed callbacks ------------------------------------------------------------------------------------------------
const hmacHex = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('hex');
const nowSeconds = () => Math.floor(clock.now().getTime() / 1000);

async function razorpayHook(
  body: unknown,
  opts: { eventId: string; secret?: string; signature?: string | null; rawOverride?: string },
): Promise<number> {
  const raw = JSON.stringify(body);
  const sig = opts.signature === undefined ? hmacHex(opts.secret ?? RZP_HOOK, raw) : opts.signature;
  const res = await fetch(`${api.base}/ops-hooks/razorpay`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-event-id': opts.eventId,
      ...(sig === null ? {} : { 'x-razorpay-signature': sig }),
    },
    body: opts.rawOverride ?? raw,
  });
  await res.arrayBuffer();
  return res.status;
}

async function stripeHook(body: unknown, opts: { t?: number; secret?: string } = {}): Promise<number> {
  const raw = JSON.stringify(body);
  const ts = opts.t ?? nowSeconds();
  const res = await fetch(`${api.base}/ops-hooks/stripe`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'stripe-signature': `t=${ts},v1=${hmacHex(opts.secret ?? STRIPE_HOOK, `${ts}.${raw}`)}`,
    },
    body: raw,
  });
  await res.arrayBuffer();
  return res.status;
}

const rzpLinkPaid = (
  linkId: string,
  paymentId: string,
  amount: number,
  notes: Record<string, string> = {},
) => ({
  entity: 'event',
  event: 'payment_link.paid',
  contains: ['payment_link', 'order', 'payment'],
  payload: {
    payment_link: { entity: { id: linkId, amount, currency: 'INR', status: 'paid', notes } },
    payment: { entity: { id: paymentId, amount, currency: 'INR', status: 'captured', notes } },
  },
  created_at: nowSeconds(),
});
const rzpSubscription = (event: string, subId: string, payment?: { id: string; amount: number }) => ({
  entity: 'event',
  event,
  payload: {
    subscription: { entity: { id: subId, status: 'active' } },
    ...(payment ? { payment: { entity: { id: payment.id, amount: payment.amount, currency: 'INR' } } } : {}),
  },
  created_at: nowSeconds(),
});
const stripeEvent = (
  id: string,
  type: string,
  object: Record<string, unknown>,
  extra: { livemode?: boolean; created?: number | null } = {},
) => ({
  id,
  object: 'event',
  type,
  livemode: extra.livemode ?? false,
  ...(extra.created === null ? {} : { created: extra.created ?? nowSeconds() }),
  data: { object },
});
const stripeInvoice = (subId: string, invoiceId: string, amount: number, hint?: string) => ({
  id: invoiceId,
  object: 'invoice',
  amount_paid: amount,
  currency: 'aed',
  parent: {
    type: 'subscription_details',
    subscription_details: { subscription: subId, metadata: hint ? { crm_subscription: hint } : {} },
  },
});

// ---- the world ---------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, { pool, workerId: `pay-${pool}`, concurrency: 4 }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

let worldSeq = 0;
interface World {
  tenant: Tenant;
  admin: string;
  bystander: string;
}
async function world(country: 'IN' | 'AE'): Promise<World> {
  const n = ++worldSeq;
  const tenant = await makeTenant(t.db, `Payments ${country} ${n} Business`, country);
  const make = async (who: string, perms: string[]) => {
    const email = `pay-${who}-${n}@example.invalid`;
    const m = await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email });
    await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  };
  return {
    tenant,
    admin: await make('admin', ['billing.view']),
    bystander: await make('other', ['locations.view']),
  };
}

const unpaidBundle = async (w: World, currency: string, amountMinor: number, startsOn = '2026-12-01') => {
  const r = await recordBundle(t.db, {
    tenantId: w.tenant.tenantId,
    termMonths: 3,
    startsOn,
    amountMinor,
    currency,
    paid: false,
    actor: OPS,
    confirm: true,
    clock,
  });
  return r.bundleId as string;
};
const paymentsOf = async (bundleId: string) =>
  (
    await root.query(`select recorded_by from platform.tenant_bundle_payment where bundle_id = $1`, [
      bundleId,
    ])
  ).rows as { recorded_by: string }[];
const eventsNamed = async (provider: string, eventId: string) =>
  (
    await root.query(
      `select business_id, outcome from platform.payment_provider_event where provider = $1 and event_id = $2`,
      [provider, eventId],
    )
  ).rows as { business_id: string | null; outcome: string | null }[];
const bundlesOf = async (tenantId: string) =>
  (
    await root.query(
      `select b.id, b.starts_on::text, b.ends_on::text, b.payment_state, b.recorded_by, i.number::text as invoice,
              i.amount_minor::text as amount
         from platform.tenant_bundle b left join platform.tenant_invoice i on i.bundle_id = b.id
        where b.tenant_id = $1 order by b.recorded_at`,
      [tenantId],
    )
  ).rows as {
    id: string;
    starts_on: string;
    ends_on: string;
    recorded_by: string;
    invoice: string;
    amount: string;
  }[];
const stateOf = async (tenantId: string) =>
  (
    (await root.query(`select state from platform.tenant where id = $1`, [tenantId])).rows[0] as {
      state: string;
    }
  ).state;
const refusal = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};
const openLink = async (w: World, bundleId: string) => {
  const r = await requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId });
  await drain();
  const link = (await paymentLinksOf(t.db, w.tenant.tenantId)).find((l) => l.id === r.linkId);
  const providerLinkId = (
    (await root.query(`select provider_link_id from platform.payment_link where id = $1`, [r.linkId]))
      .rows[0] as {
      provider_link_id: string;
    }
  ).provider_link_id;
  return { linkId: r.linkId, providerLinkId, link };
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  root = await t.raw('postgres');
  for (const kind of onlinePaymentKinds({
    db: t.db,
    clock,
    registry: () => registry,
    secrets,
    fetch: fakeFetch,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
  }))
    registry.register(kind);
  api = await startApi(t.db, clock, {
    registry,
    permissions: platformPermissions(),
    paymentHooks: { secrets },
  });
  forgetProviderHookSecrets();
  await storeProviderKeys(t.db, secrets, clock, {
    provider: 'razorpay',
    mode: 'test',
    apiKeys: { keyId: 'rzp_test_abcdefgh', keySecret: RZP_KEY_SECRET },
    hookSecret: RZP_HOOK,
    production: false,
  });
  await storeProviderKeys(t.db, secrets, clock, {
    provider: 'stripe',
    mode: 'test',
    apiKeys: { secretKey: 'sk_test_abcdefg' },
    hookSecret: STRIPE_HOOK,
    production: false,
  });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('M17-12: providers off by default; manual billing unaffected', () => {
  it('with the provider off no link can be made and nothing calls it; the manual adapter still records the payment', async () => {
    const w = await world('IN');
    const bundleId = await unpaidBundle(w, 'INR', 50_000);
    const before = calls.length;
    // a new provider row starts OFF even with its keys stored
    expect((await providerSettings(t.db)).map((s) => [s.provider, s.enabled, s.keysEntered])).toEqual([
      ['razorpay', false, true],
      ['stripe', false, true],
    ]);
    expect(
      await refusal(() =>
        requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId }),
      ),
    ).toBe('provider_off');
    expect(
      await refusal(() =>
        startAutoRenewal(t.db, registry, clock, {
          tenantId: w.tenant.tenantId,
          termMonths: 3,
          amountMinor: 50_000,
          currency: 'INR',
        }),
      ),
    ).toBe('provider_off');
    await drain();
    expect(calls.length).toBe(before);
    expect(await paymentLinksOf(t.db, w.tenant.tenantId)).toEqual([]);
    // manual billing works as before
    expect(
      (
        await recordBundlePayment(t.db, {
          tenantId: w.tenant.tenantId,
          bundleId,
          actor: OPS,
          confirm: true,
          clock,
        })
      ).applied,
    ).toBe(true);
    expect(await paymentsOf(bundleId)).toEqual([{ recorded_by: 'ops.handle' }]);
  });

  it('a provider cannot be switched on without both keys stored; the settings never carry a key', async () => {
    expect(
      await refusal(() =>
        setProviderEnabled(t.db, new InMemorySecretStore(), clock, {
          provider: 'stripe',
          enabled: true,
          production: false,
        }),
      ),
    ).toBe('keys_missing');
    expect(
      (
        await setProviderEnabled(t.db, secrets, clock, {
          provider: 'razorpay',
          enabled: true,
          production: false,
        })
      ).changed,
    ).toBe(true);
    expect(
      (
        await setProviderEnabled(t.db, secrets, clock, {
          provider: 'stripe',
          enabled: true,
          production: false,
        })
      ).changed,
    ).toBe(true);
    const text = JSON.stringify(await providerSettings(t.db));
    const rows = JSON.stringify((await root.query(`select * from platform.payment_provider_setting`)).rows);
    for (const secret of [RZP_HOOK, STRIPE_HOOK, RZP_KEY_SECRET, 'sk_test_abcdefg']) {
      expect(text).not.toContain(secret);
      expect(rows).not.toContain(secret);
    }
    expect(text).not.toContain('sec_');
  });
});

describe('M17-12: Razorpay payment link, signed callback, recorded once', () => {
  let w: World;
  let bundleId: string;
  let providerLinkId: string;

  it('a link for a due bundle is made at the provider from the work queue with our row id as its reference', async () => {
    w = await world('IN');
    bundleId = await unpaidBundle(w, 'INR', 50_000);
    const before = calls.length;
    const opened = await openLink(w, bundleId);
    providerLinkId = opened.providerLinkId;
    expect(opened.link).toMatchObject({
      provider: 'razorpay',
      state: 'open',
      amountMinor: 50_000,
      currency: 'INR',
    });
    expect(opened.link?.url).toMatch(/^https:\/\/rzp\.io\//);
    const made = calls.slice(before).find((c) => c.method === 'POST' && c.url.endsWith('/v1/payment_links'));
    expect(JSON.parse(made?.body ?? '{}')).toMatchObject({
      amount: 50_000,
      currency: 'INR',
      reference_id: opened.linkId,
    });
    expect(made?.headers.authorization).toBe(
      `Basic ${Buffer.from(`rzp_test_abcdefgh:${RZP_KEY_SECRET}`).toString('base64')}`,
    );
    // one link at a time per bundle
    expect(
      await refusal(() =>
        requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId }),
      ),
    ).toBe('link_open');
  });

  it('a forged callback records nothing: wrong secret, no signature, or a body changed after signing', async () => {
    const body = rzpLinkPaid(providerLinkId, 'payForged', 50_000);
    expect(await razorpayHook(body, { eventId: 'evtForgedA', secret: 'notthesecretatall' })).toBe(401);
    expect(await razorpayHook(body, { eventId: 'evtForgedB', signature: null })).toBe(401);
    const signedOther = hmacHex(RZP_HOOK, JSON.stringify(rzpLinkPaid(providerLinkId, 'payForged', 1)));
    expect(await razorpayHook(body, { eventId: 'evtForgedC', signature: signedOther })).toBe(401);
    await drain();
    for (const id of ['evtForgedA', 'evtForgedB', 'evtForgedC'])
      expect(await eventsNamed('razorpay', id)).toEqual([]);
    expect(await paymentsOf(bundleId)).toEqual([]);
  });

  it('the paid callback records the payment once through the manual path; the invoice is not issued again', async () => {
    const invoicesBefore = (await bundlesOf(w.tenant.tenantId)).length;
    expect(
      await razorpayHook(rzpLinkPaid(providerLinkId, 'payRzpOne', 50_000), { eventId: 'evtRzpOne' }),
    ).toBe(200);
    await drain();
    expect(await paymentsOf(bundleId)).toEqual([{ recorded_by: 'razorpay:payRzpOne' }]);
    expect(await eventsNamed('razorpay', 'evtRzpOne')).toEqual([
      { business_id: w.tenant.tenantId, outcome: 'recorded' },
    ]);
    expect((await paymentLinksOf(t.db, w.tenant.tenantId))[0]?.state).toBe('paid');
    expect((await bundlesOf(w.tenant.tenantId)).length).toBe(invoicesBefore);
  });

  it('a replayed callback (same event id) and the same payment under a new event id still record one payment', async () => {
    expect(
      await razorpayHook(rzpLinkPaid(providerLinkId, 'payRzpOne', 50_000), { eventId: 'evtRzpOne' }),
    ).toBe(200);
    expect(
      await razorpayHook(rzpLinkPaid(providerLinkId, 'payRzpOne', 50_000), { eventId: 'evtRzpOneAgain' }),
    ).toBe(200);
    await drain();
    expect((await eventsNamed('razorpay', 'evtRzpOne')).length).toBe(1);
    // the same payment under another event id (Razorpay's event id header is not signed) is not even stored
    expect(await eventsNamed('razorpay', 'evtRzpOneAgain')).toEqual([]);
    expect(await paymentsOf(bundleId)).toEqual([{ recorded_by: 'razorpay:payRzpOne' }]);
    expect(
      (await listDecisionDue(t.db, clock)).find((d) => d.tenantId === w.tenant.tenantId),
    ).toBeUndefined();
  });
});

describe('M17-12: the business comes from our row, never from the payload', () => {
  it('a payload naming another business through its notes, with a link id we never made, records nothing', async () => {
    const a = await world('IN');
    const b = await world('IN');
    const bundleB = await unpaidBundle(b, 'INR', 70_000);
    const linkB = await openLink(b, bundleB);
    const body = rzpLinkPaid('plink_notours', 'payStranger', 70_000, {
      crm_link: linkB.linkId,
      business_id: b.tenant.tenantId,
      bundle_id: bundleB,
    });
    expect(await razorpayHook(body, { eventId: 'evtStranger' })).toBe(200);
    await drain();
    expect(await eventsNamed('razorpay', 'evtStranger')).toEqual([
      { business_id: null, outcome: 'unmatched' },
    ]);
    expect(await paymentsOf(bundleB)).toEqual([]);
    // money whose notes name a row of ours is never recorded, but its business goes to a person (decision-due)
    expect(
      (await listDecisionDue(t.db, clock)).find((d) => d.tenantId === b.tenant.tenantId)?.paymentIssue,
    ).toBe('unmatched_payment');
    // A's link with B named in the payload: recorded for A only, B untouched
    const bundleA = await unpaidBundle(a, 'INR', 70_000);
    const linkA = await openLink(a, bundleA);
    const crossed = rzpLinkPaid(linkA.providerLinkId, 'payCrossed', 70_000, {
      crm_link: linkB.linkId,
      business_id: b.tenant.tenantId,
    });
    expect(await razorpayHook(crossed, { eventId: 'evtCrossed' })).toBe(200);
    await drain();
    expect(await paymentsOf(bundleA)).toEqual([{ recorded_by: 'razorpay:payCrossed' }]);
    expect(await paymentsOf(bundleB)).toEqual([]);
    expect((await eventsNamed('razorpay', 'evtCrossed'))[0]?.business_id).toBe(a.tenant.tenantId);
  });

  it('another business bundle answers unknown_bundle when a link is asked for it', async () => {
    const a = await world('IN');
    const b = await world('IN');
    const bundleB = await unpaidBundle(b, 'INR', 10_000);
    expect(
      await refusal(() =>
        requestPaymentLink(t.db, registry, clock, { tenantId: a.tenant.tenantId, bundleId: bundleB }),
      ),
    ).toBe('unknown_bundle');
  });

  it('an amount that does not match our row is not recorded: the business goes on the decision-due list, its state unchanged', async () => {
    const w = await world('IN');
    const bundleId = await unpaidBundle(w, 'INR', 90_000);
    const { providerLinkId } = await openLink(w, bundleId);
    expect(await razorpayHook(rzpLinkPaid(providerLinkId, 'payShort', 100), { eventId: 'evtShort' })).toBe(
      200,
    );
    await drain();
    expect(await paymentsOf(bundleId)).toEqual([]);
    expect((await eventsNamed('razorpay', 'evtShort'))[0]?.outcome).toBe('amount_mismatch');
    const due = (await listDecisionDue(t.db, clock)).find((d) => d.tenantId === w.tenant.tenantId);
    expect(due?.paymentIssue).toBe('amount_mismatch');
    expect(await stateOf(w.tenant.tenantId)).toBe('active');
  });
});

describe('M17-12: Stripe signature and timestamp', () => {
  let w: World;
  let bundleId: string;
  let providerLinkId: string;
  const paidSession = (eventId: string, pi: string) =>
    stripeEvent(eventId, 'checkout.session.completed', {
      id: `cs_test_${pi}`,
      object: 'checkout.session',
      mode: 'payment',
      payment_status: 'paid',
      payment_link: providerLinkId,
      payment_intent: pi,
      amount_total: 120_000,
      currency: 'aed',
    });

  it('a link for an AED bundle goes to Stripe (price, then payment link, with idempotency keys)', async () => {
    w = await world('AE');
    bundleId = await unpaidBundle(w, 'AED', 120_000);
    const before = calls.length;
    const opened = await openLink(w, bundleId);
    providerLinkId = opened.providerLinkId;
    expect(opened.link).toMatchObject({ provider: 'stripe', state: 'open' });
    const mine = calls.slice(before).filter((c) => c.url.startsWith('https://api.stripe.com/'));
    expect(mine.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /v1/prices',
      'POST /v1/payment_links',
    ]);
    expect(mine.every((c) => c.headers['idempotency-key']?.includes(opened.linkId))).toBe(true);
    expect(mine[0]?.body).toContain('unit_amount=120000');
    expect(mine[1]?.body).toContain(`metadata%5Bcrm_link%5D=${opened.linkId}`);
  });

  it('a stale or future timestamp outside 5 minutes is refused and stores nothing; inside it is recorded once', async () => {
    expect(await stripeHook(paidSession('evt_stale', 'pi_stale'), { t: nowSeconds() - 301 })).toBe(401);
    expect(await stripeHook(paidSession('evt_future', 'pi_future'), { t: nowSeconds() + 301 })).toBe(401);
    expect(await stripeHook(paidSession('evt_wrongkey', 'pi_wrong'), { secret: 'whsec_somebodyelse' })).toBe(
      401,
    );
    await drain();
    for (const id of ['evt_stale', 'evt_future', 'evt_wrongkey'])
      expect(await eventsNamed('stripe', id)).toEqual([]);
    expect(await paymentsOf(bundleId)).toEqual([]);
    expect(await stripeHook(paidSession('evt_fresh', 'pi_fresh'), { t: nowSeconds() - 200 })).toBe(200);
    expect(await stripeHook(paidSession('evt_fresh', 'pi_fresh'))).toBe(200); // a replay
    await drain();
    expect(await paymentsOf(bundleId)).toEqual([{ recorded_by: 'stripe:pi_fresh' }]);
    expect((await eventsNamed('stripe', 'evt_fresh')).length).toBe(1);
  });

  it('the owner can move one business to the other provider', async () => {
    const x = await world('AE');
    await setBusinessProvider(t.db, clock, { tenantId: x.tenant.tenantId, provider: 'razorpay' });
    const b = await unpaidBundle(x, 'AED', 5_000);
    const r = await requestPaymentLink(t.db, registry, clock, { tenantId: x.tenant.tenantId, bundleId: b });
    expect(r.provider).toBe('razorpay');
    await drain();
  });
});

describe('M17-13: Stripe automatic renewal', () => {
  let w: World;
  let ourId: string;
  let providerLinkId: string;

  it('switching renewal on makes a recurring price and a payment link; one renewal per business', async () => {
    w = await world('AE');
    const before = calls.length;
    const r = await startAutoRenewal(t.db, registry, clock, {
      tenantId: w.tenant.tenantId,
      termMonths: 12,
      amountMinor: 120_000,
      currency: 'AED',
    });
    ourId = r.subscriptionId;
    await drain();
    const view = await autoRenewalOf(t.db, w.tenant.tenantId);
    expect(view).toMatchObject({ provider: 'stripe', state: 'awaiting_customer', termMonths: 12 });
    const price = calls.slice(before).find((c) => c.url.endsWith('/v1/prices'));
    expect(price?.body).toContain('recurring%5Binterval_count%5D=12');
    providerLinkId = (
      (await root.query(`select provider_link_id from platform.payment_subscription where id = $1`, [ourId]))
        .rows[0] as { provider_link_id: string }
    ).provider_link_id;
    expect(
      await refusal(() =>
        startAutoRenewal(t.db, registry, clock, {
          tenantId: w.tenant.tenantId,
          termMonths: 12,
          amountMinor: 120_000,
          currency: 'AED',
        }),
      ),
    ).toBe('renewal_on');
  });

  it('a charge that arrives before the checkout event is answered 503 and stored nowhere', async () => {
    expect(
      await stripeHook(
        stripeEvent('evt_early', 'invoice.paid', stripeInvoice('sub_stOne', 'in_early', 120_000, ourId)),
      ),
    ).toBe(503);
    expect(await eventsNamed('stripe', 'evt_early')).toEqual([]);
  });

  it('each successful charge records the next bundle and its invoice, once', async () => {
    expect(
      await stripeHook(
        stripeEvent('evt_bound', 'checkout.session.completed', {
          id: 'cs_test_bound',
          mode: 'subscription',
          payment_link: providerLinkId,
          subscription: 'sub_stOne',
          payment_status: 'paid',
        }),
      ),
    ).toBe(200);
    expect(
      await stripeHook(
        stripeEvent('evt_paid1', 'invoice.paid', stripeInvoice('sub_stOne', 'in_one', 120_000, ourId)),
      ),
    ).toBe(200);
    expect(
      await stripeHook(
        stripeEvent('evt_paid1', 'invoice.paid', stripeInvoice('sub_stOne', 'in_one', 120_000, ourId)),
      ),
    ).toBe(200);
    await drain();
    let bundles = await bundlesOf(w.tenant.tenantId);
    expect(bundles.map((b) => [b.starts_on, b.ends_on, b.recorded_by, b.amount])).toEqual([
      ['2026-12-26', '2027-12-26', 'stripe:in_one', '120000'],
    ]);
    expect(bundles[0]?.invoice).toMatch(/^\d+$/);
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('active');
    // the next term's charge: the next bundle starts when this one ends, with a new invoice number
    clock.advance(365 * 86_400_000);
    expect(
      await stripeHook(
        stripeEvent('evt_paid2', 'invoice.paid', stripeInvoice('sub_stOne', 'in_two', 120_000)),
      ),
    ).toBe(200);
    await drain();
    bundles = await bundlesOf(w.tenant.tenantId);
    expect(bundles.map((b) => [b.starts_on, b.recorded_by])).toEqual([
      ['2026-12-26', 'stripe:in_one'],
      ['2027-12-26', 'stripe:in_two'],
    ]);
    expect(Number(bundles[1]?.invoice)).toBeGreaterThan(Number(bundles[0]?.invoice));
  });

  it('a failed charge never changes the business state: decision-due and an e-mail to its billing administrators', async () => {
    const before = mail.adminNotices.length;
    const bundlesBefore = (await bundlesOf(w.tenant.tenantId)).length;
    expect(
      await stripeHook(
        stripeEvent('evt_fail1', 'invoice.payment_failed', stripeInvoice('sub_stOne', 'in_f', 0)),
      ),
    ).toBe(200);
    // a second failure: still one entry and one e-mail
    expect(
      await stripeHook(
        stripeEvent('evt_fail2', 'invoice.payment_failed', stripeInvoice('sub_stOne', 'in_g', 0)),
      ),
    ).toBe(200);
    await drain();
    expect(await stateOf(w.tenant.tenantId)).toBe('active');
    expect((await bundlesOf(w.tenant.tenantId)).length).toBe(bundlesBefore);
    const due = (await listDecisionDue(t.db, clock)).find((d) => d.tenantId === w.tenant.tenantId);
    expect(due?.paymentIssue).toBe('charge_failed');
    const sent = mail.adminNotices.slice(before);
    expect(sent.map((m) => [m.to, m.kind])).toEqual([[w.admin, 'payment_failed']]);
    expect(JSON.stringify(sent)).not.toMatch(/120000|Payments AE/);
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('past_due');
  });

  it('cancelling stops the next charge: the subscription is cancelled at Stripe and a later charge is never a renewal', async () => {
    const before = calls.length;
    expect((await stopAutoRenewal(t.db, registry, clock, { tenantId: w.tenant.tenantId })).state).toBe(
      'cancel_requested',
    );
    await drain();
    expect(calls.slice(before).map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'DELETE /v1/subscriptions/sub_stOne',
    ]);
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('cancelled');
    const bundlesBefore = (await bundlesOf(w.tenant.tenantId)).length;
    expect(
      await stripeHook(
        stripeEvent('evt_late', 'invoice.paid', stripeInvoice('sub_stOne', 'in_late', 120_000)),
      ),
    ).toBe(200);
    await drain();
    expect((await bundlesOf(w.tenant.tenantId)).length).toBe(bundlesBefore);
    expect((await eventsNamed('stripe', 'evt_late'))[0]?.outcome).toBe('charge_after_cancel');
    expect(await stateOf(w.tenant.tenantId)).toBe('active');
    expect(await refusal(() => stopAutoRenewal(t.db, registry, clock, { tenantId: w.tenant.tenantId }))).toBe(
      'renewal_off',
    );
  });
});

describe('M17-13: Razorpay automatic renewal (card or UPI AutoPay on Razorpay page)', () => {
  it('a plan and a subscription are made; a charge records one bundle; a failure never changes the state; cancel stops it', async () => {
    const w = await world('IN');
    const before = calls.length;
    await startAutoRenewal(t.db, registry, clock, {
      tenantId: w.tenant.tenantId,
      termMonths: 6,
      amountMinor: 60_000,
      currency: 'INR',
    });
    await drain();
    const made = calls.slice(before);
    expect(made.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /v1/plans',
      'POST /v1/subscriptions',
    ]);
    expect(JSON.parse(made[0]?.body ?? '{}')).toMatchObject({ period: 'monthly', interval: 6 });
    const view = await autoRenewalOf(t.db, w.tenant.tenantId);
    expect(view?.state).toBe('awaiting_customer');
    const subId = (
      (
        await root.query(`select provider_subscription_id from platform.payment_subscription where id = $1`, [
          view?.id,
        ])
      ).rows[0] as { provider_subscription_id: string }
    ).provider_subscription_id;
    const charged = rzpSubscription('subscription.charged', subId, { id: 'payRenewOne', amount: 60_000 });
    expect(await razorpayHook(charged, { eventId: 'evtRenewOne' })).toBe(200);
    expect(await razorpayHook(charged, { eventId: 'evtRenewOne' })).toBe(200);
    await drain();
    expect((await bundlesOf(w.tenant.tenantId)).map((b) => b.recorded_by)).toEqual(['razorpay:payRenewOne']);
    expect(await razorpayHook(rzpSubscription('subscription.halted', subId), { eventId: 'evtHalted' })).toBe(
      200,
    );
    await drain();
    expect(await stateOf(w.tenant.tenantId)).toBe('active');
    expect(
      (await listDecisionDue(t.db, clock)).find((d) => d.tenantId === w.tenant.tenantId)?.paymentIssue,
    ).toBe('charge_failed');
    const c = calls.length;
    await stopAutoRenewal(t.db, registry, clock, { tenantId: w.tenant.tenantId });
    await drain();
    const cancel = calls.slice(c);
    expect(cancel.map((x) => `${x.method} ${new URL(x.url).pathname}`)).toEqual([
      `POST /v1/subscriptions/${subId}/cancel`,
    ]);
    expect(JSON.parse(cancel[0]?.body ?? '{}')).toEqual({ cancel_at_cycle_end: 0 });
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('cancelled');
  });
});

// ---- review fixes (isolation and money audit, migration review) ---------------------------------------------------------
const providerCalls = (from: number) =>
  calls.slice(from).map((c) => `${c.method} ${new URL(c.url).pathname}`);
const openAttentions = async (tenantId: string) =>
  (
    await root.query(
      `select reason from platform.payment_attention where business_id = $1 and cleared_at is null order by created_at, id`,
      [tenantId],
    )
  ).rows.map((r: { reason: string }) => r.reason);
const subRow = async (id: string) =>
  (
    await root.query(
      `select state, provider_subscription_id, provider_link_id from platform.payment_subscription where id = $1`,
      [id],
    )
  ).rows[0] as { state: string; provider_subscription_id: string | null; provider_link_id: string | null };
const renewal = async (w: World, currency: string, amountMinor: number) => {
  const r = await startAutoRenewal(t.db, registry, clock, {
    tenantId: w.tenant.tenantId,
    termMonths: 3,
    amountMinor,
    currency,
  });
  await drain();
  return r.subscriptionId;
};

describe('review HIGH 1: renewal switched off before Stripe tells us the subscription', () => {
  it('the late checkout still binds the id, cancels the subscription at Stripe and goes to decision-due', async () => {
    const w = await world('AE');
    const ourId = await renewal(w, 'AED', 30_000);
    const { provider_link_id: linkId } = await subRow(ourId);
    await stopAutoRenewal(t.db, registry, clock, { tenantId: w.tenant.tenantId });
    await drain();
    expect((await subRow(ourId)).state).toBe('cancelled');
    const before = calls.length;
    expect(
      await stripeHook(
        stripeEvent('evt_late_bind', 'checkout.session.completed', {
          id: 'cs_test_latebind',
          mode: 'subscription',
          payment_link: linkId,
          subscription: 'sub_stLate',
          payment_status: 'paid',
        }),
      ),
    ).toBe(200);
    await drain();
    expect(await subRow(ourId)).toMatchObject({ state: 'cancelled', provider_subscription_id: 'sub_stLate' });
    expect(providerCalls(before)).toEqual(['DELETE /v1/subscriptions/sub_stLate']);
    expect(await openAttentions(w.tenant.tenantId)).toEqual(['charge_after_cancel']);
    // its first invoice is never a renewal
    expect(
      await stripeHook(
        stripeEvent('evt_late_inv', 'invoice.paid', stripeInvoice('sub_stLate', 'in_late_bind', 30_000)),
      ),
    ).toBe(200);
    await drain();
    expect(await bundlesOf(w.tenant.tenantId)).toEqual([]);
    expect(await stateOf(w.tenant.tenantId)).toBe('active');
  });
});

describe('review MEDIUM 2: one payment recorded once, also under two event ids at the same moment', () => {
  it('two concurrent callbacks for one Razorpay payment with different event ids: one stored, one payment', async () => {
    const w = await world('IN');
    const bundleId = await unpaidBundle(w, 'INR', 40_000);
    const { providerLinkId } = await openLink(w, bundleId);
    const body = rzpLinkPaid(providerLinkId, 'payTwinOne', 40_000);
    const answers = await Promise.all([
      razorpayHook(body, { eventId: 'evtTwinA' }),
      razorpayHook(body, { eventId: 'evtTwinB' }),
    ]);
    expect(answers).toEqual([200, 200]);
    await drain();
    const stored = [
      ...(await eventsNamed('razorpay', 'evtTwinA')),
      ...(await eventsNamed('razorpay', 'evtTwinB')),
    ];
    expect(stored).toEqual([{ business_id: w.tenant.tenantId, outcome: 'recorded' }]);
    expect(await paymentsOf(bundleId)).toEqual([{ recorded_by: 'razorpay:payTwinOne' }]);
  });

  it('the database refuses a second renewal bundle for the same online payment (23505); manual recorders are free', async () => {
    const w = await world('AE');
    const insert = (startsOn: string, by: string) =>
      root.query(
        `insert into platform.tenant_bundle (tenant_id, term_months, starts_on, ends_on, payment_state, recorded_at, recorded_by)
         values ($1, 3, $2::date, ($2::date + interval '3 months')::date, 'recorded_paid', now(), $3)`,
        [w.tenant.tenantId, startsOn, by],
      );
    await insert('2030-01-01', 'stripe:in_twin');
    expect(await refusal(() => insert('2031-01-01', 'stripe:in_twin'))).toBe('23505');
    await insert('2032-01-01', 'ops.handle');
    await insert('2033-01-01', 'ops.handle');
  });
});

describe('review MEDIUM 3: a late charge never clears a newer failure or re-activates the renewal', () => {
  it('a charge received before a failure but processed after it: the bundle is recorded, the failure stays open', async () => {
    const w = await world('IN');
    const ourId = await renewal(w, 'INR', 60_000);
    const { provider_subscription_id: subId } = await subRow(ourId);
    expect(
      await razorpayHook(
        rzpSubscription('subscription.charged', subId as string, { id: 'payLateOne', amount: 60_000 }),
        {
          eventId: 'evtLateCharge',
        },
      ),
    ).toBe(200);
    // hold the charge's work item back, so the newer failure is processed first
    const far = new Date(clock.now().getTime() + 10 * 365 * 86_400_000);
    await root.query(
      `update platform.work_item set not_before = $1
        where ref_id = (select id from platform.payment_provider_event where event_id = 'evtLateCharge')`,
      [far],
    );
    clock.advance(60_000);
    expect(
      await razorpayHook(rzpSubscription('subscription.halted', subId as string), { eventId: 'evtLateFail' }),
    ).toBe(200);
    await drain();
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('past_due');
    await root.query(
      `update platform.work_item set not_before = $1
        where ref_id = (select id from platform.payment_provider_event where event_id = 'evtLateCharge')`,
      [clock.now()],
    );
    await drain();
    expect((await bundlesOf(w.tenant.tenantId)).map((b) => b.recorded_by)).toEqual(['razorpay:payLateOne']);
    expect((await autoRenewalOf(t.db, w.tenant.tenantId))?.state).toBe('past_due');
    expect(await openAttentions(w.tenant.tenantId)).toEqual(['charge_failed']);
  });
});

describe('review MEDIUM 4: test keys never take money in production; the event mode must match the keys', () => {
  it('production refuses test-mode keys and switching a test-mode provider on', async () => {
    expect(
      await refusal(() =>
        storeProviderKeys(t.db, new InMemorySecretStore(), clock, {
          provider: 'stripe',
          mode: 'test',
          apiKeys: { secretKey: 'sk_test_abcdefg' },
          hookSecret: STRIPE_HOOK,
          production: true,
        }),
      ),
    ).toBe('test_keys_in_production');
    expect(
      await refusal(() =>
        setProviderEnabled(t.db, secrets, clock, { provider: 'stripe', enabled: true, production: true }),
      ),
    ).toBe('test_mode_in_production');
  });

  it('a live event for test keys is stored, never recorded, and goes to decision-due', async () => {
    const w = await world('AE');
    const bundleId = await unpaidBundle(w, 'AED', 25_000);
    const { providerLinkId } = await openLink(w, bundleId);
    const session = {
      id: 'cs_live_one',
      mode: 'payment',
      payment_status: 'paid',
      payment_link: providerLinkId,
      payment_intent: 'pi_liveone',
      amount_total: 25_000,
      currency: 'aed',
    };
    expect(
      await stripeHook(
        stripeEvent('evt_live_one', 'checkout.session.completed', session, { livemode: true }),
      ),
    ).toBe(200);
    await drain();
    expect(await eventsNamed('stripe', 'evt_live_one')).toEqual([
      { business_id: w.tenant.tenantId, outcome: 'mode_mismatch' },
    ]);
    expect(await paymentsOf(bundleId)).toEqual([]);
    expect(await openAttentions(w.tenant.tenantId)).toEqual(['mode_mismatch']);
  });
});

describe('review MEDIUM 5: a link request that never got its link does not block the next one', () => {
  it('a request whose work item expired gives way to a new one; the expired item calls nobody', async () => {
    const w = await world('IN');
    const bundleId = await unpaidBundle(w, 'INR', 15_000);
    const first = await requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId });
    expect(
      await refusal(() =>
        requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId }),
      ),
    ).toBe('link_open');
    clock.advance(86_400_000 + 60_000);
    const second = await requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId });
    await drain();
    const links = await paymentLinksOf(t.db, w.tenant.tenantId);
    expect(links.find((l) => l.id === first.linkId)?.state).toBe('failed');
    expect(links.find((l) => l.id === second.linkId)?.state).toBe('open');
  });

  it('a provider call that ends dead leaves its link failed, not "being made" for ever', async () => {
    const w = await world('IN');
    const bundleId = await unpaidBundle(w, 'INR', 16_000);
    const r = await requestPaymentLink(t.db, registry, clock, { tenantId: w.tenant.tenantId, bundleId });
    const item = (
      await root.query(`select id, attempt from platform.work_item where ref_id = $1`, [r.linkId])
    ).rows[0] as { id: string; attempt: number };
    // the queue calls the kind's hook once the dead state is committed
    registry.get('billing.provider_call').onDeadLetter?.(
      {
        id: item.id,
        tenantId: w.tenant.tenantId,
        kind: 'billing.provider_call',
        attempt: 6,
        orderingKey: null,
        dropAfter: null,
        notBefore: clock.now(),
      },
      'unknown',
    );
    let state = 'requested';
    for (let i = 0; i < 50 && state === 'requested'; i++) {
      await new Promise((ok) => setTimeout(ok, 20));
      state = (await root.query(`select state from platform.payment_link where id = $1`, [r.linkId])).rows[0]
        .state;
    }
    expect(state).toBe('failed');
    await root.query(`update platform.work_item set state = 'dead', finished_at = now() where id = $1`, [
      item.id,
    ]);
  });
});

describe('review MEDIUM 6: offboarding cancels a live renewal at the provider', () => {
  it('the offboarding step cancels the subscription at Razorpay and ends our row; a second run finds nothing', async () => {
    const w = await world('IN');
    const ourId = await renewal(w, 'INR', 45_000);
    const { provider_subscription_id: subId } = await subRow(ourId);
    const step = offboardingOutsideSteps({
      db: t.db,
      clock,
      registry,
      secrets,
      paymentsFetch: fakeFetch,
    }).find((s) => s.system === 'payment_subscriptions');
    const before = calls.length;
    expect(await step?.run(w.tenant.tenantId)).toBe(1);
    expect(providerCalls(before)).toEqual([`POST /v1/subscriptions/${subId}/cancel`]);
    expect((await subRow(ourId)).state).toBe('cancelled');
    expect(await step?.run(w.tenant.tenantId)).toBe(0);
    expect(await endAutoRenewalNow({ db: t.db, clock, secrets, fetch: fakeFetch }, w.tenant.tenantId)).toBe(
      0,
    );
  });
});

describe('review LOWs', () => {
  it('a Stripe charge for a subscription never bound is "not yet" only for a while, then stored on decision-due', async () => {
    const w = await world('AE');
    const ourId = await renewal(w, 'AED', 20_000);
    const old = Math.floor((clock.now().getTime() - NOT_YET_WINDOW_MS - 60_000) / 1000);
    const inv = stripeInvoice('sub_stNeverBound', 'in_never', 20_000, ourId);
    expect(
      await stripeHook(stripeEvent('evt_never_new', 'invoice.paid', inv, { created: nowSeconds() })),
    ).toBe(503);
    expect(await stripeHook(stripeEvent('evt_never_old', 'invoice.paid', inv, { created: old }))).toBe(200);
    expect(await eventsNamed('stripe', 'evt_never_old')).toEqual([
      { business_id: null, outcome: 'unmatched' },
    ]);
    expect(await openAttentions(w.tenant.tenantId)).toEqual(['unmatched_payment']);
    expect(await bundlesOf(w.tenant.tenantId)).toEqual([]);
  });

  it('no failed-charge e-mail and no decision-due entry once renewal is switched off', async () => {
    const w = await world('IN');
    const ourId = await renewal(w, 'INR', 35_000);
    const { provider_subscription_id: subId } = await subRow(ourId);
    await stopAutoRenewal(t.db, registry, clock, { tenantId: w.tenant.tenantId });
    const mails = mail.adminNotices.length;
    expect(
      await razorpayHook(rzpSubscription('subscription.halted', subId as string), {
        eventId: 'evtHaltedOff',
      }),
    ).toBe(200);
    await drain();
    expect(mail.adminNotices.length).toBe(mails);
    expect(await openAttentions(w.tenant.tenantId)).toEqual([]);
  });
});

describe('re-audit fixes', () => {
  it('offboarding retries a cancel the provider never confirmed, and marks it done only when it went through', async () => {
    const w = await world('IN');
    const ourId = await renewal(w, 'INR', 47_000);
    const { provider_subscription_id: subId } = await subRow(ourId);
    // a cancel that the provider refused earlier: our row reads cancelled, the subscription may still charge
    await root.query(
      `update platform.payment_subscription set state = 'cancelled', cancelled_at = now(), failure_code = 'cancel_refused'
        where id = $1`,
      [ourId],
    );
    const down: typeof fetch = async () => new Response('{}', { status: 500 });
    expect(
      await refusal(() => endAutoRenewalNow({ db: t.db, clock, secrets, fetch: down }, w.tenant.tenantId)),
    ).not.toBe('ok');
    const failureOf = async () =>
      (await root.query(`select failure_code from platform.payment_subscription where id = $1`, [ourId]))
        .rows[0].failure_code;
    expect(await failureOf()).toBe('cancel_refused');
    const before = calls.length;
    expect(await endAutoRenewalNow({ db: t.db, clock, secrets, fetch: fakeFetch }, w.tenant.tenantId)).toBe(
      1,
    );
    expect(providerCalls(before)).toEqual([`POST /v1/subscriptions/${subId}/cancel`]);
    expect(await failureOf()).toBe('offboarding');
    expect(await endAutoRenewalNow({ db: t.db, clock, secrets, fetch: fakeFetch }, w.tenant.tenantId)).toBe(
      0,
    );
  });

  it('a manual operator handle cannot take a provider recorder name', async () => {
    const w = await world('AE');
    const err = await recordBundle(t.db, {
      tenantId: w.tenant.tenantId,
      termMonths: 3,
      startsOn: '2026-12-01',
      amountMinor: 1_000,
      currency: 'AED',
      paid: true,
      actor: { operator: 'stripe:in_forged', ticket: 'OPS-1' },
      confirm: true,
      clock,
    }).then(
      () => 'ok',
      (e: Error) => e.message,
    );
    expect(err).toMatch(/reserved for the payment providers/);
    expect(await bundlesOf(w.tenant.tenantId)).toEqual([]);
  });

  it('a Stripe charge that does not say when it was made is stored at once; a late failed charge goes on decision-due', async () => {
    const w = await world('AE');
    const ourId = await renewal(w, 'AED', 21_000);
    const inv = stripeInvoice('sub_stNoTime', 'in_notime', 21_000, ourId);
    expect(await stripeHook(stripeEvent('evt_no_time', 'invoice.paid', inv, { created: null }))).toBe(200);
    expect(await openAttentions(w.tenant.tenantId)).toEqual(['unmatched_payment']);
    const x = await world('AE');
    const otherId = await renewal(x, 'AED', 22_000);
    const old = Math.floor((clock.now().getTime() - NOT_YET_WINDOW_MS - 60_000) / 1000);
    expect(
      await stripeHook(
        stripeEvent(
          'evt_old_fail',
          'invoice.payment_failed',
          stripeInvoice('sub_stOldFail', 'in_oldf', 0, otherId),
          {
            created: old,
          },
        ),
      ),
    ).toBe(200);
    expect(await openAttentions(x.tenant.tenantId)).toEqual(['charge_failed']);
    expect(await stateOf(x.tenant.tenantId)).toBe('active');
  });
});

describe('the callback log is add-only for the application role', () => {
  it('crm_app cannot delete an event or change a processed one', async () => {
    const del = await refusal(() =>
      t.db.withPlatform((tx) => sql`delete from platform.payment_provider_event`.execute(tx.db)),
    );
    expect(del).toBe('42501');
    const upd = await refusal(() =>
      t.db.withPlatform((tx) =>
        sql`update platform.payment_provider_event set outcome = 'changed', processed_at = now()
             where processed_at is not null`.execute(tx.db),
      ),
    );
    expect(upd).toBe('23514');
    expect(OnlinePaymentRefused).toBeDefined();
  });
});
