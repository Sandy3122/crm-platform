// M12-02b: the operator command itself, as a process, from its arguments to its exit code: `read-unite` with --confirm against
// the simulator behind a local HTTP server, then `unite-changes`. What the read does is tested in restore-unite-read.test.ts.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import { systemClock as clock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { beginRestoreRun } from '../src/platform/tenancy/restore-marker.ts';
import { UniteSimulator } from '../src/platform/unite/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { fakeUnite } from './support/fake-unite.ts';
import { remindersDone } from './support/move.ts';

const OPS = ['--operator', 'ops.handle', '--ticket', 'OPS-1203'];
const sim = new UniteSimulator();
const fake = fakeUnite(sim);
const runtime = buildRuntime(clock);
const { registry } = runtime;
registerUniteKinds(registry, {
  clock,
  bus: runtime.bus,
  hosts: { sandboxUrl: undefined, productionUrl: undefined },
});
let t: TestDb;
let server: Server;
let dir: string;
let tenantId: string;
let locationId: string;

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(
      process.execPath,
      ['tools/ops/restore-tenant.ts', ...args],
      {
        timeout: 90_000,
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'test',
          CRM_DB_HOST: t.config.host,
          CRM_DB_PORT: String(t.config.port),
          CRM_DB_NAME: t.name,
          CRM_DB_PASSWORD: DB_PASSWORD,
          CRM_DEV_SECRETS_DIR: dir,
          CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
          UNITE_SANDBOX_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          ...env,
        },
      },
      (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: `${stdout}\n${stderr}` }),
    ),
  );

beforeAll(async () => {
  t = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), 'crm-unite-cli-test-'));
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await fake.fetch(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? 'GET',
      headers: req.headers as Record<string, string>,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
    });
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
  });
  await new Promise<void>((up) => server.listen(0, '127.0.0.1', up));

  ({ tenantId } = await makeTenant(t.db, 'Unite command', 'AE'));
  const ref = await new LocalFileSecretStore(dir, { NODE_ENV: 'test' }).put(
    tenantId,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  sim.seedClinics([{ ClinicId: '101', Name: 'Clinic U' }]);
  sim.seedDoctors([{ DoctorId: '11', ClinicId: '101', Name: 'Dr U' }]);
  await t.db.withTenant(tenantId, async (tx: TenantTx) => {
    const ctx = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
      origin: 'user' as const,
    };
    locationId = (await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow()).id;
    const conn = await createConnection(ctx, {
      name: 'Unite',
      environment: 'sandbox',
      credentialRef: ref,
    });
    await bindLocation(ctx, conn.id, { locationId, externalClinicId: '101' });
  });
  const at = new Date(Date.now() + 52 * 3_600_000).toISOString().slice(0, 10);
  sim.seed('101', [
    {
      AppointmentId: '800001',
      ClinicId: '101',
      DoctorId: '11',
      PatientPIN: '9800001',
      PatientName: 'Synthetic Quillfeather',
      PatientMobile: '+971500009999',
      StartTime: `${at} 10:00`,
      EndTime: `${at} 10:30`,
      StatusCode: 'AAC',
      VisitType: 'Check-up',
    },
  ]);
}, 90_000);
afterAll(async () => {
  await new Promise((down) => server?.close(down));
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const bookings = async () =>
  (await t.db.withTenant(tenantId, (tx) => tx.db.selectFrom('platform.booking').selectAll().execute())) as {
    id: string;
    status: string;
  }[];
const command = () => ({
  tenantId,
  reason: 'restore',
  clock,
  registry,
  operator: 'ops.handle',
  ticket: 'OPS-1203',
});

describe('restore-tenant read-unite, as an operator runs it', () => {
  it('refuses unclear arguments and a clinic that is open; reads, corrects and lists with --confirm; exit code 3 with what happens next when a Location is not done; the output names nobody', async () => {
    const read = ['read-unite', '--tenant', tenantId, ...OPS];
    expect((await run(['read-unite', ...OPS])).code).toBe(2);
    expect((await run(['read-unite', '--tenant', tenantId])).code).toBe(2);
    const live = await run([...read, '--confirm']);
    expect(live).toMatchObject({ code: 2, out: expect.stringContaining('Refused (not_in_maintenance)') });
    expect(fake.calls).toEqual([]);
    await startMaintenance(t.db, command());

    const give = ['abandon-restore', '--tenant', tenantId, ...OPS];
    expect((await run(give)).code).toBe(2);
    const runId = uuidv7();
    await t.db.withTenant(tenantId, (tx) =>
      beginRestoreRun(tx, { runId, exportId: uuidv7(), sourceTenantId: tenantId }),
    );
    const stopped = await run([...read, '--confirm']);
    expect(stopped).toMatchObject({ code: 2, out: expect.stringContaining(`unfinished: --run ${runId}`) });
    expect((await run([...give, '--run', runId, '--confirm'])).code).toBe(0);

    const dry = await run(read);
    expect(dry.code, dry.out).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(await bookings()).toEqual([]);

    // Unite down: a host on this machine that answers nothing (M15-S2: with no host set, the sandbox has a built-in one)
    const down = await run([...read, '--confirm'], { UNITE_SANDBOX_URL: 'http://127.0.0.1:9' });
    expect(down.code, down.out).toBe(3);
    expect(down.out).toContain(
      `location ${locationId}: its first sync corrects the visits WITHOUT any message`,
    );
    expect(await bookings()).toEqual([]);

    const first = await run([...read, '--confirm']);
    expect(first.code, first.out).toBe(0);
    const [b] = await bookings();
    expect(first.out).toContain(`${b?.id}  new  now booked`);
    sim.editAppointment('800001', { StatusCode: 'CVI' });
    const second = await run([...read, '--confirm']);
    expect(second.code, second.out).toBe(0);
    expect((await bookings()).map((x) => x.status)).toEqual(['cancelled']);
    await remindersDone(t.db, clock, tenantId);
    await endMaintenance(t.db, command());

    const list = await run(['unite-changes', '--tenant', tenantId, ...OPS]);
    expect(list.code, list.out).toBe(0);
    expect(list.out).toContain(`${b?.id}  changed  now cancelled`);
    expect(list.out).toContain('PATIENT MAY NOT KNOW');
    expect(sim.writes).toEqual([]);
    for (const x of [live, dry, down, first, second, list])
      expect(x.out).not.toMatch(/Quillfeather|971500009999|test-key/);
  }, 120_000);
});
