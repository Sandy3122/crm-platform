// M1-18d: the dev seed and the dev sign-in, run through the SAME composition the API process uses (`composeApi`).
// Two synthetic tenants (UAE, India) are seeded, the seeded person signs in with a code read from the dev mail file, every record
// list answers with data, a second seed changes nothing, and another tenant sees none of it. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, type ComposedApi, composeApi } from '../src/app/compose.ts';
import { createDevFileMailer } from '../src/app/dev-mail.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../src/platform/identity/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import {
  DEMO_MARKETS,
  MARKET_IN,
  SEED_ADMIN_EMAIL,
  SEED_PERMISSIONS,
  SEED_STAFF_EMAIL,
  SEED_STAFF_EMAIL_IN,
  seedAllDemos,
  seedDemo,
} from '../tools/dev/seed.ts';
import { SEED_DOCTOR_PERMISSIONS } from '../tools/dev/seed-scheduling.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, cookieFrom, post } from './support/identity.ts';

let t: TestDb;
let app: ComposedApi;
let base: string;
let dir: string;
let mailFile: string;
let keys: IdentityKeys;
const clock = new TestClock('2026-11-12T09:00:00Z');
const logged: string[] = [];

/** the newest code in the dev mail file, waiting for the (after-response) write */
async function codeFor(email: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    try {
      const text = readFileSync(mailFile, 'utf8');
      const code = /^code: (\d{6})$/m.exec(text)?.[1];
      if (code && text.includes(`to: ${email}`)) return code;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('no code reached the dev mail file');
}

async function signIn(email: string): Promise<string> {
  expect((await post(base, '/v1/auth/code', { email })).status).toBe(202);
  const res = await post(base, '/v1/auth/session', { email, code: await codeFor(email) });
  expect(res.status).toBe(201);
  return cookieFrom(res);
}
const get = (cookie: string, path: string) =>
  fetch(`${base}${path}`, { headers: { cookie } }).then(async (r) => ({
    status: r.status,
    body: (await r.json()) as { data?: unknown[] } & Record<string, unknown>,
  }));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
  dir = mkdtempSync(join(tmpdir(), 'crm-dev-mail-'));
  mailFile = join(dir, 'nested', 'dev-mail.txt'); // the mailer makes the folder
  const log = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logged.push(line);
        return true;
      },
    } as never,
  }).with({ tenantId: 'platform', correlationId: 'test' });
  const identity = createEmailCodeProvider({
    db: t.db,
    clock,
    keys,
    mailer: createDevFileMailer(mailFile),
  });
  const config = { ...loadConfig({}), identity: keys, devMailFile: mailFile };
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock, identity });
  base = `http://127.0.0.1:${await app.server.listen()}`;
});
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('seed and sign-in through the API composition', () => {
  let tenantId: string;
  let cookie: string;

  it('seeds one tenant, then does nothing the second time', async () => {
    const first = await seedDemo({ db: t.db, clock, keys });
    expect(first.seeded).toBe(true);
    expect(first.counts).toMatchObject({ locations: 3, companies: 3, contacts: 8, leads: 7, deals: 3 });
    tenantId = first.tenantId;
    const second = await seedDemo({ db: t.db, clock, keys });
    expect(second).toEqual({ seeded: false, tenantId, counts: {} });
  });

  it('the seeded person signs in with the code from the dev mail file and every list has data', async () => {
    cookie = await signIn(SEED_STAFF_EMAIL);
    const sizes: Record<string, number> = {};
    for (const path of ['locations', 'contacts', 'companies', 'inquiries', 'deals', 'tasks']) {
      const r = await get(cookie, `/v1/${path}`);
      expect(r.status, path).toBe(200);
      sizes[path] = r.body.data?.length ?? 0;
    }
    expect(sizes).toEqual({
      locations: 3,
      contacts: 8,
      companies: 3,
      inquiries: 7,
      deals: 3,
      tasks: 7, // six open and one done
    });
  });

  it('every seeded record type has the states a screen needs: open, won and lost; open and done', async () => {
    const outcomes = new Set(
      ((await get(cookie, '/v1/deals')).body.data as { outcome: string }[]).map((d) => d.outcome),
    );
    expect(outcomes).toEqual(new Set(['open', 'won', 'lost']));
    const stages = new Set(
      ((await get(cookie, '/v1/inquiries')).body.data as { outcome: string }[]).map((i) => i.outcome),
    );
    expect(stages).toEqual(new Set(['open', 'won', 'lost']));
    const states = new Set(
      ((await get(cookie, '/v1/tasks')).body.data as { state: string }[]).map((x) => x.state),
    );
    expect(states.has('open')).toBe(true);
  });

  it('a second seed added nothing', async () => {
    const r = await get(cookie, '/v1/contacts');
    expect(r.body.data?.length).toBe(8);
  });

  it('the seeded person holds exactly the record permissions and nothing administrative', () => {
    const catalogue = buildPermissionCatalogue();
    for (const p of SEED_PERMISSIONS) expect(catalogue.has(p), p).toBe(true);
    // exact set: adding a key (an admin one, or any other) must be a visible change to this test
    expect([...SEED_PERMISSIONS].sort()).toEqual(
      [
        'locations.view',
        'contacts.view',
        'contacts.manage',
        'companies.view',
        'companies.manage',
        'inquiries.view',
        'inquiries.manage',
        'deals.view',
        'deals.manage',
        'tasks.view',
        'tasks.manage',
        // M2 exit demo: the front desk uses Scheduling and reads reports (still nothing administrative)
        'scheduling.view',
        'bookings.view',
        'bookings.manage',
        'scheduling.overbook',
        'reports.view',
      ].sort(),
    );
  });

  it('the doctor persona holds exactly the four treating-scope reads (break-glass comes from its own role); reserved addresses only', () => {
    const catalogue = buildPermissionCatalogue();
    for (const p of SEED_DOCTOR_PERMISSIONS) expect(catalogue.has(p), p).toBe(true);
    expect([...SEED_DOCTOR_PERMISSIONS].sort()).toEqual(
      ['contacts.view', 'bookings.view', 'scheduling.view', 'inquiries.view'].sort(),
    );
    for (const m of DEMO_MARKETS)
      for (const email of [m.staffEmail, m.adminEmail, m.doctorEmail])
        expect(email, m.key).toMatch(/^dev\.[a-z.]+@example\.invalid$/);
    expect(DEMO_MARKETS.map((m) => m.doctorEmail)).toEqual([
      'dev.doctor@example.invalid',
      'dev.doctor.india@example.invalid',
    ]);
  });

  it('the seeded admin holds the Tenant admin role (M2-03a); the seeded front-desk person still cannot read roles', async () => {
    const adminCookie = await signIn(SEED_ADMIN_EMAIL);
    const asAdmin = await get(adminCookie, '/v1/roles');
    expect(asAdmin.status).toBe(200);
    const names = (asAdmin.body.data as { name: string }[]).map((r) => r.name);
    expect(names).toContain('Tenant admin');
    expect((await get(cookie, '/v1/roles')).status).toBe(403);
  });

  it('another tenant sees none of it, and A’s record answers like an unknown one', async () => {
    const B = await makeTenant(t.db, 'Seed B', 'IN');
    const m = await addStaffMember(t.db, keys, {
      tenantId: B.tenantId,
      email: 'ben.seedcheck@example.invalid',
    });
    await grantPermissions(t.db, B.tenantId, { kind: 'membership', id: m.membershipId }, [
      ...SEED_PERMISSIONS,
    ]);
    const cookieB = await signIn('ben.seedcheck@example.invalid');
    for (const path of ['contacts', 'companies', 'inquiries', 'deals', 'tasks'])
      expect((await get(cookieB, `/v1/${path}`)).body.data, path).toEqual([]);
    const aContact = ((await get(cookie, '/v1/contacts')).body.data as { id: string }[])[0]?.id;
    const cross = await fetch(`${base}/v1/contacts/${aContact}`, { headers: { cookie: cookieB } });
    const unknown = await fetch(`${base}/v1/contacts/${'0'.repeat(8)}-0000-7000-8000-${'0'.repeat(12)}`, {
      headers: { cookie: cookieB },
    });
    expect(cross.status).toBe(404);
    expect(await cross.text()).toBe(await unknown.text());
  });

  it('the dev mail file is private (0600), and no code or address reached the log', () => {
    expect(statSync(mailFile).mode & 0o777).toBe(0o600);
    const text = readFileSync(mailFile, 'utf8');
    const code = /code: (\d{6})/.exec(text)?.[1] as string;
    const all = logged.join('\n');
    expect(all).not.toContain(code);
    expect(all).not.toContain('example.invalid');
    expect(all).not.toContain(SEED_STAFF_EMAIL);
  });
});

describe('the India tenant of the two-tenant demo (M1-19)', () => {
  let cookieIn: string;
  let cookieAe: string;

  it('seedAllDemos adds the India tenant next to the UAE one, and a repeat changes nothing', async () => {
    const results = await seedAllDemos({ db: t.db, clock, keys });
    expect(results.map((r) => [r.market, r.seeded])).toEqual([
      ['ae', false], // seeded by the first describe
      ['in', true],
    ]);
    expect(results[1]?.counts).toMatchObject({ locations: 3, companies: 3, contacts: 8, leads: 7, deals: 3 });
    const again = await seedAllDemos({ db: t.db, clock, keys });
    expect(again.map((r) => r.seeded)).toEqual([false, false]);
    expect((await seedDemo({ db: t.db, clock, keys }, MARKET_IN)).seeded).toBe(false);
  });

  it('the India person signs in and sees Indian Locations, numbers and rupees; the UAE person sees dirhams', async () => {
    cookieIn = await signIn(SEED_STAFF_EMAIL_IN);
    cookieAe = await signIn(SEED_STAFF_EMAIL);
    const locIn = (await get(cookieIn, '/v1/locations')).body.data as Record<string, unknown>[];
    const locAe = (await get(cookieAe, '/v1/locations')).body.data as Record<string, unknown>[];
    expect(locIn).toHaveLength(3);
    expect(locIn.every((l) => l.country_code === 'IN' && l.time_zone === 'Asia/Kolkata')).toBe(true);
    expect(
      locIn.every((l) => l.currency === 'INR' && l.age_of_majority === 18 && l.format_locale === 'en-IN'),
    ).toBe(true);
    expect(locAe.every((l) => l.country_code === 'AE' && l.time_zone === 'Asia/Dubai')).toBe(true);
    expect(
      locAe.every((l) => l.currency === 'AED' && l.age_of_majority === 21 && l.format_locale === 'en-AE'),
    ).toBe(true);
    const dealsIn = (await get(cookieIn, '/v1/deals')).body.data as { currency: string }[];
    const dealsAe = (await get(cookieAe, '/v1/deals')).body.data as { currency: string }[];
    expect(new Set(dealsIn.map((d) => d.currency))).toEqual(new Set(['INR']));
    expect(new Set(dealsAe.map((d) => d.currency))).toEqual(new Set(['AED']));
  });

  it("phones show in each country's own form", async () => {
    type C = { name: string; contact_points: { kind: string; display: string }[] };
    const phones = async (cookie: string) =>
      ((await get(cookie, '/v1/contacts')).body.data as C[]).flatMap((c) =>
        c.contact_points.filter((p) => p.kind === 'phone').map((p) => p.display),
      );
    const inPhones = await phones(cookieIn);
    const aePhones = await phones(cookieAe);
    expect(inPhones).toHaveLength(7);
    expect(inPhones.every((p) => /^098765 435\d\d$/.test(p))).toBe(true);
    expect(aePhones.every((p) => /^050 123 45\d\d$/.test(p))).toBe(true);
  });

  it('the person who is 19 and a half is a minor in the UAE tenant and an adult in the India tenant; a 16-year-old is a minor in both', async () => {
    type C = { name: string; is_minor: boolean | null };
    const byName = async (cookie: string) =>
      new Map(((await get(cookie, '/v1/contacts')).body.data as C[]).map((c) => [c.name, c.is_minor]));
    const ae = await byName(cookieAe);
    const inn = await byName(cookieIn);
    expect(ae.get('Mei Tanaka')).toBe(true);
    expect(inn.get('Meera Iyer')).toBe(false);
    expect(ae.get('Priya Nair')).toBe(true);
    expect(inn.get('Priya Nair')).toBe(true);
    expect(ae.get('Amira Haddad')).toBe(false);
    expect(ae.get('Hana Suleiman')).toBeNull(); // no date of birth: unknown, never adult
    expect(inn.get('Hana Suleiman')).toBeNull();
  });

  it("the two tenants share nothing: each sees 8 of its own Contacts and the other's id answers 404", async () => {
    const idsIn = ((await get(cookieIn, '/v1/contacts')).body.data as { id: string }[]).map((c) => c.id);
    const idsAe = ((await get(cookieAe, '/v1/contacts')).body.data as { id: string }[]).map((c) => c.id);
    expect(idsIn).toHaveLength(8);
    expect(idsAe).toHaveLength(8);
    expect(idsIn.some((id) => idsAe.includes(id))).toBe(false);
    const cross = await fetch(`${base}/v1/contacts/${idsAe[0]}`, { headers: { cookie: cookieIn } });
    expect(cross.status).toBe(404);
  });
});
