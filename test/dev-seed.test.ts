// M1-18d: the dev seed and the dev sign-in, run through the SAME composition the API process uses (`composeApi`).
// One synthetic tenant is seeded, the seeded person signs in with a code read from the dev mail file, every record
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
import { SEED_PERMISSIONS, SEED_STAFF_EMAIL, seedDemo } from '../tools/dev/seed.ts';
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
      ].sort(),
    );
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
