// M16-12a part 2b: the emergency stop by configuration, `CRM_AD_RESULTS_STOPPED` (a list of platforms) through src/platform/config. It
// covers every business of the process the moment the process starts: an old one, one created after the start, one moved in (restored
// and switched on again by a person), and one that was in maintenance when the stop came. The worker is the real one
// (`composeWorkerRuntime`), its sender runs against the simulated platform; the rows are the evidence (accepted, or waiting with no
// attempt used).
// Not covered: the check right before the call (it has no hook from outside), the value in production (a runbook act of operations).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { wakeAdResultSender } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import {
  business,
  connect,
  HOUR,
  MINUTE,
  maintenance,
  mode,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2034-01-09T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const runtimeWith = (stopped: string | undefined): WorkRegistry =>
  composeWorkerRuntime({
    config: loadConfig({
      ...process.env,
      CRM_HTTP_PORT: '0',
      ...(stopped === undefined ? {} : { CRM_AD_RESULTS_STOPPED: stopped }),
    }),
    db: t.db,
    clock,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
  }).registry;

/** the sender pool of a worker started with this registry, driven for a few simulated minutes */
async function drive(registry: WorkRegistry, minutes = 8): Promise<void> {
  const pool = new WorkerPool(t.db, registry, clock, {
    pool: 'c',
    workerId: `stop-${Math.random()}`,
    concurrency: 4,
  });
  for (let i = 0; i < minutes * 2; i++) {
    await pool.runOnce();
    clock.advance(30_000);
  }
  await pool.stop();
}
/** what the operator's restart does: the hourly check and every wake put the sender back on the queue */
const wake = async (xs: { w: { tn: { tenantId: string } } }[], platform: 'meta' | 'google' = 'meta') => {
  for (const x of xs)
    await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      wakeAdResultSender(tx, r.reg, clock, platform, clock.now()),
    );
};
const untouched = async (rowId: string, who = 'row') =>
  expect(await rowOf(r, rowId), who).toMatchObject({
    state: 'waiting',
    attempts: 0,
    first_attempt_at: null,
    last_attempt_at: null,
  });

describe('CRM_AD_RESULTS_STOPPED', () => {
  it('the list is read as platforms: "meta,google" is fine, a name that is no platform stops the process from starting', () => {
    expect(() => loadConfig({ ...process.env, CRM_AD_RESULTS_STOPPED: 'meta,google' })).not.toThrow();
    expect(() => loadConfig({ ...process.env, CRM_AD_RESULTS_STOPPED: 'tiktok' })).toThrow();
  });

  it('control: without the value the business sends', async () => {
    const x = await ready(r, 'cfg-control');
    await connect(r, x.w, 'meta');
    await drive(runtimeWith(undefined));
    expect((await rowOf(r, x.rowId)).state).toBe('accepted');
  });

  it('stopped for meta: an old business, a business made after the start, a business moved in and one that was in maintenance all send nothing', async () => {
    const stopped = runtimeWith('meta');
    // every business is made first and connected last: a helper that settles the rig's own sender would send before the stop is tried
    const old = await ready(r, 'cfg-old');
    // made after the process started
    const fresh = await ready(r, 'cfg-new');
    // moved in: restored, switched off by the restore, switched on again by a person, with its own connection
    const moved = await business(r, 'cfg-moved');
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      moved.tn.tenantId,
      clock.now(),
    ]);
    clock.advance(2 * MINUTE);
    await mode(r, moved, 'meta', 'live');
    clock.advance(MINUTE);
    const carried = await ready(r, 'cfg-moved', { w: moved });
    // in maintenance when the stop came, and when it ends
    const held = await ready(r, 'cfg-maint');
    for (const w of [old.w, fresh.w, moved, held.w]) await connect(r, w, 'meta');
    await maintenance(r, held.w, true);
    await drive(stopped);
    const named = { old, fresh, moved: carried, maintenance: held };
    for (const [who, x] of Object.entries(named)) await untouched(x.rowId, `${who}, first drive`);
    await maintenance(r, held.w, false);
    await drive(stopped);
    for (const [who, x] of Object.entries(named)) await untouched(x.rowId, `${who}, after the maintenance`);
    // a worker without the value sends them all: the stop is the value, nothing else
    await wake([old, fresh, carried, held]);
    await drive(runtimeWith(undefined), 12);
    for (const x of [old, fresh, carried, held]) expect((await rowOf(r, x.rowId)).state).toBe('accepted');
  });

  it('only the listed platform: a stop for google does not stop meta, a stop for meta does not stop google', async () => {
    const m = await ready(r, 'cfg-meta');
    const g = await ready(r, 'cfg-google', { kind: 'google' });
    await connect(r, m.w, 'meta');
    await connect(r, g.w, 'google');
    await drive(runtimeWith('google'));
    expect((await rowOf(r, m.rowId)).state).toBe('accepted');
    await untouched(g.rowId);
    await drive(runtimeWith('meta'));
    await untouched(g.rowId);
    await wake([g], 'google');
    await drive(runtimeWith(''), 12);
    expect((await rowOf(r, g.rowId)).state).toBe('accepted');
    void HOUR;
  });
});
