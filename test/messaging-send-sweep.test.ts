// Send sweep (messaging.send_sweep, runSweep in src/platform/messaging/send.ts), M4 send path, over real PostgreSQL 18
// and the TestClock. Cases: (1) expired outbox rows are deleted (with isolation and a log without personal data),
// (2) a long-stale `pending` attempt becomes outcome_unknown, never failed, (3) a queued attempt with a dead or dropped
// item is still failed `expired` (regression guard), (4) things the sweep must never touch.
// Not covered: the GET /v1/conversations needs_reply flag (the HTTP harness is heavy); case 2 asserts that the attempt is
// not `failed`, which is the only status that routes.ts turns into needs_reply (lastReplyFailed).
// Synthetic data only (reserved phones 97150000xxxx).

import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSendDeps } from '../src/app/send-ports.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { WorkerPool, type WorkKind, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const HOUR = 3_600_000;
const MIN = 60_000;
const SWEEP = 'messaging.send_sweep';
const clock = new TestClock('2026-11-21T09:00:00Z');

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
interface Req {
  category: 'reply' | 'transactional' | 'deferrable';
  locationId: string;
  senderKey: string;
  to: ContactRef;
  content: OutboundContent;
  notBefore?: Date;
  dropAfter?: Date;
  correlationId?: string;
}
type Result = { ok: true; attemptId: string } | { ok: false; code: string };
interface SendModule {
  SEND_KIND: string;
  createSendPath(deps: unknown): { requestSend(tx: Tx, req: Req): Promise<Result> };
  sendKind(deps: unknown): WorkKind;
  sendSweepKind(deps: unknown): WorkKind;
  scheduleSendSweep(tx: Tx, deps: unknown, at?: Date): Promise<void>;
}

const sims = new Map<string, SimulatedChannel>();
const channelCalls: string[] = [];
const staffTasks: Record<string, unknown>[] = [];
const alerts: Record<string, unknown>[] = [];
const logLines: string[] = [];
const registry = new WorkRegistry();
const metrics = new MetricsRegistry();
const logger = createLogger({
  clock,
  destination: {
    write: (s: unknown) => {
      logLines.push(String(s));
      return true;
    },
  } as never,
});

let t: TestDb;
let mod: SendModule;
let send: ReturnType<SendModule['createSendPath']>;
let deps: Record<string, unknown>;
let pools: WorkerPool[];
let nextPhone = 4000;
const SECRET_TEXT = 'Sweepsecretphrase for the patient';

beforeAll(async () => {
  t = await createTestDb();
  registry.register(feedSequencerKind(clock, () => registry));
  const real = createSendDeps({
    clock,
    registry,
    logger,
    metrics,
    recipientKey: 'sweep-test-recipient-key-0123456789',
  });
  deps = {
    registry,
    clock,
    metrics,
    logger,
    recipientKey: 'sweep-test-recipient-key-0123456789',
    channelFor: (connectionId: string): MessagingChannel => {
      channelCalls.push(connectionId);
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
    consent: { canSend: async () => true },
    locations: real.locations,
    outbox: real.outbox,
    earliestSendTime: async (_p: string | undefined, now: Date) => now,
    staffTask: async (_tx: Tx, a: Record<string, unknown>) => {
      staffTasks.push(a);
    },
    alert: (a: Record<string, unknown>) => {
      alerts.push(a);
    },
  };
  mod = (await import('../src/platform/messaging/send.ts')) as unknown as SendModule;
  registry.register(mod.sendKind(deps));
  registry.register(mod.sendSweepKind(deps));
  send = mod.createSendPath(deps);
  pools = (['a', 'b', 'c', 'd'] as const).map(
    (pool) => new WorkerPool(t.db, registry, clock, { pool, workerId: `w-sweep-${pool}`, concurrency: 4 }),
  );
});
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  channelCalls.length = 0;
  staffTasks.length = 0;
  alerts.length = 0;
  logLines.length = 0;
});

interface World {
  tenantId: string;
  locA: string;
  connA: string;
  simA: SimulatedChannel;
}
async function newWorld(label: string): Promise<World> {
  const tn = await provisionTenant(t.db, {
    name: label,
    countryCode: 'AE',
    locations: [{ name: `${label} one`, countryCode: 'AE' }],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${label}` },
  });
  const [locA] = tn.locationIds as [string];
  const connA = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${label}`.slice(0, 60),
    });
  });
  const simA = createSimulatedChannel({ clock });
  sims.set(connA, simA);
  await t.db.withTenant(tn.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${connA}, ${locA})`.execute(
      tx.db,
    );
    simA.controls.setTemplate({
      providerTemplateId: 'tp_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: connA,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
  });
  return { tenantId: tn.tenantId, locA, connA, simA };
}

const inTx = <R>(w: World, fn: (tx: Tx) => Promise<R>) => t.db.withTenant(w.tenantId, fn);
function req(w: World, over: Partial<Req> = {}): Req & { digits: string } {
  const digits = `97150000${nextPhone++}`;
  return {
    category: 'transactional',
    locationId: w.locA,
    senderKey: digits,
    to: { kind: 'phone', digits },
    content: {
      kind: 'template',
      templateName: 'appointment_reminder',
      language: 'en',
      bodyValues: { name: SECRET_TEXT, time: '10:30' },
    },
    digits,
    ...over,
  };
}
async function queue(w: World, over: Partial<Req> = {}) {
  const r = req(w, over);
  const res = await inTx(w, (tx) => send.requestSend(tx, r));
  if (!res.ok) throw new Error(`expected a send, got ${res.code}`);
  return { id: res.attemptId, digits: r.digits };
}
async function attempt(w: World, id: string) {
  return inTx(w, async (tx) => {
    const r = await sql<{ status: string; error_code: string | null; updated_at: Date }>`
      select status, error_code, updated_at from inbound.message_attempt where id = ${id}`.execute(tx.db);
    return r.rows[0];
  });
}
const outboxRows = async (id: string) => {
  const pg = await t.raw('postgres');
  return Number(
    (await pg.query('select count(*)::int n from inbound.message_outbox where attempt_id = $1', [id])).rows[0]
      ?.n,
  );
};
const drain = async () => {
  for (let i = 0; i < 5; i++) {
    let n = 0;
    for (const p of pools) n += (await p.runOnce()).length;
    if (n === 0) return;
  }
};
/** the send item is pushed out of the way (it neither runs nor counts as "live" for the sweep's purposes of the test) */
async function parkSendItem(id: string, state: 'dead' | 'dropped' | 'ready' = 'dead') {
  const pg = await t.raw('postgres');
  if (state === 'ready')
    await pg.query('update platform.work_item set not_before = $2, drop_after = $3 where ref_id = $1', [
      id,
      new Date(clock.now().getTime() + 90 * HOUR),
      new Date(clock.now().getTime() + 100 * HOUR),
    ]);
  else await pg.query('update platform.work_item set state = $2 where ref_id = $1', [id, state]);
}
const setStatus = async (id: string, status: string) =>
  (await t.raw('postgres')).query('update inbound.message_attempt set status = $2 where id = $1', [
    id,
    status,
  ]);
/** advance in sweep-sized steps (the sweep is hourly) and drain after each */
async function runHours(n: number) {
  for (let i = 0; i < n; i++) {
    clock.advance(HOUR + MIN);
    await drain();
  }
}
const sweepsDone = async (w: World) =>
  inTx(w, async (tx) => {
    const r = await sql<{
      n: string;
    }>`select count(*)::text n from platform.work_item where kind = ${SWEEP} and state = 'done'`.execute(
      tx.db,
    );
    return Number(r.rows[0]?.n);
  });
const sent = (w: World) => w.simA.controls.messages.length;

describe('send sweep case 1: expired outbox rows are deleted', () => {
  it('an outbox row past expires_at is deleted, one not yet expired is kept, another tenant is not touched, and the log carries only a count and a code', async () => {
    const w = await newWorld('Sweep Outbox A');
    const other = await newWorld('Sweep Outbox B');
    const mk = async (x: World) => {
      const a = await queue(x, { dropAfter: new Date(clock.now().getTime() + 80 * HOUR) });
      await parkSendItem(a.id, 'ready'); // the send itself must not run and remove the row
      return a;
    };
    const expired = await mk(w);
    const kept = await mk(w);
    const theirs = await mk(other);
    const pg = await t.raw('postgres');
    const at = (ms: number) => new Date(clock.now().getTime() + ms);
    await pg.query('update inbound.message_outbox set expires_at = $2 where attempt_id = $1', [
      expired.id,
      at(20 * MIN),
    ]);
    await pg.query('update inbound.message_outbox set expires_at = $2 where attempt_id = $1', [
      kept.id,
      at(30 * HOUR),
    ]);
    await pg.query('update inbound.message_outbox set expires_at = $2 where attempt_id = $1', [
      theirs.id,
      at(20 * MIN),
    ]);
    // tenant B's sweep may not run in this step: only tenant A's does
    await pg.query(
      "update platform.work_item set not_before = $2 where kind = $1 and tenant_id = $3 and state = 'ready'",
      [SWEEP, at(50 * HOUR), other.tenantId],
    );
    expect(await outboxRows(expired.id)).toBe(1);

    clock.advance(HOUR + MIN);
    await drain();

    expect(await sweepsDone(w), "this tenant's sweep ran").toBeGreaterThanOrEqual(1);
    expect(await sweepsDone(other), "the other tenant's sweep did not run").toBe(0);
    expect(await outboxRows(expired.id)).toBe(0);
    expect(await outboxRows(kept.id)).toBe(1);
    expect(
      await outboxRows(theirs.id),
      "the other tenant's expired row is not touched by this tenant's sweep",
    ).toBe(1);
    expect(sent(w) + sent(other)).toBe(0);

    // the log: a count and a fixed code, no number, no text
    const purge = logLines.filter((l) => l.includes('messaging.outbox_purged'));
    expect(purge.length).toBeGreaterThanOrEqual(1);
    const parsed = JSON.parse(purge[0] as string) as Record<string, unknown>;
    expect(parsed.count).toBe(1);
    expect(parsed.reason_code).toBe('expired');
    const all = logLines.join('\n');
    expect(all).not.toContain(SECRET_TEXT);
    for (const d of [expired.digits, kept.digits, theirs.digits]) expect(all).not.toContain(d);

    // the other tenant can see its own row, and its own sweep deletes it (the test cannot pass by seeing nothing)
    const pg2 = await t.raw('postgres');
    await pg2.query(
      "update platform.work_item set not_before = $2 where kind = $1 and tenant_id = $3 and state = 'ready'",
      [SWEEP, clock.now(), other.tenantId],
    );
    await drain();
    expect(await outboxRows(theirs.id)).toBe(0);
    expect(await outboxRows(kept.id)).toBe(1);
  });
});

describe('send sweep case 2: a long-stale pending attempt becomes outcome_unknown, never failed', () => {
  it('moves to outcome_unknown / send_outcome_unknown with one alert, the outbox row discarded, no second send call, and a second sweep changes nothing', async () => {
    const w = await newWorld('Sweep Pending 1');
    const correlationId = uuidv7();
    const a = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR), correlationId });
    await setStatus(a.id, 'pending');
    await parkSendItem(a.id, 'dead'); // the worker died: no live item
    expect(await outboxRows(a.id)).toBe(1);
    const callsBefore = channelCalls.length;

    // drop_after + 1 hour is at +2h: the sweeps at +61 and +122 minutes
    await runHours(2);

    const row = await attempt(w, a.id);
    expect(row?.status).toBe('outcome_unknown');
    expect(row?.error_code).toBe('send_outcome_unknown');
    expect(await outboxRows(a.id)).toBe(0);
    const mine = alerts.filter((x) => x.attemptId === a.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      event: 'outcome_unknown',
      tenantId: w.tenantId,
      attemptId: a.id,
      correlationId,
      locationId: w.locA,
      connectionId: w.connA,
    });
    expect(sent(w)).toBe(0);
    expect(channelCalls.length, 'the simulator is not called again').toBe(callsBefore);
    // not failed (needs_reply only follows `failed`), but a transactional message that may not have reached the
    // patient makes ONE staff Task asking a person to check (M6-12); it is never sent again
    expect(staffTasks).toEqual([
      expect.objectContaining({
        reason: 'transactional_outcome_unknown',
        attemptId: a.id,
        locationId: w.locA,
      }),
    ]);

    // a second sweep run changes nothing
    const updatedAt = row?.updated_at.getTime();
    const alertsBefore = alerts.length;
    await inTx(w, (tx) => mod.scheduleSendSweep(tx, deps, clock.now()));
    clock.advance(MIN);
    await drain();
    await runHours(1);
    const again = await attempt(w, a.id);
    expect(again?.status).toBe('outcome_unknown');
    expect(again?.updated_at.getTime()).toBe(updatedAt);
    expect(alerts.length, 'no second alert').toBe(alertsBefore);
    expect(staffTasks, 'no second staff Task').toHaveLength(1);
    expect(channelCalls.length).toBe(callsBefore);
  });

  it('a stale pending attempt without any work item row is also outcome_unknown (never failed)', async () => {
    const w = await newWorld('Sweep Pending 2');
    const a = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    await setStatus(a.id, 'pending');
    await (await t.raw('postgres')).query('delete from platform.work_item where ref_id = $1', [a.id]);
    await runHours(2);
    const row = await attempt(w, a.id);
    expect(row?.status).toBe('outcome_unknown');
    expect(row?.error_code).toBe('send_outcome_unknown');
    expect(alerts.filter((x) => x.attemptId === a.id)).toHaveLength(1);
  });
});

describe('send sweep case 3: a queued attempt with a dead or dropped item is still failed expired (regression guard)', () => {
  it.each(['dead', 'dropped'] as const)(
    'item %s: failed / expired, outbox row deleted, one staff task for a transactional one',
    async (state) => {
      const w = await newWorld(`Sweep Queued ${state}`);
      const a = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
      await parkSendItem(a.id, state);
      expect(await outboxRows(a.id)).toBe(1);
      await runHours(1);
      const row = await attempt(w, a.id);
      expect(row?.status).toBe('failed');
      expect(row?.error_code).toBe('expired');
      expect(await outboxRows(a.id)).toBe(0);
      expect(staffTasks.map((x) => x.attemptId)).toEqual([a.id]);
      expect(sent(w)).toBe(0);
      expect(alerts.some((x) => x.event === 'outcome_unknown')).toBe(false);
    },
  );
});

describe('send sweep case 4: what the sweep must never touch', () => {
  it('a pending attempt that is not stale stays pending (future drop time and within the grace hour); once stale it moves', async () => {
    const w = await newWorld('Sweep NotStale');
    const far = await queue(w, { dropAfter: new Date(clock.now().getTime() + 10 * HOUR) });
    const grace = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    for (const a of [far, grace]) {
      await setStatus(a.id, 'pending');
      await parkSendItem(a.id, 'dead');
    }
    clock.advance(HOUR + MIN); // +61 minutes: past drop_after of `grace`, inside its grace hour
    await drain();
    expect(await sweepsDone(w), 'the sweep ran').toBeGreaterThanOrEqual(1);
    expect((await attempt(w, grace.id))?.status).toBe('pending');
    expect((await attempt(w, far.id))?.status).toBe('pending');
    expect(alerts).toHaveLength(0);
    // (the outbox row has its own expiry, which has passed by now, so the purge rightly removed it: only the attempt is under test)
    // control: the same sweep does move it once the grace hour has passed, the far one still stays
    await runHours(1);
    expect((await attempt(w, grace.id))?.status).toBe('outcome_unknown');
    expect((await attempt(w, far.id))?.status).toBe('pending');
    expect(alerts.map((x) => x.attemptId)).toEqual([grace.id]);
  });

  it('accepted and outcome_unknown attempts are never touched, however old, with or without an item', async () => {
    const w = await newWorld('Sweep Final');
    const accepted = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    const unknown = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    await setStatus(accepted.id, 'accepted');
    await setStatus(unknown.id, 'outcome_unknown');
    await parkSendItem(accepted.id, 'dead');
    await (await t.raw('postgres')).query('delete from platform.work_item where ref_id = $1', [unknown.id]);
    // a queued one with a dead item keeps the chain alive and proves the sweep does run
    const queued = await queue(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    await parkSendItem(queued.id, 'dead');
    const before = {
      accepted: (await attempt(w, accepted.id))?.updated_at.getTime(),
      unknown: (await attempt(w, unknown.id))?.updated_at.getTime(),
    };
    await runHours(3);
    expect((await attempt(w, queued.id))?.status, 'the sweep ran').toBe('failed');
    const a = await attempt(w, accepted.id);
    const u = await attempt(w, unknown.id);
    expect(a?.status).toBe('accepted');
    expect(a?.error_code).toBeNull();
    expect(a?.updated_at.getTime()).toBe(before.accepted);
    expect(u?.status).toBe('outcome_unknown');
    expect(u?.updated_at.getTime()).toBe(before.unknown);
    expect(alerts.some((x) => x.attemptId === accepted.id || x.attemptId === unknown.id)).toBe(false);
    expect(staffTasks.map((x) => x.attemptId)).toEqual([queued.id]);
  });
});
