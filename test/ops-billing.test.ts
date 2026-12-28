// M17-11 to M17-13 (PADR-097 and its amendment 1, PADR-102): the operator console's money routes. Money: full tests, on real
// PostgreSQL 18, through the real server and the real ops sign-in; the providers' HTTP is never called (the link and renewal
// work is only queued here; the provider calls are covered by test/payments-online.test.ts). Synthetic data only; made-up
// keys are letters only.
// What must hold:
//   - manual billing is the SAME function as tools/ops/record-bundle.ts: the same refusals, one invoice number sequence,
//     corrections as new entries, the dry run writes nothing and logs a 'preview' row;
//   - owner and billing may do the money actions, support is refused; keys and the provider switches are owner-only and
//     need the authenticator code again; a CRM session and no session are refused on every route;
//   - with the providers off no link or renewal can be started, manual billing still works;
//   - the deployment's production flag reaches the key call (production refuses test-mode keys);
//   - no key is ever in an answer; every action is in our activity log with the function's own refusal code.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordBundle } from '../src/platform/billing/admin.ts';
import { onlinePaymentKinds } from '../src/platform/billing/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { OperatorRole } from '../src/platform/ops/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const registry = buildRuntime(clock).registry;
const secrets = new InMemorySecretStore();
const RZP_KEYS = {
  mode: 'test',
  keyId: 'rzp_test_abcdefgh',
  keySecret: 'razorpaykeysecretvalue',
  hookSecret: 'razorpayhooksigningsecret',
};

let t: TestDb;
let api: ApiHarness;
let prodApi: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
let ip = 0;
const browsers = new Map<OperatorRole, OpsBrowser>();
let ownerSecret: Buffer;
let prodOwner: OpsBrowser;
let prodOwnerSecret: Buffer;
let crmCookie = '';
let inr: { tenantId: string };
let aed: { tenantId: string };

async function signedIn(
  h: ApiHarness,
  role: OperatorRole,
  tag: string,
): Promise<{ br: OpsBrowser; secret: Buffer }> {
  const email = `${role}.${tag}@ops.example.invalid`;
  await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(h.server.app, { ip: `10.62.0.${++ip}` });
  const { secret } = await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
  return { br, secret };
}
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;
const billingOf = (id: string) => `/businesses/${id}/billing`;
const bundle = (over: Record<string, unknown> = {}) => ({
  termMonths: 3,
  startsOn: '2027-01-01',
  amountMinor: 120_000,
  currency: 'INR',
  paid: false,
  confirm: true,
  reason: 'billing_run',
  ...over,
});
const actions = async (action: string, businessId: string | null) =>
  (
    await root.query(
      `select result, result_code from platform.operator_action
        where action = $1 and business_id is not distinct from $2 order by at, result`,
      [action, businessId],
    )
  ).rows as { result: string; result_code: string | null }[];
const invoiceNumbers = async (tenantId: string) =>
  (
    await root.query(
      `select number::int as n from platform.tenant_invoice where tenant_id = $1 order by number`,
      [tenantId],
    )
  ).rows.map((r: { n: number }) => r.n);

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const kind of onlinePaymentKinds({
    db: t.db,
    clock,
    registry: () => registry,
    secrets,
    fetch: (async () => new Response('{}', { status: 400 })) as typeof fetch,
    mailer,
    keys,
    appOrigin: 'https://app.example.invalid',
  }))
    registry.register(kind);
  const ops = { host: OPS_HOST, identityKeys: keys, mailer };
  api = await startApi(t.db, clock, { registry, ops: { ...ops, billing: { secrets, production: false } } });
  prodApi = await startApi(t.db, clock, {
    registry,
    ops: { ...ops, billing: { secrets: new InMemorySecretStore(), production: true } },
  });
  for (const role of ['owner', 'support', 'billing'] as const) {
    const s = await signedIn(api, role, 'money');
    browsers.set(role, s.br);
    if (role === 'owner') ownerSecret = s.secret;
  }
  ({ br: prodOwner, secret: prodOwnerSecret } = await signedIn(prodApi, 'owner', 'prod'));
  inr = await makeTenant(t.db, 'Moneyco Rupee Studio', 'IN');
  aed = await makeTenant(t.db, 'Moneyco Dirham Dental', 'AE');
  const crmTenant = await makeTenant(t.db, 'Moneyco CRM Caller');
  crmCookie = await makeSession(t.db, crmTenant.tenantId, crmTenant.adminMembershipId as string, now());
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await prodApi?.stop();
  await t?.dispose();
});

describe('M17-11 manual billing: the same function as record-bundle', () => {
  it('the dry run writes nothing and logs a preview row; the confirmed entry issues the next number of the one sequence', async () => {
    const dry = await as('billing').call(
      'POST',
      `${billingOf(inr.tenantId)}/bundles`,
      bundle({ confirm: false }),
    );
    expect(dry.status).toBe(200);
    expect(dry.body).toEqual({
      applied: false,
      termMonths: 3,
      startsOn: '2027-01-01',
      endsOn: '2027-04-01',
      paymentState: 'recorded_unpaid',
    });
    expect(await invoiceNumbers(inr.tenantId)).toEqual([]);
    expect(await actions('bundle.record', inr.tenantId)).toEqual([{ result: 'preview', result_code: null }]);

    const made = await as('billing').call('POST', `${billingOf(inr.tenantId)}/bundles`, bundle());
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ applied: true, paymentState: 'recorded_unpaid' });
    // the command right after: the next number, never a reuse
    const cmd = await recordBundle(t.db, {
      tenantId: aed.tenantId,
      termMonths: 6,
      startsOn: '2027-01-01',
      amountMinor: 90_000,
      currency: 'AED',
      paid: true,
      actor: { operator: 'ops.handle', ticket: 'OPS-1711' },
      confirm: true,
      clock,
    });
    expect(cmd.invoiceNumber).toBe(made.body.invoiceNumber + 1);
    const next = await as('owner').call(
      'POST',
      `${billingOf(aed.tenantId)}/bundles`,
      bundle({ startsOn: '2027-07-01', currency: 'AED', paid: true, ticket: 'OPS-1711' }),
    );
    expect(next.body.invoiceNumber).toBe((cmd.invoiceNumber ?? 0) + 1);
    // one clock time: the order of the rows is not asserted, only what they are
    expect((await actions('bundle.record', inr.tenantId)).map((r) => r.result).sort()).toEqual([
      'attempted',
      'done',
      'preview',
    ]);
  });

  it('the same refusals as the command: a bad term is 422, an overlap 409, both logged with the function code', async () => {
    const bad = await as('billing').call(
      'POST',
      `${billingOf(inr.tenantId)}/bundles`,
      bundle({ termMonths: 4 }),
    );
    expect(bad).toMatchObject({
      status: 422,
      body: { code: 'validation_failed', errors: [{ field: 'termMonths', code: 'bad_term' }] },
    });
    const cmdBad = await recordBundle(t.db, {
      tenantId: inr.tenantId,
      termMonths: 4,
      startsOn: '2027-01-01',
      amountMinor: 1,
      currency: 'INR',
      paid: false,
      actor: { operator: 'ops.handle', ticket: 'OPS-1711' },
      confirm: false,
      clock,
    }).catch((e: { code: string }) => e.code);
    expect(cmdBad).toBe('bad_term');
    const overlap = await as('billing').call('POST', `${billingOf(inr.tenantId)}/bundles`, bundle());
    expect(overlap).toMatchObject({ status: 409, body: { errors: [{ code: 'overlapping_bundle' }] } });
    const rows = await actions('bundle.record', inr.tenantId);
    expect(
      rows
        .filter((r) => r.result === 'refused')
        .map((r) => r.result_code)
        .sort(),
    ).toEqual(['bad_term', 'overlapping_bundle']);
  });

  it('a correction is a new entry: the old bundle reads void and its invoice is replaced, not changed', async () => {
    const page = await as('billing').call('GET', billingOf(inr.tenantId));
    const old = page.body.bundles[0];
    const fixed = await as('billing').call(
      'POST',
      `${billingOf(inr.tenantId)}/bundles`,
      bundle({ amountMinor: 110_000, replacesBundleId: old.id }),
    );
    expect(fixed.status).toBe(201);
    const after = await as('billing').call('GET', billingOf(inr.tenantId));
    const byId = new Map(after.body.bundles.map((b: { id: string }) => [b.id, b]));
    expect(byId.get(old.id)).toMatchObject({ paymentState: 'void', replacedBy: fixed.body.bundleId });
    expect(byId.get(fixed.body.bundleId)).toMatchObject({
      replaces: old.id,
      invoice: { amountMinor: 110_000, state: 'issued' },
    });
    expect(after.body.bundles).toHaveLength(2);
  });

  it('a payment is recorded once: a second is 409 already_paid', async () => {
    const page = await as('billing').call('GET', billingOf(inr.tenantId));
    const current = page.body.bundles.find(
      (b: { paymentState: string }) => b.paymentState === 'recorded_unpaid',
    );
    const body = { bundleId: current.id, confirm: true, reason: 'bank_transfer' };
    const dry = await as('billing').call('POST', `${billingOf(inr.tenantId)}/payments`, {
      ...body,
      confirm: false,
    });
    expect(dry).toMatchObject({ status: 200, body: { applied: false } });
    expect((await as('billing').call('POST', `${billingOf(inr.tenantId)}/payments`, body)).status).toBe(201);
    const again = await as('billing').call('POST', `${billingOf(inr.tenantId)}/payments`, body);
    expect(again).toMatchObject({ status: 409, body: { errors: [{ code: 'already_paid' }] } });
  });

  it('the invoice list shows every business; support is refused; an unknown business is 404', async () => {
    const list = await as('billing').call('GET', '/billing/invoices?pageSize=100');
    expect(list.status).toBe(200);
    const ids = new Set(list.body.items.map((i: { businessId: string }) => i.businessId));
    expect(ids).toEqual(new Set([inr.tenantId, aed.tenantId]));
    expect(list.body).toMatchObject({ unreadable: 0, complete: true });
    expect((await as('support').call('GET', '/billing/invoices')).status).toBe(403);
    expect((await as('support').call('GET', billingOf(inr.tenantId))).status).toBe(403);
    expect(
      (await as('support').call('POST', `${billingOf(inr.tenantId)}/bundles`, bundle({ confirm: false })))
        .body.code,
    ).toBe('role_forbidden');
    expect((await as('owner').call('GET', billingOf(uuidv7()))).status).toBe(404);
    expect((await as('owner').call('GET', billingOf('not-an-id'))).status).toBe(404);
  });
});

describe('M17-12 providers, keys and payment links', () => {
  it('with the providers off no link or renewal starts (409 provider_off); manual billing still worked above', async () => {
    const page = await as('billing').call('GET', billingOf(aed.tenantId));
    expect(page.body.provider).toEqual({ name: 'stripe', chosen: false, enabled: false });
    const unpaid = await as('billing').call(
      'POST',
      `${billingOf(aed.tenantId)}/bundles`,
      bundle({ startsOn: '2028-01-01', currency: 'AED' }),
    );
    const link = await as('billing').call('POST', `${billingOf(aed.tenantId)}/links`, {
      bundleId: unpaid.body.bundleId,
      reason: 'renewal_due',
    });
    expect(link).toMatchObject({ status: 409, body: { errors: [{ code: 'provider_off' }] } });
    const renew = await as('billing').call('POST', `${billingOf(aed.tenantId)}/renewal`, {
      termMonths: 3,
      amountMinor: 120_000,
      currency: 'AED',
      reason: 'customer_asked',
    });
    expect(renew).toMatchObject({ status: 409, body: { errors: [{ code: 'provider_off' }] } });
    expect((await actions('payment_link.create', aed.tenantId)).map((r) => r.result_code)).toEqual([
      null,
      'provider_off',
    ]);
  });

  it('keys and switches: owner only, with the authenticator code again; no key ever comes back', async () => {
    const path = '/platform/payments/razorpay/keys';
    const body = { ...RZP_KEYS, reason: 'keys_rotated' };
    expect((await as('billing').call('POST', path, body)).body.code).toBe('role_forbidden');
    expect((await as('support').call('POST', path, body)).body.code).toBe('role_forbidden');
    // the sign-in's authenticator code holds 10 minutes; after that the owner enters it again
    clock.advance(11 * 60_000);
    expect((await as('owner').call('POST', path, body)).body.code).toBe('step_up_required');
    expect(
      (await as('owner').call('POST', '/auth/step-up', { code: codeAt(ownerSecret, now()) })).status,
    ).toBe(200);
    const stored = await as('owner').call('POST', path, body);
    expect(stored).toMatchObject({
      status: 200,
      body: { provider: 'razorpay', keysEntered: true, mode: 'test' },
    });
    const wrong = await as('owner').call('POST', path, { ...body, mode: 'live' });
    expect(wrong).toMatchObject({ status: 422, body: { errors: [{ code: 'mode_mismatch' }] } });
    const on = await as('owner').call('POST', '/platform/payments/razorpay/enabled', {
      enabled: true,
      reason: 'go_live',
    });
    expect(on).toMatchObject({ status: 200, body: { enabled: true, changed: true } });
    const read = await as('billing').call('GET', '/platform/payments');
    expect(read.status).toBe(200);
    const text = JSON.stringify([stored.body, on.body, read.body]);
    for (const secret of [RZP_KEYS.keyId, RZP_KEYS.keySecret, RZP_KEYS.hookSecret])
      expect(text).not.toContain(secret);
    expect((await actions('provider.keys_set', null)).map((r) => r.result_code)).toContain('mode_mismatch');
  });

  it('the production flag reaches the key call: production refuses test-mode keys', async () => {
    await prodOwner.call('POST', '/auth/step-up', { code: codeAt(prodOwnerSecret, now()) });
    const r = await prodOwner.call('POST', '/platform/payments/razorpay/keys', {
      ...RZP_KEYS,
      reason: 'keys',
    });
    expect(r).toMatchObject({ status: 409, body: { errors: [{ code: 'test_keys_in_production' }] } });
    const p = await prodOwner.call('GET', '/platform/payments');
    expect(p.body.production).toBe(true);
  });

  it('provider per business (owner), then a link for a due bundle is queued; a second is 409 link_open', async () => {
    const set = { provider: 'razorpay', reason: 'customer_asked' };
    expect((await as('billing').call('POST', `${billingOf(aed.tenantId)}/provider`, set)).status).toBe(403);
    expect((await as('owner').call('POST', `${billingOf(aed.tenantId)}/provider`, set)).status).toBe(200);
    const page = await as('billing').call('GET', billingOf(aed.tenantId));
    expect(page.body.provider).toEqual({ name: 'razorpay', chosen: true, enabled: true });
    const due = page.body.bundles.find((b: { paymentState: string }) => b.paymentState === 'recorded_unpaid');
    const made = await as('billing').call('POST', `${billingOf(aed.tenantId)}/links`, {
      bundleId: due.id,
      reason: 'renewal_due',
    });
    expect(made).toMatchObject({ status: 202, body: { provider: 'razorpay', state: 'requested' } });
    const again = await as('billing').call('POST', `${billingOf(aed.tenantId)}/links`, {
      bundleId: due.id,
      reason: 'renewal_due',
    });
    expect(again).toMatchObject({ status: 409, body: { errors: [{ code: 'link_open' }] } });
    const after = await as('billing').call('GET', billingOf(aed.tenantId));
    expect(after.body.links).toMatchObject([{ id: made.body.linkId, state: 'requested', url: null }]);
  });
});

describe('M17-13 automatic renewal and payment matters', () => {
  it('renewal starts and stops for owner and billing; a second start is 409 renewal_on; support is refused', async () => {
    const body = { termMonths: 3, amountMinor: 120_000, currency: 'AED', reason: 'customer_asked' };
    expect((await as('support').call('POST', `${billingOf(aed.tenantId)}/renewal`, body)).status).toBe(403);
    const on = await as('billing').call('POST', `${billingOf(aed.tenantId)}/renewal`, body);
    expect(on).toMatchObject({ status: 202, body: { state: 'requested', provider: 'razorpay' } });
    const twice = await as('owner').call('POST', `${billingOf(aed.tenantId)}/renewal`, body);
    expect(twice).toMatchObject({ status: 409, body: { errors: [{ code: 'renewal_on' }] } });
    const page = await as('billing').call('GET', billingOf(aed.tenantId));
    expect(page.body.renewal).toMatchObject({ state: 'requested', termMonths: 3 });
    const off = await as('billing').call('POST', `${billingOf(aed.tenantId)}/renewal/stop`, {
      reason: 'customer_asked',
    });
    expect(off).toMatchObject({ status: 202, body: { state: 'cancel_requested' } });
    const offAgain = await as('billing').call('POST', `${billingOf(aed.tenantId)}/renewal/stop`, {
      reason: 'customer_asked',
    });
    // stopping twice is the same stop: still cancel_requested, no second provider call
    expect(offAgain).toMatchObject({ status: 202, body: { state: 'cancel_requested' } });
  });

  it('payment matters: every role reads them, billing clears one (204), support may not clear', async () => {
    const id = uuidv7();
    await root.query(
      `insert into platform.payment_attention (id, business_id, provider, reason, created_at)
       values ($1, $2, 'razorpay', 'charge_failed', $3)`,
      [id, aed.tenantId, now()],
    );
    for (const role of ['owner', 'support', 'billing'] as const) {
      const list = await as(role).call('GET', '/billing/attention');
      expect(list.status).toBe(200);
      expect(list.body.items).toContainEqual(
        expect.objectContaining({ id, businessId: aed.tenantId, reason: 'charge_failed' }),
      );
    }
    const clear = `/billing/attention/${id}/clear`;
    expect((await as('support').call('POST', clear, { reason: 'dealt_with' })).status).toBe(403);
    expect((await as('billing').call('POST', clear, { reason: 'dealt_with' })).status).toBe(204);
    expect((await as('billing').call('POST', clear, { reason: 'dealt_with' })).status).toBe(404);
    const list = await as('owner').call('GET', '/billing/attention');
    expect(list.body.items.map((a: { id: string }) => a.id)).not.toContain(id);
  });
});

describe('review fixes: confirmed entries at the same moment', () => {
  it('two panel entries and a command entry for the same dates at once: one bundle and one invoice, the rest refused', async () => {
    const race = await makeTenant(t.db, 'Moneyco Race Studio', 'IN');
    const body = bundle({ startsOn: '2027-03-01' });
    const [a, b, cmd] = await Promise.all([
      as('owner').call('POST', `${billingOf(race.tenantId)}/bundles`, body),
      as('billing').call('POST', `${billingOf(race.tenantId)}/bundles`, body),
      recordBundle(t.db, {
        tenantId: race.tenantId,
        termMonths: 3,
        startsOn: '2027-03-01',
        amountMinor: 120_000,
        currency: 'INR',
        paid: false,
        actor: { operator: 'ops.cli', ticket: 'OPS-1711' },
        confirm: true,
        clock,
      }).then(
        () => 'written',
        (e: { code?: string }) => e.code ?? 'error',
      ),
    ]);
    const outcomes = [
      a.status === 201 ? 'written' : a.body.errors?.[0]?.code,
      b.status === 201 ? 'written' : b.body.errors?.[0]?.code,
      cmd,
    ];
    expect(outcomes.sort()).toEqual(['overlapping_bundle', 'overlapping_bundle', 'written']);
    const page = await as('billing').call('GET', billingOf(race.tenantId));
    expect(page.body.bundles).toHaveLength(1);

    // two payments of that bundle at once: one recorded (201), the other 409 already_paid, never a 500
    const pay = { bundleId: page.body.bundles[0].id, confirm: true, reason: 'bank_transfer' };
    const both = await Promise.all([
      as('owner').call('POST', `${billingOf(race.tenantId)}/payments`, pay),
      as('billing').call('POST', `${billingOf(race.tenantId)}/payments`, pay),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)?.body.errors).toEqual([
      { field: 'request', code: 'already_paid' },
    ]);
  });
});

describe('every bundle write takes one path: the business lock, then the check, then the write', () => {
  // the command's function from any process: `db` stands for one process (each Database has its own pools)
  const entry = (db: Database, tenantId: string, startsOn: string, replacesBundleId?: string) =>
    recordBundle(db, {
      tenantId,
      termMonths: 3,
      startsOn,
      amountMinor: 120_000,
      currency: 'INR',
      paid: false,
      replacesBundleId,
      actor: { operator: 'ops.cli', ticket: 'OPS-1711' },
      confirm: true,
      clock,
    }).then(
      (r) => r.bundleId as string,
      (e: { code?: string }) => e.code ?? 'error',
    );
  const live = async (tenantId: string) =>
    (await as('billing').call('GET', billingOf(tenantId))).body.bundles.filter(
      (x: { paymentState: string }) => x.paymentState !== 'void',
    ).length;

  it('the check runs only once the lock is held: a bundle written by the holder is seen and refused', async () => {
    const b = await makeTenant(t.db, 'Moneyco Lock Holder', 'IN');
    const holder = await t.raw('postgres');
    try {
      await holder.query('begin');
      await holder.query(`select pg_advisory_xact_lock(hashtextextended('tenant_bundle:' || $1, 0))`, [
        b.tenantId,
      ]);
      const waiting = entry(t.db, b.tenantId, '2027-05-01');
      for (let i = 0; i < 100; i++) {
        const r = await root.query(
          `select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())`,
        );
        if (r.rows[0].n > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      // what another writer committed while the entry waited: the entry must be checked against it
      await holder.query(
        `insert into platform.tenant_bundle (tenant_id, term_months, starts_on, ends_on, payment_state, recorded_at, recorded_by)
         values ($1, 3, '2027-06-01', '2027-09-01', 'recorded_unpaid', now(), 'ops.other')`,
        [b.tenantId],
      );
      await holder.query('commit');
      expect(await waiting).toBe('overlapping_bundle');
    } finally {
      await holder.end();
    }
  });

  it('two new entries from two separate processes at once: one live bundle, the other overlapping_bundle', async () => {
    const other = new Database(t.config);
    try {
      const b = await makeTenant(t.db, 'Moneyco Two Pools', 'IN');
      const results = await Promise.all([
        entry(t.db, b.tenantId, '2027-05-01'),
        entry(other, b.tenantId, '2027-06-01'),
      ]);
      expect(results.filter((r) => r === 'overlapping_bundle')).toHaveLength(1);
      expect(await live(b.tenantId)).toBe(1);
    } finally {
      await other.close();
    }
  });

  it('a correction racing a new entry from separate processes: one live bundle, the other overlapping_bundle', async () => {
    const other = new Database(t.config);
    try {
      const b = await makeTenant(t.db, 'Moneyco Correction Race', 'IN');
      const first = await entry(t.db, b.tenantId, '2027-01-01');
      // the correction moves the bundle to March-June; the new entry (May-August) fits beside the old dates only
      const results = await Promise.all([
        entry(t.db, b.tenantId, '2027-03-01', first),
        entry(other, b.tenantId, '2027-05-01'),
      ]);
      expect(results.filter((r) => r === 'overlapping_bundle')).toHaveLength(1);
      expect(await live(b.tenantId)).toBe(1);
    } finally {
      await other.close();
    }
  });

  it('after a correction moved the dates, an entry over the old dates is recorded (the replaced bundle is void)', async () => {
    const b = await makeTenant(t.db, 'Moneyco Moved Bundle', 'IN');
    const first = await entry(t.db, b.tenantId, '2027-01-01');
    expect(await entry(t.db, b.tenantId, '2027-03-01', first)).not.toBe('overlapping_bundle');
    const renewal = await entry(t.db, b.tenantId, '2026-12-01');
    expect(renewal).toMatch(/^[0-9a-f-]{36}$/);
    expect(await live(b.tenantId)).toBe(2);
  });
});

describe('no session and a CRM session are refused on every money route', () => {
  const id = () => aed.tenantId;
  const routes: ['GET' | 'POST', () => string, unknown?][] = [
    ['GET', () => billingOf(id())],
    ['POST', () => `${billingOf(id())}/bundles`, bundle({ confirm: false })],
    ['POST', () => `${billingOf(id())}/payments`, { bundleId: uuidv7(), confirm: false, reason: 'x' }],
    ['POST', () => `${billingOf(id())}/provider`, { provider: 'stripe', reason: 'x' }],
    ['POST', () => `${billingOf(id())}/links`, { bundleId: uuidv7(), reason: 'x' }],
    [
      'POST',
      () => `${billingOf(id())}/renewal`,
      { termMonths: 3, amountMinor: 1, currency: 'AED', reason: 'x' },
    ],
    ['POST', () => `${billingOf(id())}/renewal/stop`, { reason: 'x' }],
    ['GET', () => '/billing/invoices'],
    ['GET', () => '/billing/attention'],
    ['POST', () => `/billing/attention/${uuidv7()}/clear`, { reason: 'x' }],
    ['GET', () => '/platform/payments'],
    ['POST', () => '/platform/payments/stripe/keys', { mode: 'test', hookSecret: 'x', reason: 'x' }],
    ['POST', () => '/platform/payments/stripe/enabled', { enabled: false, reason: 'x' }],
  ];
  it('401 on each', async () => {
    for (const [method, path, body] of routes) {
      const anon = new OpsBrowser(api.server.app, { ip: `10.62.1.${++ip}` });
      expect((await anon.call(method, path(), body, { csrf: 'x' })).status, `${method} ${path()}`).toBe(401);
      const r = await api.server.app.inject({
        method,
        url: `/ops/v1${path()}`,
        headers: {
          host: OPS_HOST,
          cookie: `__Host-crm_session=${crmCookie}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      expect(r.statusCode, `${method} ${path()}`).toBe(401);
    }
  });
});
