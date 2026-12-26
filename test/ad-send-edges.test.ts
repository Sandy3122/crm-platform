// M16-12a part 2a: the edges of the sender. Real worker on real PostgreSQL 18, a simulated platform.
//   * a wake at exactly the moment a lease ends: that one turn handles the row; the sender does not loop
//   * the process limit (ProcessRate): when the minute is used up the sender comes back later; no row is touched, no attempt used,
//     no loop; when the minute has passed the rest go
//   * two rules with the same target, and a rule removed and made again: one request for the lead
//   * an imported lead makes no result and sends nothing; a business that moved out sends nothing
//   * a sender item that dies (all its tries fail): operations are told with codes only (the product's own log line, read back),
//     the hourly check wakes it again, and the result is still sent
// Not covered: the real move command (test/ad-result-lifecycle.test.ts holds the export, move and restore of the rows).
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultOps } from '../src/app/ad-results.ts';
import {
  adResultWakeOf,
  createAdRule,
  ensureAdResultSenders,
  removeAdRule,
} from '../src/modules/adresult/index.ts';
import { ProcessRate } from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { plantFault } from './support/ad-connection-rig.ts';
import {
  actx,
  business,
  connect,
  counted,
  MINUTE,
  mode,
  newLead,
  ready,
  rowOf,
  rowsOfTenant,
  type SenderRig,
  senderRig,
  settle,
  settleBounded,
  simOf,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-04-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
let limited: SenderRig;
const lines: string[] = [];
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock, { requestMs: 60_000 });
  r.opsSink = adResultOps(
    createLogger({
      clock,
      destination: new Writable({
        write(chunk, _enc, cb) {
          lines.push(String(chunk));
          cb();
        },
      }),
    }),
    new MetricsRegistry(),
  );
  limited = senderRig(t, root, clock, { rate: new ProcessRate(2) });
}, 120_000);
afterAll(async () => t?.dispose());

const sendClaims = (rig: SenderRig, tenantId: string) =>
  rig.claims.filter((c) => c.kind === 'ad_results.send' && c.tenantId === tenantId).length;

describe('a wake at exactly the moment a lease ends', () => {
  it('that one turn handles the row (no attempt time: given back; the sender is not claimed again and again)', async () => {
    const x = await ready(r, 'boundary');
    const sim = simOf(r, x.w, 'meta');
    // a row that was taken (sending) by a turn whose sender has since finished: its lease ends at `lease`
    const lease = new Date(clock.now().getTime() + 60_000);
    await root.query(
      `update adresult.ad_result set state = 'sending', turn = 1, attempts = 1, lease_until = $2 where id = $1`,
      [x.rowId, lease],
    );
    await connect(r, x.w, 'meta');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state, 'not yet').toBe('sending');
    expect(sim.controls.requests()).toBe(0);
    // the sender wakes for exactly the moment the lease ends, and the platform clock is there
    clock.set(lease);
    r.claims.length = 0;
    await tick(r, 0);
    const after = await rowOf(r, x.rowId);
    expect(after.state, 'handled at the boundary').not.toBe('sending');
    expect(sendClaims(r, x.w.tn.tenantId), 'one turn, no loop').toBeLessThanOrEqual(2);
    // and nothing keeps waking it at the same moment
    const n = sendClaims(r, x.w.tn.tenantId);
    await settle(r);
    expect(sendClaims(r, x.w.tn.tenantId)).toBe(n);
  });
});

describe('the limit of this process', () => {
  it('when the minute is used up the item comes back later: no row is touched, no attempt used, no loop; after the minute the rest go', async () => {
    const rig = limited;
    const first = await ready(rig, 'limit');
    const rows = [first];
    for (let i = 1; i < 4; i++) rows.push(await ready(rig, `limit-${i}`, { like: first }));
    const sim = simOf(rig, first.w, 'meta');
    await connect(rig, first.w, 'meta');
    rig.claims.length = 0;
    // four results, room for two in the minute; the business's own spacing (3 s) is passed between the turns
    for (let i = 0; i < 8; i++) {
      rig.clock.advance(4_000);
      expect(await settleBounded(rig, 10), 'a few turns at one moment, never a loop').toBeLessThanOrEqual(8);
    }
    expect(sim.controls.requests(), 'two in the minute').toBe(2);
    const states = await Promise.all(rows.map((x) => rowOf(rig, x.rowId)));
    const untouched = states.filter((s) => s.state === 'waiting');
    expect(untouched).toHaveLength(2);
    for (const s of untouched)
      expect(s).toMatchObject({
        attempts: 0,
        turn: 0,
        first_attempt_at: null,
        last_attempt_at: null,
        lease_until: null,
      });
    // no loop: at a fixed moment nothing is claimed again, and over the eight steps only a few turns were taken
    const n = sendClaims(rig, first.w.tn.tenantId);
    await settle(rig);
    expect(sendClaims(rig, first.w.tn.tenantId)).toBe(n);
    expect(n).toBeLessThanOrEqual(12);
    // the minute passes: the others go
    await until(
      rig,
      async () =>
        (await Promise.all(rows.map((x) => rowOf(rig, x.rowId)))).every((s) => s.state === 'accepted'),
      {
        stepMs: 20_000,
        max: 12,
      },
    );
    for (const x of rows) expect(counted(sim, x)).toBe(1);
    expect(sim.controls.requests()).toBe(4);
  });
});

describe('rules and leads', () => {
  it('two rules with the same target give one result and one request; a rule removed and made again still sends once', async () => {
    const w = await business(r, 'tworules');
    await mode(r, w, 'meta', 'live');
    clock.advance(MINUTE);
    const target = `Lead${word()}`;
    const make = () =>
      t.db.withTenant(w.tn.tenantId, (tx) =>
        createAdRule(actx(r, tx), { platform: 'meta', event: 'lead_received', target, waitMinutes: 0 }),
      );
    const a = await make();
    await make();
    clock.advance(MINUTE);
    const l = await newLead(r, w, { click: 'meta' });
    await root.query(
      `update inquiry.first_touch_identifier set meta_lead_id = '1234567890123456' where inquiry_id = $1`,
      [l.id],
    );
    await settle(r);
    const sim = simOf(r, w, 'meta');
    const rows = (
      await root.query('select id, event_id from adresult.ad_result where inquiry_id = $1', [l.id])
    ).rows as {
      id: string;
      event_id: string;
    }[];
    expect(rows, 'one result for the lead and the target').toHaveLength(1);
    // the first rule goes and a new one with the same target comes
    await t.db.withTenant(w.tn.tenantId, (tx) => removeAdRule(actx(r, tx), a.id));
    await make();
    await connect(r, w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, rows[0]?.id as string)).state === 'accepted', {
      stepMs: 31_000,
      max: 10,
    });
    expect(sim.controls.requests()).toBe(1);
    expect(sim.controls.counted(target, rows[0]?.event_id as string)).toBe(1);
    expect(await rowsOfTenant(r, w.tn.tenantId)).toHaveLength(1);
  });

  it('an imported lead makes no result and nothing is sent for it', async () => {
    const x = await ready(r, 'import');
    const sim = simOf(r, x.w, 'meta');
    const imported = await newLead(r, x.w, {
      click: 'meta',
      provenance: 'imported:othercrm',
    });
    await connect(r, x.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
    const rowsOfImported = await root.query(
      'select state, reason, attempts from adresult.ad_result where inquiry_id = $1',
      [imported.id],
    );
    expect(rowsOfImported.rows, 'a final row with its reason, never sent').toEqual([
      { state: 'not_sent', reason: 'imported', attempts: 0 },
    ]);
    expect(sim.controls.requests(), 'only the captured lead was sent').toBe(1);
  });

  it('a business that moved out sends nothing and its rows stay as they are', async () => {
    const x = await ready(r, 'moved');
    const other = await business(r, 'moved-to');
    const sim = simOf(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await root.query(`update platform.tenant set moved_out_at = $2, moved_to = $3 where id = $1`, [
      x.w.tn.tenantId,
      clock.now(),
      other.tn.tenantId,
    ]);
    try {
      clock.advance(MINUTE);
      expect(await settleBounded(r, 10), 'a few turns at one moment, never a loop').toBeLessThanOrEqual(4);
      expect(sim.controls.requests()).toBe(0);
      expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0, turn: 0 });
    } finally {
      // so a failure here does not keep the other cases busy
      await root.query(`update platform.tenant set moved_out_at = null, moved_to = null where id = $1`, [
        x.w.tn.tenantId,
      ]);
      await root.query(
        `update platform.work_item set state = 'dropped' where tenant_id = $1 and state = 'ready'`,
        [x.w.tn.tenantId],
      );
    }
  });
});

describe('a sender item that dies', () => {
  it('operations are told with codes only; the hourly check wakes it again and the result is still sent', async () => {
    const x = await ready(r, 'dead');
    const sim = simOf(r, x.w, 'meta');
    const fault = await plantFault(root, {
      name: 'sender_dead',
      table: 'adresult.ad_result',
      when: `new.state = 'sending'`,
    });
    try {
      await fault.arm();
      await connect(r, x.w, 'meta');
      const dead = async () =>
        Number(
          (
            await root.query(
              `select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = 'ad_results.send' and state = 'dead'`,
              [x.w.tn.tenantId],
            )
          ).rows[0].n,
        );
      for (let i = 0; i < 20 && (await dead()) === 0; i++) {
        await settle(r);
        clock.advance(2 * MINUTE);
      }
      expect(await dead(), 'all its tries failed: the item is dead').toBe(1);
      expect(sim.controls.requests()).toBe(0);
      expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0 });
    } finally {
      await fault.disarm();
    }
    expect(r.ops.some((o) => o.tenantId === x.w.tn.tenantId && o.code === 'sender_died')).toBe(true);
    const mine = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((o) => o.tenant_id === x.w.tn.tenantId);
    const died = mine.filter((o) => o.reason_code === 'sender_died');
    expect(died.length).toBeGreaterThanOrEqual(1);
    for (const o of died)
      expect(Object.keys(o).sort()).toEqual(
        ['correlation_id', 'event', 'level', 'reason_code', 'ref_id', 'ref_type', 'tenant_id', 'time'].sort(),
      );
    const text = lines.join('\n').toLowerCase();
    for (const secret of ['planted fault', x.clickId, x.eventId, x.contactId, x.leadId])
      expect(text.includes(secret.toLowerCase())).toBe(false);
    // the hourly check finds the open row with no sender item, and the result goes
    const woke = await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      ensureAdResultSenders(tx, r.reg, clock, uuidv7()),
    );
    expect(woke).toBeGreaterThanOrEqual(1);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 12 });
    expect(counted(sim, x)).toBe(1);
    await fault.remove();
    void adResultWakeOf;
  });
});
