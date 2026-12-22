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
  rawPurgeAlert,
  registerRawMessagePurge,
} from '../src/platform/inbound/raw-purge.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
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
  o: { days: number; processed?: boolean; system?: string; n?: number },
): Promise<string> {
  const id = uuidv7();
  await pg.query('set session_replication_role = replica'); // the entry's route or form is not what is tested here
  await pg.query(
    `insert into inbound.inbox (id, tenant_id, route_id, hosted_form_id, source, system, vendor_event_id, event_type, payload, received_at, processed, processed_at)
     select case when g = 1 then $1::uuid else gen_random_uuid() end, $2,
            case when $3 <> 'hosted_form' then $1::uuid end, case when $3 = 'hosted_form' then $1::uuid end,
            case when $3 = 'hosted_form' then 'hosted_form' else 'webhook' end, $3, $1 || '-' || g, 'message',
            '{"whatsapp": {"from": "971500033001", "text": {"body": "Synthetic Ravensby"}}}', $4, $5, case when $5 then $4::timestamptz end
       from generate_series(1, $6::int) g`,
    [
      id,
      tenantId,
      o.system ?? 'gallabox',
      new Date(clock.now().getTime() - o.days * DAY),
      o.processed ?? true,
      o.n ?? 1,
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

  it('the composed runtime knows the kind', () => {
    expect(composeRuntime(t.db, clock).registry.get(RAW_MESSAGE_PURGE_KIND).deadLetterOwner).toBe(
      'platform_operations',
    );
  });
});
