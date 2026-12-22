// M11-15: self-serve signup (PADR-021 a new entry point to the SAME provisioning command, PADR-060 the hosting country
// shown first, PADR-071 the e-mail code rules). Synthetic addresses only (.invalid).
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ProvisioningIncomplete,
  provisionTenantForEmailAdmin,
  resumeTenantForEmailAdmin,
} from '../src/app/provision.ts';
import {
  createSignupService,
  type SignupSettings,
  signupCapAlert,
  signupSettings,
} from '../src/app/signup.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../src/platform/identity/index.ts';
import { SIGNUPS_PER_SOURCE_PER_DAY, type SignupService } from '../src/platform/identity/signup.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { type ApiHarness, capture, stable, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';

let t: TestDb;
let api: ApiHarness;
let mail: OutboxMailer;
let keys: IdentityKeys;
let pgRoot: pg.Client;
let settings: SignupSettings;
let signup: SignupService;
const metrics = new MetricsRegistry();
const logLines: string[] = [];
/** every address and clinic name the tests send: none may appear in a log line */
const personal = new Set<string>();

beforeAll(async () => {
  t = await createTestDb();
  mail = new OutboxMailer();
  keys = testKeys();
  const clock = new TestClock();
  settings = { countries: ['AE', 'IN'], dailyCap: 50, hostingCountry: 'IN', mailsPerHour: 200 };
  const log = createLogger({
    clock,
    destination: { write: (line: string) => logLines.push(line) > 0 } as never,
  }).with({ tenantId: 'platform', correlationId: 'signup-test' });
  signup = createSignupService({
    db: t.db,
    clock,
    mailer: mail,
    keys,
    settings,
    onCapReached: signupCapAlert(log, metrics, clock),
  });
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
  api = await startApi(t.db, clock, { signup, identity, logSink: (line) => logLines.push(line) });
  pgRoot = await t.raw('postgres');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});
// a fresh 15-minute window for the per-address counters (every request comes from 127.0.0.1)
beforeEach(() => api.clock.advance(16 * 60_000));

/** the operator's lines and the counter of one signup limit (M11-18) */
const capLines = (cap: string) =>
  logLines.filter((l) => l.includes('signup.cap_reached') && l.includes(`"${cap}"`));
const capCount = (cap: string) =>
  metrics
    .snapshot()
    .flatMap((m) => m.series)
    .find((x) => x.labels === `kind=${cap}`)?.value ?? 0;
let seq = 0;
const address = (label: string) => {
  const a = `${label}${++seq}.signup@example.invalid`;
  personal.add(a);
  return a;
};
const clinic = (label: string) => {
  const n = `${label} Dental Clinic ${++seq}`;
  personal.add(n);
  return n;
};
const start = (email: string, clinic_name: string, country = 'AE') =>
  post(api.base, '/v1/signup/start', { email, clinic_name, country });
const verify = (email: string, code: string, clinic_name: string, country = 'AE') =>
  post(api.base, '/v1/signup/verify', { email, code, clinic_name, country });
const wrong = (code: string) => (code === '000000' ? '000001' : '000000');
const problemCode = async (res: Response) => ((await res.json()) as { code: string }).code;

const tenantsNamed = async (name: string) =>
  (
    await pgRoot.query<{ id: string; country_code: string; state: string }>(
      'select id, country_code, state from platform.tenant where name = $1',
      [name],
    )
  ).rows;

describe('options and the country rule', () => {
  it('lists the offered countries and the hosting country, never cached', async () => {
    const res = await fetch(`${api.base}/v1/signup/options`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ countries: ['AE', 'IN'], hosting_country: 'IN' });
    // configuration: a listed country without a locale pack stops the start
    expect(() =>
      signupSettings({
        signup: { countries: ['US'], dailyCap: 50, hostingCountry: 'IN', mailsPerHour: 200 },
      }),
    ).toThrow(/locale pack/);
  });

  it('a country that is not offered is refused at start and at verify, and no code is mailed', async () => {
    const email = address('far');
    const before = mail.signupSent.length;
    const res = await start(email, clinic('Far'), 'US');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'bad_request',
      errors: [{ field: 'country', code: 'not_offered' }],
    });
    expect(mail.signupSent.length).toBe(before);
    const v = await verify(email, '123456', 'Far Clinic', 'US');
    expect(v.status).toBe(400);
    // login CSRF: a form or text body is refused before anything runs
    const text = await fetch(`${api.base}/v1/signup/start`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ email, clinic_name: 'X', country: 'AE' }),
    });
    expect(text.status).toBe(400);
  });
});

describe('verify provisions the clinic with the same command an operator uses', () => {
  it('a country with a pack: tenant active in that country with its locale, plan 1, one Location, the admin signed in', async () => {
    const email = address('owner');
    const name = clinic('Marina');
    const s = await start(email, name, 'AE');
    expect(s.status).toBe(202);
    expect(await s.json()).toEqual({});
    const res = await verify(email, mail.signupCodeFor(email), name, 'AE');
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      status: string;
      tenant_id: string;
      csrf_token: string;
      expires_at: string;
    };
    expect(body).toMatchObject({ status: 'signed_in' });
    expect(Object.keys(body).sort()).toEqual(['csrf_token', 'expires_at', 'status', 'tenant_id']);

    const [tenant] = await tenantsNamed(name);
    expect(tenant).toMatchObject({ id: body.tenant_id, country_code: 'AE', state: 'active' });
    const id = body.tenant_id;
    const one = async (q: string) => (await pgRoot.query(q, [id])).rows;
    expect(
      await one('select name, country_code, time_zone from platform.location where tenant_id = $1'),
    ).toEqual([{ name, country_code: 'AE', time_zone: 'Asia/Dubai' }]);
    expect(await one('select plan_code from platform.tenant_plan where tenant_id = $1')).toEqual([
      { plan_code: 'plan1' },
    ]);
    expect(
      (await one('select count(*)::int as n from platform.location_locale where tenant_id = $1'))[0],
    ).toEqual({ n: 1 });
    // provisioned by the self-serve entry point: the audit row an operator repair (--resume) relies on, ids only
    const audit = await one(
      `select data from platform.audit_log where tenant_id = $1 and action = 'tenant.provisioned'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].data).toMatchObject({ operator: 'self_serve' });
    expect(JSON.stringify(audit[0].data)).not.toContain(email);

    // the cookie is a working admin session in the new tenant
    const cookie = cookieFrom(res);
    const who = await fetch(`${api.base}/v1/auth/session`, { headers: { cookie } });
    expect(who.status).toBe(200);
    expect(((await who.json()) as { tenant_id: string }).tenant_id).toBe(id);
    expect((await fetch(`${api.base}/v1/locations`, { headers: { cookie } })).status).toBe(200);
  });

  it('concurrent verifies with one code create one tenant (three rounds of five)', async () => {
    for (let round = 0; round < 3; round++) {
      const email = address('race');
      const name = clinic('Race');
      await start(email, name);
      const code = mail.signupCodeFor(email);
      const answers = await Promise.all(Array.from({ length: 5 }, () => verify(email, code, name)));
      const statuses = answers.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 401, 401, 401, 401]);
      expect(await tenantsNamed(name)).toHaveLength(1);
    }
  });

  it('a half-made signup is repaired by resume; a repeat with the claimed id makes no second tenant', async () => {
    const tenantId = uuidv7();
    const name = clinic('Half');
    const by = { operator: 'self_serve', ticket: uuidv7(), correlationId: uuidv7() };
    const input = { tenantId, name, countryCode: 'IN', locations: [{ name, countryCode: 'IN' }] };
    // the admin step fails after the tenant and its audit row exist
    await expect(
      provisionTenantForEmailAdmin(
        t.db,
        keys,
        { tenant: input, adminEmail: 'not an address', by },
        api.clock,
      ),
    ).rejects.toBeInstanceOf(ProvisioningIncomplete);
    const email = address('half');
    const { adminMembershipId } = await resumeTenantForEmailAdmin(
      t.db,
      keys,
      { tenantId, adminEmail: email, by },
      api.clock,
    );
    expect(adminMembershipId).toBeTruthy();
    await expect(
      provisionTenantForEmailAdmin(t.db, keys, { tenant: input, adminEmail: email, by }, api.clock),
    ).rejects.toThrow();
    expect(await tenantsNamed(name)).toHaveLength(1);
  });
});

describe('refusals are one answer', () => {
  it('wrong, expired and used codes are the same 401; the sixth try fails even with the right code', async () => {
    const email = address('tries');
    const name = clinic('Tries');
    await start(email, name);
    const first = mail.signupCodeFor(email);
    const bodies: string[] = [];
    const refused = async (res: Response) => {
      expect(res.status).toBe(401);
      bodies.push(await problemCode(res));
    };
    await refused(await verify(email, wrong(first), name));
    api.clock.advance(10 * 60_000 + 1);
    await refused(await verify(email, first, name)); // expired

    api.clock.advance(16 * 60_000);
    await start(email, name);
    const code = mail.signupCodeFor(email);
    for (let i = 0; i < 4; i++) await refused(await verify(email, wrong(code), name));
    await refused(await verify(email, code === first ? wrong(code) : first, name)); // the voided older code
    await refused(await verify(email, code, name)); // five wrong tries killed it
    expect(new Set(bodies)).toEqual(new Set(['unauthenticated']));
    // and no clinic name was stored anywhere by a refused or expired verify
    expect(await rowsContaining(name)).toEqual([]);
  });
});

describe('limits', () => {
  it('per address: the sixth code request in 15 minutes is 429 with Retry-After', async () => {
    const email = address('again');
    const name = clinic('Again');
    for (let i = 0; i < 5; i++) expect((await start(email, name)).status).toBe(202);
    const res = await start(email, name);
    expect(res.status).toBe(429);
    expect(await problemCode(res)).toBe('rate_limited');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('per client address: the 21st code request in 15 minutes is 429', async () => {
    const name = clinic('Busy');
    for (let i = 0; i < 20; i++) expect((await start(address('busy'), name)).status).toBe(202);
    expect((await start(address('busy'), name)).status).toBe(429);
  });

  it('the daily cap counts tenants made, not codes sent; it reopens the next UTC day', async () => {
    api.clock.set('2026-01-20T10:00:00Z');
    settings.dailyCap = 2;
    try {
      const people = [address('capa'), address('capb'), address('capc')];
      const names = [clinic('CapA'), clinic('CapB'), clinic('CapC')];
      for (const [i, p] of people.entries()) expect((await start(p, names[i] as string)).status).toBe(202);
      const codes = people.map((p) => mail.signupCodeFor(p));
      expect((await verify(people[0] as string, codes[0] as string, names[0] as string)).status).toBe(201);
      expect((await verify(people[1] as string, codes[1] as string, names[1] as string)).status).toBe(201);
      const capped = await verify(people[2] as string, codes[2] as string, names[2] as string);
      expect(capped.status).toBe(429);
      expect(Number(capped.headers.get('retry-after'))).toBe(14 * 3600); // to 2026-01-21T00:00Z
      // review L1: a full day answers the same 429 for a wrong code (the cap is checked before the code)
      const wrongWhileFull = await verify(people[2] as string, wrong(codes[2] as string), names[2] as string);
      expect(wrongWhileFull.status).toBe(429);
      expect(Number(wrongWhileFull.headers.get('retry-after'))).toBe(14 * 3600);
      expect(await tenantsNamed(names[2] as string)).toEqual([]);
      const next = await start(address('capd'), clinic('CapD'));
      expect(next.status).toBe(429);
      // M11-18: three refusals are three in the counter and one line in the hour, with nothing about the caller
      expect(capCount('daily_cap')).toBe(3);
      const raised = capLines('daily_cap');
      expect(raised.length).toBe(1);
      expect(Object.keys(JSON.parse(raised[0] as string)).sort()).toEqual(
        ['correlation_id', 'event', 'level', 'reason_code', 'tenant_id', 'time'].sort(),
      );
      expect(JSON.parse(raised[0] as string)).toMatchObject({ level: 'error', reason_code: 'daily_cap' });
      api.clock.advance(3_600_000);
      expect((await start(address('cape'), clinic('CapE'))).status).toBe(429);
      expect(capLines('daily_cap').length).toBe(2); // the next hour has its own line
      // the next UTC day the same (still unused) code works... once a new one is asked for: codes last 10 minutes
      api.clock.set('2026-01-21T00:01:00Z');
      expect((await start(people[2] as string, names[2] as string)).status).toBe(202);
      expect(
        (await verify(people[2] as string, mail.signupCodeFor(people[2] as string), names[2] as string))
          .status,
      ).toBe(201);
    } finally {
      settings.dailyCap = 50;
    }
  });
});

describe('one client address cannot use up the platform day (M11-18)', () => {
  it('after its clinics of the day it is refused, with a right code too, while another address still signs up; it opens again after 24 hours', async () => {
    const attempt = async (source: string) => {
      const email = address('many');
      const clinicName = clinic('Many');
      const s = await signup.start({ email, clinicName, country: 'AE', source });
      if (s.status !== 'accepted') return s.status;
      const code = mail.signupCodeFor(email);
      return (
        await signup.verify({ email, code, clinicName, country: 'AE', source, correlationId: uuidv7() })
      ).status;
    };
    // a code asked for before the limit is reached does not get past it
    const early = { email: address('early'), clinicName: clinic('Early'), country: 'AE' };
    for (let i = 1; i < SIGNUPS_PER_SOURCE_PER_DAY; i++)
      expect(await attempt('203.0.113.9')).toBe('verified');
    expect((await signup.start({ ...early, source: '203.0.113.9' })).status).toBe('accepted');
    expect(await attempt('203.0.113.9')).toBe('verified');
    const code = mail.signupCodeFor(early.email);
    expect(
      (await signup.verify({ ...early, code, source: '203.0.113.9', correlationId: uuidv7() })).status,
    ).toBe('rate_limited');
    expect(await attempt('203.0.113.9')).toBe('rate_limited');
    // M11-18: the operator hears of it (a wrong proxy-hop setting makes everybody one address), never which address
    expect(capCount('address_cap')).toBe(2);
    expect(capLines('address_cap').length).toBe(1);
    expect(capLines('address_cap')[0]).not.toContain('203.0.113');
    expect(await attempt('203.0.113.10')).toBe('verified');
    api.clock.advance(24 * 3_600_000 + 1000);
    expect(await attempt('203.0.113.9')).toBe('verified');
  });
});

describe('signup mail', () => {
  it('uses its own template, and above the hourly platform cap every start is the same 429', async () => {
    const loginBefore = mail.sent.length;
    const email = address('tmpl');
    expect((await start(email, clinic('Tmpl'))).status).toBe(202);
    expect(mail.signupCodeFor(email)).toMatch(/^[0-9]{6}$/);
    expect(mail.sent.length).toBe(loginBefore); // never the sign-in template
    api.clock.advance(61 * 60_000); // an empty hour
    settings.mailsPerHour = 3;
    try {
      for (let i = 0; i < 3; i++) expect((await start(address('hour'), clinic('Hour'))).status).toBe(202);
      const signupBefore = mail.signupSent.length;
      const answers = [
        await capture(`${api.base}/v1/signup/start`, startBody(address('hourx'), 'Hour X')),
        await capture(`${api.base}/v1/signup/start`, startBody(address('houry'), 'Hour Y')),
      ].map(stable);
      expect(answers[0]?.status).toBe(429);
      expect(answers[1]).toEqual(answers[0]);
      expect(capCount('mail_cap')).toBe(2);
      expect(capLines('mail_cap').length).toBe(1);
      expect(Number(answers[0]?.headers.find(([k]) => k === 'retry-after')?.[1])).toBe(3600);
      expect(mail.signupSent.length).toBe(signupBefore);
      api.clock.advance(60 * 60_000 + 1000); // the hour passed
      expect((await start(address('hourz'), clinic('Hour'))).status).toBe(202);
    } finally {
      settings.mailsPerHour = 200;
    }
  });
});

const startBody = (email: string, clinic_name: string, country = 'IN') => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, clinic_name, country }),
});

describe('enumeration and privacy', () => {
  it('a known and an unknown address get identical answers and the same work; a signup code never signs in', async () => {
    const owner = await makeTenant(t.db, 'Existing clinic', 'IN');
    const known = address('known');
    await addStaffMember(t.db, keys, { tenantId: owner.tenantId, email: known });
    const unknown = address('unknown');
    const name = clinic('Twin');
    const before = mail.signupSent.length;
    const body = (email: string) => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, clinic_name: name, country: 'IN' }),
    });
    const a = stable(await capture(`${api.base}/v1/signup/start`, body(known)));
    const b = stable(await capture(`${api.base}/v1/signup/start`, body(unknown)));
    expect(a.status).toBe(202);
    expect(b).toEqual(a);
    expect(mail.signupSent.length).toBe(before + 2); // both are mailed: a signup makes a new clinic for anyone

    // the signup code is not a sign-in code
    expect(
      (await post(api.base, '/v1/auth/session', { email: known, code: mail.signupCodeFor(known) })).status,
    ).toBe(401);
    // a person who already works somewhere still gets a NEW clinic
    const res = await verify(known, mail.signupCodeFor(known), name, 'IN');
    expect(res.status).toBe(201);
    const made = ((await res.json()) as { tenant_id: string }).tenant_id;
    expect(made).not.toBe(owner.tenantId);
    // review L4: that session reads only the new clinic, never the person's existing tenant
    const cookie = cookieFrom(res);
    const locs = (await (await fetch(`${api.base}/v1/locations`, { headers: { cookie } })).json()) as {
      data: { id: string; name: string }[];
    };
    expect(locs.data.map((l) => l.name)).toEqual([name]);
    expect(locs.data.map((l) => l.id)).not.toContain(owner.locationIds[0]);
  });

  it('no address or clinic name in any log line; addresses are stored only as hashes or sealed', async () => {
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) for (const value of personal) expect(line).not.toContain(value);
    for (const value of personal) {
      if (!value.includes('@')) continue;
      expect(await rowsContaining(value)).toEqual([]);
    }
  });
});

/** every table (any schema but the system ones) with a row whose text form contains the value; read as postgres */
async function rowsContaining(value: string): Promise<string[]> {
  const tables = (
    await pgRoot.query<{ s: string; n: string }>(
      `select table_schema as s, table_name as n from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
    )
  ).rows;
  const hits: string[] = [];
  for (const { s, n } of tables) {
    const r = await pgRoot.query(`select 1 from "${s}"."${n}" x where x::text like $1 limit 1`, [
      `%${value.replace(/[%_\\]/g, '\\$&')}%`,
    ]);
    if (r.rowCount) hits.push(`${s}.${n}`);
  }
  return hits;
}
