// M12-02e: the operator command itself, as a process: arguments, keys from standard input that never come back out, dry run,
// exit codes. It never reaches a provider here: the process has no public address and no Meta app, and Unite is never called by
// this command. What each step does is tested in move-connections.test.ts.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnection } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import { systemClock as clock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { claimMoveTarget, markMovedOut, moveMarkOf } from '../src/platform/tenancy/moved-out.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1205' };
const KEY = 'SYNTHETIC-KEY-that-must-not-show';
let t: TestDb;
let dir: string;
let from: string;
let to: string;
let connectionId: string;

const run = (args: string[], input?: string) =>
  new Promise<{ code: number; out: string }>((done) => {
    const p = spawn(process.execPath, ['tools/ops/move-connections.ts', ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_DEV_SECRETS_DIR: dir,
      },
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => done({ code: code ?? -1, out }));
    p.stdin.on('error', () => undefined);
    p.stdin.end(input ?? '');
  });
const who = () => ['--from', from, '--to', to, '--operator', OPS.operator, '--ticket', OPS.ticket];

beforeAll(async () => {
  t = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), 'crm-move-connections-cli-'));
  const runtime = buildRuntime(clock);
  const { registry } = runtime;
  registerUniteKinds(registry, {
    clock,
    bus: runtime.bus,
    hosts: { sandboxUrl: undefined, productionUrl: undefined },
  });
  from = (await makeTenant(t.db, 'Command source', 'AE')).tenantId;
  to = (await makeTenant(t.db, 'Command target', 'AE')).tenantId;
  connectionId = await t.db.withTenant(
    from,
    async (tx) =>
      (
        await createConnection(
          {
            tx,
            clock,
            registry,
            actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
            origin: 'user',
          },
          { name: 'Unite', environment: 'sandbox', credentialRef: 'synthetic-ref' },
        )
      ).id,
  );
  const root = await t.raw('postgres');
  for (const tenantId of [from, to])
    await startMaintenance(t.db, { tenantId, reason: 'move', ...OPS, clock, registry });
  // as a finished move leaves the two: the loaded service of the connection, the mark and the end of the load
  await root.query(
    `insert into platform.booking_service (tenant_id, id, name, duration_minutes, group_capacity)
     select $1, s.id, s.name, s.duration_minutes, s.group_capacity
       from platform.booking_service s join platform.unite_connection c on c.fallback_service_id = s.id and c.tenant_id = s.tenant_id
      where c.id = $2`,
    [to, connectionId],
  );
  const i = { ...OPS, clock, correlationId: uuidv7() };
  await claimMoveTarget(t.db, { ...i, tenantId: to, otherTenantId: from });
  const changes = (await moveMarkOf(t.db, to))?.modeChanges as number;
  await markMovedOut(t.db, { ...i, tenantId: from, otherTenantId: to, targetChanges: changes });
  await root.query('update platform.tenant set move_loaded_at = $1 where id = $2', [clock.now(), to]);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe('move-connections, as an operator runs it', () => {
  it('refuses unclear arguments and input without repeating a key; a dry run writes nothing; stores the Unite keys and says they were not checked; exit codes', async () => {
    const good = JSON.stringify({ unite: [{ id: connectionId, app_id: 'app', app_key: KEY }] });
    const refused = [
      await run([]),
      await run(['connect-unite', '--from', from, '--to', to]),
      await run(['confirm-gap', ...who(), '--keys'], good),
      await run(['prepare-keys', ...who(), KEY]),
      await run(['prepare-keys', ...who(), `--${KEY}`]),
      await run(['connect-unite', ...who(), '--keys', '--confirm'], `{"unite": [${KEY}`),
      await run(['connect-unite', ...who(), '--keys', '--confirm'], `{"${KEY}": 1}`),
      await run(
        ['connect-unite', ...who(), '--keys', '--confirm'],
        JSON.stringify({ unite: [{ id: connectionId, app_id: 'app', app_key: `${KEY} ` }] }),
      ),
      await run(['confirm-gap', ...who(), '--confirm']),
    ];
    for (const r of refused) expect(r.code, r.out).toBe(2);
    expect(refused.at(-1)?.out).toContain('Refused (nothing_released)');

    const dry = await run(['connect-unite', ...who(), '--keys'], good);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain('Dry run');
    expect(readdirSync(dir)).toEqual([]);
    const missing = await run(['connect-unite', ...who(), '--confirm']);
    expect(missing.code, missing.out).toBe(3);
    const done = await run(['connect-unite', ...who(), '--keys', '--confirm'], good);
    expect(done.code, done.out).toBe(0);
    expect(done.out).toContain('NOT checked');
    expect(readdirSync(dir).length).toBeGreaterThan(0);
    const again = await run(['connect-unite', ...who(), '--confirm']);
    expect(again.code, again.out).toBe(0);
    for (const r of [...refused, dry, missing, done, again]) expect(r.out).not.toContain(KEY);
  }, 120_000);
});
