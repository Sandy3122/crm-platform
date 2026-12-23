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
import { connectRoute, disconnectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { firstSweep } from '../src/platform/leadads/first-sweep.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { GAP_ENDED, GAP_STARTED, recordGap } from '../src/platform/tenancy/connection-gap.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { claimMoveTarget, markMovedOut, moveMarkOf } from '../src/platform/tenancy/moved-out.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { remindersDone } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1205' };
const KEY = 'SYNTHETIC-KEY-that-must-not-show';
let t: TestDb;
let dir: string;
let from: string;
let to: string;
let connectionId: string;

const run = (args: string[], input?: string, tool = 'move-connections') =>
  new Promise<{ code: number; out: string }>((done) => {
    const p = spawn(process.execPath, [`tools/ops/${tool}.ts`, ...args], {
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
      await run(['release-connections', ...who(), '--leave', connectionId]), // there it is --give-up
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

  it('prints the gap with its start and end; the opening names the leads that do not come, by its own 48 hours, and is refused until the gap is confirmed', async () => {
    const now = clock.now().getTime();
    const at = (hours: number) => new Date(now + hours * 3_600_000);
    const pageId = '1770099';
    const page = async (tenantId: string, status: 'active' | 'removed') =>
      t.db.withConnector(tenantId, async (tx) => {
        const routeId = await connectRoute(tx, 'meta_leadgen', pageId);
        const c = await tx.db
          .insertInto('inbound.meta_page_connection')
          .values({
            route_id: routeId,
            page_id: pageId,
            page_name: 'Synthetic Page',
            secret_ref: `synthetic-${status}`,
            connected_at: at(-90),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (status === 'removed') {
          await disconnectRoute(tx, routeId, clock);
          await tx.db
            .updateTable('inbound.meta_page_connection')
            .set({ status, removed_at: clock.now() })
            .where('id', '=', c.id)
            .execute();
        }
        return { id: c.id, routeId };
      });
    const old = await page(from, 'removed');
    const live = await page(to, 'active');
    // received by the old clinic, never processed: one is young, one was made 50 hours ago and arrived late, one is a week old
    const lead = (madeAt: Date, receivedAt: Date) =>
      t.db.withTenant(from, (tx) =>
        storeInboxEntry(tx, {
          routeId: old.routeId,
          system: 'meta_leadgen',
          vendorEventId: uuidv7(),
          eventType: 'leadgen',
          payload: { created_time: Math.floor(madeAt.getTime() / 1000) },
          receivedAt,
        }),
      );
    const young = await lead(at(-5), at(-5));
    const late = await lead(at(-50), at(-40));
    const week = await lead(at(-170), at(-170));
    const opening = ['end-maintenance', '--tenant', to, '--reason', 'move', '--operator', OPS.operator];
    const open = (...more: string[]) =>
      run([...opening, '--ticket', OPS.ticket, ...more], undefined, 'tenant-lifecycle');

    const early = await open('--confirm');
    expect(early.code, early.out).toBe(2);
    expect(early.out).toContain('Refused (connections_not_released)');
    const fact = (
      action: Parameters<typeof recordGap>[1],
      when: Date,
      data: Parameters<typeof recordGap>[3],
    ) =>
      t.db.withTenant(to, (tx) =>
        recordGap(tx, action, { ...OPS, source: from, at: when, correlationId: uuidv7() }, data),
      );
    await fact(GAP_STARTED, at(-3), { whatsapp: [], pages: [old.id], paused: [], left: [] });
    expect((await open()).out).toContain('Refused (connection_gap_open)');
    await fact(GAP_ENDED, at(-2), { n_released: 1 });
    const confirmed = await run(['confirm-gap', ...who(), '--confirm']);
    expect(confirmed.code, confirmed.out).toBe(0);
    expect(confirmed.out).toContain(`gap: ${at(-3).toISOString()} to ${at(-2).toISOString()}`);
    expect(confirmed.out).toContain(`Open the new tenant before ${at(45).toISOString()}`);

    // the reminders come after the gap and before the entries (M12-02c)
    expect((await open()).out).toContain('Refused (reminders_not_set_up)');
    await remindersDone(t.db, clock, to);

    const wrong = uuidv7();
    const mistyped = await open('--accept-left-behind', wrong);
    expect(mistyped.code, mistyped.out).toBe(0);
    expect(mistyped.out).toContain(`WARNING: ${wrong} matches nothing`);
    const refused = await open('--confirm');
    expect(refused.code, refused.out).toBe(2);
    expect(refused.out).toContain('Refused (entries_left_behind)');
    expect((await open()).out).toContain('is refused (entries_left_behind) until you add');
    for (const r of [refused, await open(), await open('--accept-entries-left-behind', '--confirm')]) {
      expect(r.out).toContain('2 by hand, 1 come by themselves, 0 to check');
      // each lead once, with what happens to it
      for (const [id, next] of [
        [late.id, 'BY HAND'],
        [week.id, 'BY HAND'],
        [young.id, 'COMES BY ITSELF'],
      ] as const) {
        const lines = r.out.split('\n').filter((l) => l.includes(id));
        expect(lines, r.out).toHaveLength(1);
        expect(lines[0]).toContain(next);
      }
    }
    expect((await moveMarkOf(t.db, to))?.mode).toBe('normal');

    // an hour later (M12-02c): not yet, and after the first sweep the one that should have come and did not
    const check = (tenant: string) =>
      run(['check-leads', '--tenant', tenant, ...who().slice(4)], undefined, 'restore-tenant');
    const soon = await check(to);
    expect(soon.code, soon.out).toBe(0);
    expect(soon.out).toContain(`Page ${pageId}: NOT YET`);
    await t.db.withTenant(to, async (tx) => {
      const opening = await firstSweep.openingOf(tx, live.routeId);
      await firstSweep.succeeded(tx, live.routeId, opening as Date, uuidv7());
    });
    const after = await check(to);
    expect(after.code, after.out).toBe(0);
    expect(after.out).toContain(`  ${young.id}  received`);
    expect(after.out).not.toContain(late.id);
    expect((await check(from)).out).toContain('never opened as the new tenant of a move');
    // its record of the opening names a clinic that was never moved here: that clinic is not read
    const stranger = (await makeTenant(t.db, 'Command stranger', 'AE')).tenantId;
    await (await t.raw('postgres')).query(
      `insert into platform.audit_log (tenant_id, actor_type, action, entity_type, entity_id, correlation_id, data)
       values ($1, 'operator', 'tenant.move_target_opening', 'tenant', $1, $2, $3)`,
      [to, uuidv7(), { at: new Date(Date.now() + 60_000).toISOString(), other_tenant: stranger }],
    );
    const other = await check(to);
    expect(other.code, other.out).toBe(2);
    expect(other.out).toContain('Refused (not_the_source)');
  }, 120_000);
});
