// M12-21: raw incoming WhatsApp messages are cleared 30 days after they arrived (src/platform/inbound/raw-purge.ts).
// Processed ones only; one never processed stays and is said; Meta leads and website entries are not touched; the entry
// stays; batches; a suspended tenant is cleared, one in maintenance waits; one tenant's run never touches another's.
// Real PostgreSQL, the platform clock in 2032 (far from the database's own now()). Synthetic data only.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  ensureRawMessagePurge,
  RAW_MESSAGE_PURGE_BATCH,
  RAW_MESSAGE_PURGE_KIND,
  RAW_MESSAGE_PURGE_SOON_MS,
  rawMessagePurgeKind,
  rawPurgeAlert,
  registerRawMessagePurge,
} from '../src/platform/inbound/raw-purge.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { offboardingTenantIds } from '../src/platform/tenancy/index.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const DAY = 86_400_000;
const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
const lines: string[] = [];
const metrics = new MetricsRegistry();
const waiting = () =>
  metrics.snapshot().find((m) => m.name === 'inbound_raw_messages_unprocessed')?.series[0]?.value;
let t: TestDb;
let pg: Client;
let pool: WorkerPool;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  const logger = createLogger({ clock, destination: { write: (l: string) => lines.push(l) > 0 } as never });
  registerRawMessagePurge(registry, { clock, alert: rawPurgeAlert(logger, metrics) });
  pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'raw',
    concurrency: 1,
    random: () => 0,
  });
});
afterAll(async () => t?.dispose());

const tenant = async (label: string) =>
  (await makeTenant(t.db, `Raw purge ${label} ${++seq}`, 'AE')).tenantId;
async function add(
  tenantId: string,
  o: { days: number; processed?: boolean; system?: string; n?: number; type?: string },
): Promise<string> {
  const id = uuidv7();
  await pg.query('set session_replication_role = replica'); // the entry's route or form is not what is tested here
  await pg.query(
    `insert into inbound.inbox (id, tenant_id, route_id, hosted_form_id, source, system, vendor_event_id, event_type, payload, received_at, processed, processed_at)
     select case when g = 1 then $1::uuid else gen_random_uuid() end, $2,
            case when $3 <> 'hosted_form' then $1::uuid end, case when $3 = 'hosted_form' then $1::uuid end,
            case when $3 = 'hosted_form' then 'hosted_form' else 'webhook' end, $3, $1 || '-' || g, $7,
            '{"whatsapp": {"from": "971500033001", "text": {"body": "Synthetic Ravensby"}}}', $4, $5, case when $5 then $4::timestamptz end
       from generate_series(1, $6::int) g`,
    [
      id,
      tenantId,
      o.system ?? 'gallabox',
      new Date(clock.now().getTime() - o.days * DAY),
      o.processed ?? true,
      o.n ?? 1,
      o.type ?? 'message',
    ],
  );
  await pg.query('set session_replication_role = default');
  return id;
}
const row = async (id: string) =>
  (await pg.query('select payload, processed, vendor_event_id from inbound.inbox where id = $1', [id]))
    .rows[0];
const isRaw = async (id: string) => (await row(id)).payload.erased !== true;
const arm = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) => ensureRawMessagePurge(tx, registry, clock, uuidv7()));
async function drain() {
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}
const said = (event: string, tenantId: string) =>
  lines.filter((l) => l.includes(`"${event}"`) && l.includes(tenantId)).map((l) => JSON.parse(l));

describe('the 30-day clearing of raw WhatsApp messages', () => {
  it('blanks processed messages older than 30 days, keeps the row, and leaves younger ones, other sources and other tenants', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const old = await add(a, { days: 31 });
    const direct = await add(a, { days: 31, system: 'whatsapp' });
    const young = await add(a, { days: 29 });
    const lead = await add(a, { days: 90, system: 'meta_leadgen' });
    const form = await add(a, { days: 90, system: 'hosted_form' });
    const theirs = await add(b, { days: 31 });
    expect(await arm(a)).toBe(true);
    await drain();
    expect(await row(old)).toEqual({
      payload: { erased: true },
      processed: true,
      vendor_event_id: `${old}-1`,
    });
    expect(await isRaw(direct)).toBe(false);
    for (const id of [young, lead, form, theirs]) expect(await isRaw(id)).toBe(true);
    expect(said('inbound.raw_messages_cleared', a)[0]).toMatchObject({ count: 2 });
    for (const l of lines) for (const n of ['Ravensby', '971500033001']) expect(l).not.toContain(n);
  });

  it('a message never processed stays as it is and is said once a day', async () => {
    const a = await tenant('unprocessed');
    const lost = await add(a, { days: 40, processed: false });
    expect(await arm(a)).toBe(true);
    await drain();
    expect(await row(lost)).toMatchObject({ processed: false, payload: { whatsapp: {} } });
    expect(said('inbound.raw_messages_unprocessed', a)).toHaveLength(1);
    expect(said('inbound.raw_messages_unprocessed', a)[0]).toMatchObject({ count: 1 });
    expect(await arm(a)).toBe(false); // not again within the day
    clock.advance(DAY + 60_000);
    expect(await arm(a)).toBe(true);
    await drain();
    expect(said('inbound.raw_messages_unprocessed', a)).toHaveLength(2);
    expect(waiting()).toBe(1); // the number now, not one more every day
    await pg.query('update inbound.inbox set processed = true, processed_at = now() where id = $1', [lost]);
    clock.advance(DAY + 60_000);
    await arm(a);
    await drain();
    expect(await isRaw(lost)).toBe(false);
    expect(waiting()).toBe(0);
  });

  it('arms nothing for a tenant with nothing old, and one item however often it is asked', async () => {
    const a = await tenant('arming');
    await add(a, { days: 3 });
    expect(await arm(a)).toBe(false);
    await add(a, { days: 33 });
    expect(await arm(a)).toBe(true);
    expect(await arm(a)).toBe(false);
    await drain();
  });

  it('works in batches: a full one comes back in minutes', async () => {
    const a = await tenant('batches');
    await add(a, { days: 31, n: RAW_MESSAGE_PURGE_BATCH + 3 });
    const left = async () =>
      (
        await pg.query(
          `select count(*)::int as n from inbound.inbox where tenant_id = $1 and payload <> '{"erased": true}'`,
          [a],
        )
      ).rows[0].n;
    await arm(a);
    await drain();
    expect(await left()).toBe(3);
    clock.advance(RAW_MESSAGE_PURGE_SOON_MS + 1000);
    await drain();
    expect(await left()).toBe(0);
  });

  it('runs for a suspended tenant and waits for one in maintenance', async () => {
    const s = await tenant('suspended');
    const m = await tenant('maintenance');
    const inS = await add(s, { days: 31 });
    const inM = await add(m, { days: 31 });
    await arm(s);
    await arm(m);
    await pg.query(`update platform.tenant set state = 'suspended' where id = $1`, [s]);
    await pg.query(
      `update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1`,
      [m],
    );
    await drain();
    expect(await isRaw(inS)).toBe(false);
    expect(await isRaw(inM)).toBe(true);
    await pg.query(`update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`, [m]);
    clock.advance(DAY);
    await drain();
    expect(await isRaw(inM)).toBe(false);
  });

  // M12-07: a clinic that was moved to another tenant never opens again, so its clearing cannot wait for that
  const set = async (id: string, what: string) =>
    expect((await pg.query(`update platform.tenant set ${what} where id = $1`, [id])).rowCount).toBe(1);
  const MAINTENANCE = "mode = 'maintenance', maintenance_since = now()";
  const MOVED = `moved_out_at = now(), moved_to = '${uuidv7()}'`;
  const FROZEN = "state = 'offboarding', mode = 'normal', maintenance_since = null, offboarding_step = 2";

  it('a moved-out clinic is cleared in maintenance and while offboarding; an ordinary one in either state is not touched', async () => {
    const moved = await tenant('moved');
    const leaving = await tenant('moved leaving');
    const closed = await tenant('ordinary maintenance');
    const offboarded = await tenant('ordinary offboarding');
    await set(moved, `${MAINTENANCE}, ${MOVED}`);
    await set(leaving, `${FROZEN}, ${MOVED}`);
    await set(closed, MAINTENANCE);
    await set(offboarded, FROZEN);
    // an ordinary clinic that asked for its offboarding and still works: it is cleared daily, but what nobody processed stays
    const asked = await tenant('ordinary, offboarding asked for');
    await set(asked, 'offboarding_step = 1');
    const [askedOld, askedNotice] = [
      await add(asked, { days: 31 }),
      await add(asked, { days: 40, processed: false, type: 'delivery_notice' }),
    ];
    const old: Record<string, string> = {};
    for (const id of [moved, leaving, closed, offboarded]) old[id] = await add(id, { days: 31 });
    const young = [await add(moved, { days: 29 }), await add(leaving, { days: 29 })];
    const lead = await add(leaving, { days: 90, system: 'meta_leadgen' });
    const unseen = await add(moved, { days: 40, processed: false });
    // M12-02d: what became of our own message. The new clinic must read it before it opens, and only then is an offboarding accepted
    const notice = (id: string, days: number) => add(id, { days, processed: false, type: 'delivery_notice' });
    const [unread, ordinary] = [await notice(moved, 40), await notice(offboarded, 40)];
    const [read, youngRead] = [await notice(leaving, 40), await notice(leaving, 29)];
    // the worker asks every offboarding tenant; only the moved-out one is armed
    expect(await offboardingTenantIds(t.db)).toEqual(expect.arrayContaining([leaving, offboarded]));
    expect(await arm(moved)).toBe(true);
    expect(await arm(leaving)).toBe(true);
    expect(await arm(offboarded)).toBe(false);
    await arm(closed);
    expect(await arm(asked)).toBe(true);
    await drain();
    expect([await isRaw(askedOld), await isRaw(askedNotice)]).toEqual([false, true]);
    expect(await isRaw(old[moved] as string)).toBe(false);
    for (const [id, stays] of [
      [unread, true],
      [ordinary, true],
      [read, false],
      [youngRead, true],
    ] as const)
      expect(await isRaw(id)).toBe(stays);
    expect(await isRaw(old[leaving] as string)).toBe(false);
    for (const id of [...young, lead, old[closed] as string, old[offboarded] as string])
      expect(await isRaw(id)).toBe(true);
    // the same rule as everywhere: one never processed stays, and is said
    expect(await row(unseen)).toMatchObject({ processed: false, payload: { whatsapp: {} } });
    expect(said('inbound.raw_messages_unprocessed', moved)[0]).toMatchObject({ count: 2 });
  });

  it("an item armed before the move is released by the next hourly check, a dead worker's too; after a cancelled move it waits again", async () => {
    const a = await tenant('armed before');
    const b = await tenant('dead worker');
    const c = await tenant('cancelled');
    const inA = await add(a, { days: 31 });
    const inB = await add(b, { days: 31 });
    const inC = await add(c, { days: 31 });
    await arm(a);
    await arm(b);
    await pg.query(
      `update platform.work_item set state = 'claimed', attempt = 1, claimed_by = 'gone', claimed_at = $2, lease_until = $2 where tenant_id = $1`,
      [b, new Date(clock.now().getTime() - 60_000)],
    );
    for (const id of [a, b, c]) await set(id, `${MAINTENANCE}, ${MOVED}`);
    await drain();
    expect([await isRaw(inA), await isRaw(inB)]).toEqual([true, true]); // held until the check
    await arm(a);
    await arm(b);
    await arm(c);
    await set(c, 'moved_out_at = null, moved_to = null'); // the move is cancelled before the item runs
    await drain();
    expect([await isRaw(inA), await isRaw(inB), await isRaw(inC)]).toEqual([false, false, true]);
    expect(await arm(c)).toBe(true); // an ordinary clinic again: armed, and held
    await drain();
    expect(await isRaw(inC)).toBe(true);
  });

  it('a full batch of a moved-out clinic comes back; once its deletion has begun nothing is armed or cleared', async () => {
    const a = await tenant('moved batches');
    await set(a, `${FROZEN}, ${MOVED}`);
    await add(a, { days: 31, n: RAW_MESSAGE_PURGE_BATCH + 3 });
    const left = async () =>
      (
        await pg.query(
          `select count(*)::int as n from inbound.inbox where tenant_id = $1 and payload <> '{"erased": true}'`,
          [a],
        )
      ).rows[0].n;
    await arm(a);
    await drain();
    expect(await left()).toBe(3);
    await set(a, 'offboarding_step = 5');
    clock.advance(RAW_MESSAGE_PURGE_SOON_MS + 1000);
    await drain();
    expect(await left()).toBe(3);
    expect(await arm(a)).toBe(false);
    const items = await pg.query(
      `select count(*)::int as n from platform.work_item where tenant_id = $1 and state in ('ready', 'claimed')`,
      [a],
    );
    expect(items.rows[0].n).toBe(0);
  });

  // M12-22: the older item keeps its place and takes over the newer one's right to run; without it, it would be held for ever
  it('a run that began before the move and failed is merged with the one armed after it, and still clears', async () => {
    const a = await tenant('merged');
    const old = await add(a, { days: 31 });
    const reg = new WorkRegistry();
    const real = rawMessagePurgeKind({ clock, registry: () => reg });
    let runs = 0;
    reg.register({
      ...real,
      handler: async (ctx) => {
        if (++runs > 1) return real.handler(ctx);
        await set(a, `${MAINTENANCE}, ${MOVED}`);
        await t.db.withTenant(a, (tx) =>
          enqueue(tx, reg, clock, {
            kind: RAW_MESSAGE_PURGE_KIND,
            correlationId: a,
            dedupeKey: 'raw_message_purge',
            runsWhenMovedOut: true,
          }),
        );
        return { status: 'retry', errorCode: 'database_away' };
      },
    });
    const own = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'merge',
      concurrency: 1,
      random: () => 0,
    });
    await arm(a);
    await own.runOnce();
    const items = async () =>
      (
        await pg.query(
          `select state, last_error_code as code, runs_in_maintenance as m, runs_when_offboarding as o
             from platform.work_item where tenant_id = $1 order by id`,
          [a],
        )
      ).rows;
    expect(await items()).toEqual([
      { state: 'ready', code: 'database_away', m: true, o: true },
      { state: 'dropped', code: 'merged', m: true, o: true },
    ]);
    await own.runOnce();
    expect(runs).toBe(2);
    expect(await isRaw(old)).toBe(false);
  });

  it('no other kind can be let into a moved-out clinic: the composed runtime has five that may (raw messages, click ids of a Lead, click ids of a chat, unused WhatsApp codes, old AI log rows), every other refuses the flag', async () => {
    const all = composeRuntime(t.db, clock).registry;
    // M16-02: the click-id deletion is the second kind that may run in a moved-out clinic (test/click-id-purge.test.ts);
    // M16-06a: the click ids of a chat and the unused WhatsApp codes are the third and the fourth (test/chat-click-purge.test.ts)
    // M15-IX group C: deleting AI log rows older than 13 months is the fifth, a data-minimisation purge (ai-log-purge.ts)
    const MAY = [
      RAW_MESSAGE_PURGE_KIND,
      'inquiry.purge_click_ids',
      'conversation.purge_click_ids',
      'inbound.purge_whatsapp_taps',
      'conversation.ai_log_purge',
    ];
    // exactly these five declare it: a sixth, or a missing one, fails here
    expect(
      all
        .all()
        .filter((k) => k.pause.movedOutByItem === true)
        .map((k) => k.name)
        .sort(),
    ).toEqual([...MAY].sort());
    const others = all.all().filter((k) => !MAY.includes(k.name));
    expect(others.map((k) => k.name)).toContain('messaging.send');
    const a = await tenant('flag');
    for (const k of others)
      await expect(
        t.db.withTenant(a, (tx) =>
          enqueue(tx, all, clock, {
            kind: k.name,
            refType: 'synthetic',
            refId: a,
            correlationId: a,
            runsWhenMovedOut: true,
            ...(k.orderingKey === 'none' ? {} : { orderingKey: 'x' }),
            ...(k.pause.suspendedByItem ? { runsWhenSuspended: false } : {}),
          }),
        ),
        k.name,
      ).rejects.toThrow('does not run in a tenant that was moved out');
    expect((await pg.query('select 1 from platform.work_item where tenant_id = $1', [a])).rowCount).toBe(0);
  });

  it('the composed runtime knows the kind', () => {
    expect(composeRuntime(t.db, clock).registry.get(RAW_MESSAGE_PURGE_KIND).deadLetterOwner).toBe(
      'platform_operations',
    );
  });
});
