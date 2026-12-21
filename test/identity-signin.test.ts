// S17-09: e-mail one-time-code sign-in (PADR-071) — code rules, limits, enumeration safety, sessions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createEmailCodeProvider,
  type IdentityKeys,
  InvalidEmail,
  normalizeEmail,
} from '../src/platform/identity/index.ts';
import { type ApiHarness, capture, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';

let t: TestDb;
let api: ApiHarness;
let mail: OutboxMailer;
let keys: IdentityKeys;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;

const ANNA = 'anna.example@example.invalid';
const BEN = 'ben.example@example.invalid';
const DANA = 'dana.example@example.invalid'; // member of two tenants

beforeAll(async () => {
  t = await createTestDb();
  mail = new OutboxMailer();
  keys = testKeys();
  const { TestClock } = await import('../src/platform/clock/index.ts');
  const clock = new TestClock();
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
  api = await startApi(t.db, clock, { identity });
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: ANNA });
  await addStaffMember(t.db, keys, { tenantId: B.tenantId, email: BEN });
  await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: DANA });
  await addStaffMember(t.db, keys, { tenantId: B.tenantId, email: DANA });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const requestCode = (email: string) => post(api.base, '/v1/auth/code', { email });
const signIn = (email: string, code: string, tenant_id?: string) =>
  post(api.base, '/v1/auth/session', { email, code, ...(tenant_id ? { tenant_id } : {}) });
const locations = (cookie: string) => fetch(`${api.base}/v1/locations`, { headers: { cookie } });
const wrong = (code: string) => (code === '000000' ? '000001' : '000000');

describe('sign-in', () => {
  it('a valid code gives a session bound to the person’s tenant, and nothing else is in the response', async () => {
    expect((await requestCode(ANNA)).status).toBe(202);
    const res = await signIn(ANNA, mail.codeFor(ANNA));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { tenant_id: string };
    expect(body.tenant_id).toBe(A.tenantId);
    expect(JSON.stringify(body)).not.toMatch(/s1\.|secret|role|permission/i);
    const raw = res.headers.get('set-cookie') ?? '';
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/Secure/);
    expect(raw).toMatch(/SameSite=Lax/);
    expect((await locations(cookieFrom(res))).status).toBe(200);
  });

  it('known and unknown addresses get identical responses; no mail goes to an unknown one', async () => {
    const before = mail.sent.length;
    const known = await capture(`${api.base}/v1/auth/code`, jsonBody({ email: ANNA }));
    const unknown = await capture(
      `${api.base}/v1/auth/code`,
      jsonBody({ email: 'nobody.here@example.invalid' }),
    );
    expect(unknown.status).toBe(202);
    expect(unknown.body).toBe(known.body);
    expect(unknown.headers.map(([k]) => k).sort()).toEqual(known.headers.map(([k]) => k).sort());
    expect(mail.sent.length).toBe(before + 1);
    expect(mail.sent.at(-1)?.to).toBe(ANNA);
    // the same refusal for a code that was never issued
    expect((await signIn('nobody.here@example.invalid', '123456')).status).toBe(401);
  });

  it('a code is single use', async () => {
    await requestCode(BEN);
    const code = mail.codeFor(BEN);
    expect((await signIn(BEN, code)).status).toBe(201);
    expect((await signIn(BEN, code)).status).toBe(401);
  });

  it('a new request voids the earlier code', async () => {
    const email = 'voided.example@example.invalid';
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    await requestCode(email);
    const first = mail.codeFor(email);
    await requestCode(email);
    const second = mail.codeFor(email);
    if (first !== second) expect((await signIn(email, first)).status).toBe(401);
    expect((await signIn(email, second)).status).toBe(201);
  });

  it('a code expires after 10 minutes', async () => {
    const email = 'late.example@example.invalid';
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    await requestCode(email);
    const code = mail.codeFor(email);
    api.clock.advance(10 * 60_000 + 1);
    expect((await signIn(email, code)).status).toBe(401);
  });

  it('five wrong tries kill the code, even for the right one', async () => {
    const email = 'tries.example@example.invalid';
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    await requestCode(email);
    const code = mail.codeFor(email);
    for (let i = 0; i < 5; i++) expect((await signIn(email, wrong(code))).status).toBe(401);
    expect((await signIn(email, code)).status).toBe(401);
  });

  it('ten failed tries per account in 15 minutes answer 429 with Retry-After; the window then passes', async () => {
    const email = 'limit.example@example.invalid';
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    for (let i = 0; i < 10; i++) await signIn(email, '000000');
    const limited = await signIn(email, '000000');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    api.clock.advance(15 * 60_000 + 1000);
    expect((await signIn(email, '000000')).status).toBe(401);
  });

  it('more than five code requests per account in 15 minutes send no further mail, and answer the same', async () => {
    const email = 'flood.example@example.invalid';
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    const before = mail.sent.length;
    for (let i = 0; i < 8; i++) expect((await requestCode(email)).status).toBe(202);
    expect(mail.sent.length - before).toBe(5);
  });

  it('a person in two tenants chooses one; the code is not used up by the question', async () => {
    await requestCode(DANA);
    const code = mail.codeFor(DANA);
    const ask = await signIn(DANA, code);
    expect(ask.status).toBe(200);
    expect(new Set(((await ask.json()) as { tenant_ids: string[] }).tenant_ids)).toEqual(
      new Set([A.tenantId, B.tenantId]),
    );
    const res = await signIn(DANA, code, B.tenantId);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { tenant_id: string }).tenant_id).toBe(B.tenantId);
  });

  it('a person with no usable Membership gets no session', async () => {
    const email = 'ghost.example@example.invalid';
    const { membershipId } = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ status: 'removed', removed_at: api.clock.now() })
        .where('id', '=', membershipId)
        .execute();
    });
    await requestCode(email);
    expect((await signIn(email, mail.codeFor(email))).status).toBe(401);
  });

  it('logout ends the session', async () => {
    await requestCode(ANNA);
    const res = await signIn(ANNA, mail.codeFor(ANNA));
    const cookie = cookieFrom(res);
    const out = await post(api.base, '/v1/auth/logout', {}, { cookie });
    expect(out.status).toBe(204);
    expect((await locations(cookie)).status).toBe(401);
  });

  it('the address is stored encrypted and never as text', async () => {
    const pg = await t.raw('postgres');
    const r = await pg.query('select email_ciphertext, email_hash from iam.identity_email');
    for (const row of r.rows) {
      expect(row.email_ciphertext.toString('utf8')).not.toContain('example.invalid');
      expect(row.email_hash.length).toBe(32);
    }
    const audit = await pg.query('select data::text as d, action from platform.audit_log');
    expect(JSON.stringify(audit.rows)).not.toContain('example.invalid');
    expect(audit.rows.some((x) => x.action === 'auth.session_created')).toBe(true);
  });
});

describe('housekeeping and source address', () => {
  it('attempts and challenges older than a day are removed on the next request', async () => {
    const pg = await t.raw('postgres');
    const count = async () =>
      Number(
        (
          await pg.query(
            'select (select count(*) from iam.login_attempt where at < $1) + (select count(*) from iam.login_challenge where created_at < $1) as n',
            [new Date(api.clock.now().getTime() - 3_600_000 * 24 + 1)],
          )
        ).rows[0].n,
      );
    await requestCode(ANNA);
    api.clock.advance(25 * 3_600_000);
    expect(await count()).toBeGreaterThan(0);
    await requestCode('cleanup.example@example.invalid');
    expect(await count()).toBe(0);
  });

  it('behind a trusted balancer the source limit counts the real client, not the balancer', async () => {
    const { TestClock } = await import('../src/platform/clock/index.ts');
    const clock = new TestClock();
    const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
    const proxied = await startApi(t.db, clock, { identity, trustProxyHops: 1 });
    try {
      const attempt = (n: number, client: string) =>
        post(
          proxied.base,
          '/v1/auth/session',
          { email: `src${n}.example@example.invalid`, code: '000000' },
          { 'x-forwarded-for': client },
        );
      for (let i = 0; i < 30; i++) expect((await attempt(i, '203.0.113.7')).status).toBe(401);
      expect((await attempt(99, '203.0.113.7')).status).toBe(429);
      expect((await attempt(100, '203.0.113.8')).status).toBe(401);
    } finally {
      await proxied.stop();
    }
  });
});

const jsonBody = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

// M10-13a-mail fix round 1: the sign-in address becomes the mail's recipient, so it must be one plain address. A comma,
// a semicolon, angle brackets or a colon would address several people or a display-name form.
describe('the sign-in address is one plain address', () => {
  it.each([
    'a,attacker@x.example',
    'a;attacker@x.example',
    'x<attacker@x.example>',
    'friends:attacker@x.example',
    'a\u0000b@x.example', // a NUL a mail library drops: a different recipient than the one stored
    'ab\u202e@x.example', // a right-to-left override that disguises the address on screen
  ])('%j is refused', (bad) => {
    expect(() => normalizeEmail(bad)).toThrow(InvalidEmail);
  });

  it('an ordinary address, with a plus tag and capitals, is still accepted and normalised', () => {
    expect(normalizeEmail('  Amira.Test+tag@Example.com ')).toBe('amira.test+tag@example.com');
  });
});
