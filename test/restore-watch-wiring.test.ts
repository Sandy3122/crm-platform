// M12-02c, part 2: two wires that other tests build by hand, so a lost line in a composition root would fail none of them.
//  * a visit first found by a quiet Unite poll gets its reminder only when the root hands `remindNew` to the Unite kinds;
//  * a Location without a working Unite connection is alerted only when the worker process asks for it by itself.
// Real PostgreSQL, the real roots and a real worker process. Synthetic data only.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { UniteKindOptions } from '../src/modules/integration/unite-kinds.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const handed = vi.hoisted(() => [] as unknown[]);
vi.mock('../src/modules/integration/index.ts', async (original) => {
  const real = await original<typeof import('../src/modules/integration/index.ts')>();
  return {
    ...real,
    registerUniteKinds: (...a: Parameters<typeof real.registerUniteKinds>) => {
      handed.push(a[1]);
      return real.registerUniteKinds(...a);
    },
  };
});
const { composeRuntime } = await import('../src/app/compose.ts');
const { composeWorkerRuntime } = await import('../src/app/worker.ts');

const HOUR = 3_600_000;
let t: TestDb;
let dir: string;
beforeAll(async () => {
  t = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-wiring-'));
}, 60_000);
afterAll(async () => {
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('the reminders of visits a quiet poll finds', () => {
  const clock = new TestClock('2032-05-02T08:00:00Z');
  const roots = {
    composeRuntime: () => composeRuntime(t.db, clock),
    composeWorkerRuntime: () =>
      composeWorkerRuntime({
        config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv),
        db: t.db,
        clock,
        logger: createLogger({ clock, destination: { write: () => true } as never }),
        secrets: new LocalFileSecretStore(dir, { NODE_ENV: 'test' }),
      }),
  };
  it.each(['composeRuntime', 'composeWorkerRuntime'] as const)(
    '%s hands them to the Unite kinds',
    async (name) => {
      handed.length = 0;
      roots[name]();
      expect(handed).toHaveLength(1);
      const { remindNew } = handed[0] as UniteKindOptions;
      if (!remindNew) throw new Error('the reminders of new visits are not handed over');
      const { tenantId } = await makeTenant(t.db, `Reminder wiring ${name}`);
      const answer = await t.db.withTenant(tenantId, (tx) => remindNew(tx, [uuidv7()], uuidv7()));
      expect(answer).toEqual(new Set());
    },
  );
});

describe('a Location that waits for its first read and has no Unite connection', () => {
  it('is alerted by the worker process itself, once', async () => {
    const { tenantId, locationIds } = await makeTenant(t.db, 'Quiet wiring', 'AE');
    const locationId = locationIds[0] as string;
    const root = await t.raw('postgres');
    const now = Date.now();
    // as a restore leaves it: one load that wrote a visit from Unite here, no proof since, first seen quiet 25 hours ago
    const fact = (action: string, type: string, id: string, data: object) =>
      root.query(
        `insert into platform.audit_log (tenant_id, actor_type, action, entity_type, entity_id, correlation_id, data)
         values ($1, 'system', $2, $3, $4, $5, $6)`,
        [tenantId, action, type, id, uuidv7(), data],
      );
    const tenant = await root.query('select mode_changes from platform.tenant where id = $1', [tenantId]);
    const at = { restores: 1, mode_changes: tenant.rows[0].mode_changes as number };
    await fact('tenant.restore_started', 'tenant', tenantId, at);
    await fact('unite.restore_loaded', 'location', locationId, {
      ...at,
      tenant: tenantId,
      loaded_at: new Date(now - 26 * HOUR).toISOString(),
    });
    await fact('unite.restore_quiet', 'location', locationId, {
      ...at,
      tenant: tenantId,
      result: 'seen',
      since: new Date(now - 25 * HOUR).toISOString(),
    });
    const booking = uuidv7();
    await root.query('set session_replication_role = replica'); // its service and its connection do not matter here
    await root.query(
      `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity)
       values ($1, $2, $3, $4, $5, $6, 1)`,
      [tenantId, booking, locationId, uuidv7(), new Date(now + 48 * HOUR), new Date(now + 49 * HOUR)],
    );
    await root.query(
      `insert into platform.booking_external_link
         (tenant_id, booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
       values ($1, $2, $3, 'CL-1', 'appt-1', '2032-01-01 10:00', '2032-01-01 10:30', 'AAC', 'fp-1')`,
      [tenantId, booking, uuidv7()],
    );
    await root.query('set session_replication_role = origin');

    const key = () => randomBytes(32).toString('base64');
    let output = '';
    const child = spawn(process.execPath, ['src/app/worker.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_IDENTITY_HMAC_KEY: key(),
        CRM_IDENTITY_ENCRYPTION_KEY: key(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [child.stdout, child.stderr])
      s.on('data', (d) => {
        output += String(d);
      });
    const exited = new Promise((res) => child.once('exit', res));
    const alerts = () => output.split('\n').filter((l) => l.includes('unite.quiet_after_restore'));
    try {
      for (let i = 0; i < 60 && alerts().length === 0; i++) await sleep(500);
      expect(alerts(), output.slice(-1500)).toHaveLength(1);
      expect(alerts()[0]).toContain(locationId);
    } finally {
      child.kill('SIGTERM');
      if ((await Promise.race([exited, sleep(8000).then(() => 'late')])) === 'late') {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }, 60_000);
});
