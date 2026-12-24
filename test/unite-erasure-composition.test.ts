// Pre-M9 hotfix (docs/build/TASKS-M9-HOTFIX.md), isolation-audit finding M1: the WORKER's own composition hands the
// configured erasure fingerprint key through `registerUniteKinds` to the Unite sync applier. test/unite-sync.test.ts
// builds the applier by hand with `keys`, which proves the erasure check but not the wiring; this test boots
// `composeWorkerRuntime` (as worker.ts builds it) with `CRM_ERASURE_FINGERPRINT_KEY` set, runs a real poll through the
// kind the worker registered, and asks what the database holds afterwards.
//
// What it proves: an unmatched appointment (no PIN match) whose phone is in the tenant's erasure ledger raises an
// `erased_patient` attention item and creates no Contact, booking or link; in the same poll an appointment with a phone
// nobody erased arrives normally (so the poll really ran: the test cannot pass by seeing nothing).
// And (M12-02f) without the key: the worker's own poll leaves the new patient out and says so; the next poll with the key takes
// them in. And the API, as `composeApi` builds it: without the key the list of bookings of a Location kept in Unite says that new
// ones may be missing (`new_bookings_held`), and only then. Only Unite is simulated: a local HTTP server in front of the
// simulator, because the worker has no fetch hook for Unite. Synthetic data only; no live endpoint.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { fingerprintKeys, isErasedValue, recordErasure } from '../src/platform/retention/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { type UniteAppointment, UniteSimulator } from '../src/platform/unite/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions, makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { fakeUnite } from './support/fake-unite.ts';

const ROOT_KEY = Buffer.alloc(32, 11);
const ERASED_PHONE = '+971500009101';
const OTHER_PHONE = '+971500009102';
const MIN = 60_000;
const clock = new TestClock('2026-06-02T06:00:00Z'); // 10:00 on 2 June in Dubai

let t: TestDb;
let server: Server;
let worker: Runtime;
/** the same worker, started without the erasure key */
let keyless: Runtime;
const keylessLogs: string[] = [];
const sim = new UniteSimulator();
let config: Config;
let tenantId = '';
let locationId = '';

const appt = (id: string, phone: string, over: Partial<UniteAppointment> = {}): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: `P-${id}`,
  PatientName: `Patient ${id}`,
  PatientMobile: phone,
  StartTime: '2026-06-02 11:00',
  EndTime: '2026-06-02 11:30',
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  // Unite: the simulator behind the fake's wire format, served over a local socket for the worker's real fetch
  const fake = fakeUnite(sim);
  sim.seedClinics([{ ClinicId: 'C-1', Name: 'Clinic One' }]);
  sim.seedDoctors([{ DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr One' }]);
  sim.seed('C-1', [
    appt('Wired-Erased', ERASED_PHONE, { PatientName: 'Returning Erased' }),
    appt('Wired-Control', OTHER_PHONE, {
      PatientName: 'Returning Control',
      StartTime: '2026-06-02 12:00',
      EndTime: '2026-06-02 12:30',
    }),
  ]);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const r = await fake.fetch(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers: req.headers as Record<string, string>,
        ...(body ? { body } : {}),
      });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const unite = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // the worker, exactly as worker.ts builds it, with the erasure root key and the Unite host in its configuration
  config = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_ERASURE_FINGERPRINT_KEY: ROOT_KEY.toString('base64'),
    UNITE_SANDBOX_URL: unite,
  } as NodeJS.ProcessEnv);
  expect(config.retention.fingerprintRootKey).toBeDefined(); // the fixture: the key really is configured
  const secrets = new InMemorySecretStore();
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  worker = composeWorkerRuntime({ config, db: t.db, clock, logger, secrets });
  keyless = composeWorkerRuntime({
    config: { ...config, retention: { ...config.retention, fingerprintRootKey: undefined } },
    db: t.db,
    clock,
    logger: createLogger({ clock, destination: { write: (l: string) => keylessLogs.push(l) > 0 } as never }),
    secrets,
  });

  const A = await makeTenant(t.db, 'Unite Wiring', 'AE');
  tenantId = A.tenantId;
  locationId = A.locationIds[0] as string;
  const ref = await secrets.put(
    tenantId,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  await t.db.withTenant(tenantId, async (tx) => {
    const c = {
      tx,
      clock,
      registry: worker.registry,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
      origin: 'user' as const,
    };
    const conn = await createConnection(c, { name: 'Wiring', environment: 'sandbox', credentialRef: ref });
    await bindLocation(c, conn.id, { locationId, externalClinicId: 'C-1' });
    // a person erased earlier: the ledger holds the fingerprint of this phone (derived from the same root key)
    await recordErasure({ tx, clock, actor: c.actor }, fingerprintKeys(ROOT_KEY), {
      entityType: 'contact',
      recordId: uuidv7(),
      phones: [ERASED_PHONE],
    });
  });
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await t?.dispose();
});

const count = (table: string, where = sql`true`) =>
  t.db.withTenant(tenantId, async ({ db }) =>
    Number(
      (await sql<{ n: number }>`select count(*)::int as n from ${sql.raw(table)} where ${where}`.execute(db))
        .rows[0]?.n,
    ),
  );

/** twenty minutes of the worker's own polls */
async function polls(of: Runtime): Promise<void> {
  const pools = (['a', 'b'] as const).map(
    (pool) => new WorkerPool(t.db, of.registry, clock, { pool, workerId: `wired-${pool}`, concurrency: 1 }),
  );
  for (let step = 0; step < 4; step++) {
    clock.advance(5 * MIN);
    for (let i = 0; i < 400; i++) {
      let ran = 0;
      for (const p of pools) ran += (await p.runOnce()).length;
      if (ran === 0) break;
    }
  }
}

describe('the worker composition wires the erasure key to the Unite sync', () => {
  it('a poll run by the registered kind raises erased_patient for an erased phone and creates no Contact, while another phone arrives', async () => {
    // the fixture: the ledger answers for this phone in this tenant and not for the other (a red below is the wiring's)
    const keys = fingerprintKeys(ROOT_KEY);
    expect(await t.db.withTenant(tenantId, (tx) => isErasedValue(tx, keys, 'phone', ERASED_PHONE))).toBe(
      true,
    );
    expect(await t.db.withTenant(tenantId, (tx) => isErasedValue(tx, keys, 'phone', OTHER_PHONE))).toBe(
      false,
    );

    await polls(worker);

    // the poll really ran through the worker's kind: the appointment with a phone nobody erased arrived as data
    expect(await count('platform.booking_external_link', sql`appointment_id = 'Wired-Control'`)).toBe(1);
    expect(await count('contact.contact', sql`name = 'Returning Control' and status = 'active'`)).toBe(1);
    // the erased phone: held for a person, nothing created
    const items = await t.db.withTenant(
      tenantId,
      async ({ db }) =>
        (
          await sql<{ kind: string; appointment_id: string }>`
          select kind, appointment_id from platform.sync_attention_item order by created_at`.execute(db)
        ).rows,
    );
    expect(items.filter((i) => i.kind === 'erased_patient').map((i) => i.appointment_id)).toEqual([
      'Wired-Erased',
    ]);
    expect(await count('contact.contact', sql`name = 'Returning Erased'`)).toBe(0);
    expect(await count('contact.external_ref', sql`value = 'P-Wired-Erased'`)).toBe(0);
    expect(await count('contact.contact_point', sql`value = ${ERASED_PHONE}`)).toBe(0);
    expect(await count('platform.booking_external_link', sql`appointment_id = 'Wired-Erased'`)).toBe(0);
  }, 120_000);

  it('without the key the real poll leaves a new patient out, every time, and says so; the next poll with the key takes them in', async () => {
    const said = () =>
      keylessLogs.flatMap((l) => (l.includes('unite.held_without_erasure_key') ? [JSON.parse(l)] : []));
    await polls(worker); // the first load, when this test runs alone
    // the visit of the erased person has no link, so it is asked about at every poll: what is left out before the new one comes
    await polls(keyless);
    const before = said();
    expect(before.length).toBeGreaterThan(0);
    sim.seed('C-1', [
      appt('Wired-New', '+971500009103', {
        PatientName: 'Returning New',
        StartTime: '2026-06-02 14:00',
        EndTime: '2026-06-02 14:30',
      }),
    ]);
    const arrived = async () => [
      await count('contact.contact', sql`name = 'Returning New' and status = 'active'`),
      await count('platform.booking_external_link', sql`appointment_id = 'Wired-New'`),
    ];
    const items = await count('platform.sync_attention_item');
    await polls(keyless);
    expect(await arrived()).toEqual([0, 0]);
    expect(await count('platform.sync_attention_item')).toBe(items);
    const after = said().slice(before.length);
    expect(after.length).toBeGreaterThan(1);
    for (const line of after)
      expect(line).toMatchObject({ reason_code: 'fingerprint_key_missing', count: before[0].count + 1 });
    expect(keylessLogs.join()).not.toMatch(/Returning New|971500009103/);

    await polls(worker);
    expect(await arrived()).toEqual([1, 1]);
  }, 120_000);
});

describe('the API composition says when new bookings may be missing', () => {
  type Page = { data: unknown[]; next_cursor: string | null; new_bookings_held?: boolean };
  const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
    components: { schemas: Record<string, Record<string, unknown>> };
  };
  const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
  const fits = addFormats(new Ajv2020({ strict: false })).compile({
    ...spec.components.schemas.BookingPage,
    components: spec.components,
  });

  it('only without the key, at a Location kept in Unite, after an erasure', async () => {
    const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
    /** a signed-in member; with `at` the permission is for that Location only */
    const member = async (tenant: string, at?: string): Promise<string> => {
      const identityId = uuidv7();
      await t.db.withPlatform((tx) =>
        tx.db
          .insertInto('iam.identity')
          .values({
            id: identityId,
            issuer: 'https://id.test.invalid/realms/crm',
            subject: `s-${identityId}`,
          })
          .execute(),
      );
      const { id } = await t.db.withTenant(tenant, (tx) =>
        tx.db
          .insertInto('iam.membership')
          .values({ identity_id: identityId })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      const perms = ['bookings.view'];
      const cookie = await makeSession(t.db, tenant, id, clock.now(), at ? [] : perms);
      if (at) await grantPermissions(t.db, tenant, { kind: 'membership', id }, perms, at);
      return cookie;
    };
    // a second Location with its own calendar, and a second business on Unite that erased nobody
    const own = await t.db.withTenant(tenantId, async ({ db }) =>
      db
        .insertInto('platform.location')
        .values({
          name: 'Own calendar',
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const B = await makeTenant(t.db, 'Unite Nobody Erased', 'AE');
    const locationB = B.locationIds[0] as string;
    await t.db.withTenant(B.tenantId, async (tx) => {
      const c = { tx, clock, registry: worker.registry, actor, origin: 'user' as const };
      const conn = await createConnection(c, {
        name: 'Nobody erased',
        environment: 'sandbox',
        credentialRef: 'none',
      });
      await bindLocation(c, conn.id, { locationId: locationB, externalClinicId: 'C-2' });
    });
    const staff = await member(tenantId);
    const elsewhere = await member(tenantId, own.id);
    const staffB = await member(B.tenantId);

    const logger = createLogger({ clock, destination: { write: () => true } as never });
    const log = logger.with({ tenantId: 'platform', correlationId: 'test' });
    const api = (fingerprintRootKey: Config['retention']['fingerprintRootKey']) =>
      composeApi({
        db: t.db,
        config: {
          ...config,
          http: { ...config.http, port: 0 },
          retention: { ...config.retention, fingerprintRootKey },
        },
        log,
        logger,
        clock,
      });
    const withKey = api(config.retention.fingerprintRootKey);
    const without = api(undefined);
    try {
      const keyed = `http://127.0.0.1:${await withKey.server.listen()}`;
      const bare = `http://127.0.0.1:${await without.server.listen()}`;
      const ask = async (base: string, cookie: string, locationId?: string, day = '2026-06-02') => {
        const q = new URLSearchParams({
          from: `${day}T00:00:00+04:00`,
          to: `${day}T23:59:00+04:00`,
          ...(locationId ? { location_id: locationId } : {}),
        });
        const res = await fetch(`${base}/v1/bookings?${q}`, withSession(cookie));
        return { status: res.status, body: (await res.json()) as Page };
      };

      const held = await ask(bare, staff, locationId);
      expect(held.status).toBe(200);
      expect(held.body.new_bookings_held).toBe(true);
      expect(fits(held.body), JSON.stringify(fits.errors)).toBe(true);
      const emptyDay = await ask(bare, staff, locationId, '2026-06-20');
      expect(emptyDay.body).toEqual({ data: [], next_cursor: null, new_bookings_held: true });

      for (const [what, answer] of [
        ['with the key', await ask(keyed, staff, locationId)],
        ['no Location asked for', await ask(bare, staff)],
        ['its own calendar', await ask(bare, staff, own.id)],
        ['nobody erased', await ask(bare, staffB, locationB)],
      ] as const) {
        expect(answer.status, what).toBe(200);
        expect(answer.body, what).not.toHaveProperty('new_bookings_held');
      }

      // somebody who may not see the Location learns nothing of it, and not that the key is missing
      const refused = await ask(bare, elsewhere, locationId);
      expect(refused.status).toBe(404);
      expect(JSON.stringify(refused.body)).not.toContain('held');
      expect((await ask(bare, elsewhere, own.id)).status).toBe(200); // the fixture: they may see the other one
    } finally {
      await withKey.server.shutdown();
      await without.server.shutdown();
    }
  }, 120_000);
});
