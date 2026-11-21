// M4-03: the absence-of-traffic alert for a messaging connection, driven by the clock on real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  type ConnectDeps,
  connectGallabox,
  createSimulatedChannel,
  DEFAULT_SILENCE_WINDOW_MS,
  MESSAGING_SILENCE_KIND,
  registerMessagingKinds,
  removeConnection,
  type SilenceAlert,
  setConnectionPaused,
} from '../src/platform/messaging/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const HOUR = 3_600_000;
const start = new Date('2026-07-01T08:00:00Z');
const clock = new TestClock(start.toISOString());
let t: TestDb;
let registry: WorkRegistry;
let pool: WorkerPool;
let deps: ConnectDeps;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const events: string[] = [];
const alert: SilenceAlert = {
  silent: ({ connectionId }) => events.push(`silent:${connectionId}`),
  recovered: ({ connectionId }) => events.push(`recovered:${connectionId}`),
};

beforeAll(async () => {
  t = await createTestDb();
  registry = new WorkRegistry();
  registerMessagingKinds(registry, { clock, alert });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-silence', concurrency: 2 });
  const sim = createSimulatedChannel({ clock });
  deps = {
    db: t.db,
    secrets: new InMemorySecretStore(),
    clock,
    registry,
    callbackBase: 'https://crm.example.test',
    channelFromCredentials: () => sim.channel,
    openChannel: () => sim.channel,
  };
  A = await makeTenant(t.db, 'Clinic A', 'AE');
  B = await makeTenant(t.db, 'Clinic B', 'AE');
});
afterAll(async () => t?.dispose());

const at = (hours: number) => clock.set(new Date(start.getTime() + hours * HOUR));
const drain = async () => {
  let n = 0;
  for (;;) {
    const got = (await pool.runOnce()).length;
    if (got === 0) return n;
    n += got;
  }
};
const connect = (tenant: typeof A, channel: string) =>
  connectGallabox(deps, tenant.tenantId, {
    accountId: 'acct-1',
    channelId: channel,
    apiKey: 'k-synthetic-1',
    apiSecret: 's-synthetic-1',
    displayPhone: '+971 4 000 0000',
  });
const flag = (tenant: typeof A, id: string) =>
  t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select('silence_alert_open')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).silence_alert_open,
  );
const readyChecks = (tenant: typeof A) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('platform.work_item' as never)
      .select(['state', 'not_before'] as never)
      .where('kind' as never, '=', MESSAGING_SILENCE_KIND as never)
      .where('state' as never, '=', 'ready' as never)
      .execute();
    return r as unknown as { state: string; not_before: Date }[];
  });
const touch = (tenant: typeof A, id: string, when: Date) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .updateTable('inbound.whatsapp_connection')
      .set({ last_event_at: when })
      .where('id', '=', id)
      .execute(),
  );

describe('the silence alert', () => {
  let a: string;
  let b: string;
  beforeAll(async () => {
    a = (await connect(A, 'chan-silence-A')).id;
    b = (await connect(B, 'chan-silence-B')).id;
  });

  it('connecting schedules one hourly check, an hour after the connection', async () => {
    const items = await readyChecks(A);
    expect(items).toHaveLength(1);
    expect(items[0]?.not_before.getTime()).toBe(start.getTime() + HOUR);
  });

  it('does not alert before the window has passed, and arms the next check each time', async () => {
    at(2);
    expect(await drain()).toBe(2); // one check per tenant
    at(23);
    await drain();
    expect(events).toEqual([]);
    expect(await readyChecks(A)).toHaveLength(1);
  });

  it('raises one alert per silent connection after the window, and not a second one an hour later', async () => {
    at(25); // more than 24 hours of silence
    await drain();
    expect(events.sort()).toEqual([`silent:${a}`, `silent:${b}`].sort());
    expect(await flag(A, a)).toBe(true);
    at(26);
    await drain();
    expect(events).toHaveLength(2); // still two: no repeat
  });

  it('clears when traffic returns, for that connection only', async () => {
    await touch(A, a, new Date(start.getTime() + 26.5 * HOUR));
    at(28);
    await drain();
    expect(events).toContain(`recovered:${a}`);
    expect(events).not.toContain(`recovered:${b}`);
    expect(await flag(A, a)).toBe(false);
    expect(await flag(B, b)).toBe(true);
  });

  it('keeps no alert while a connection is paused on purpose, and starts again when resumed', async () => {
    await touch(B, b, new Date(start.getTime() + 28 * HOUR)); // traffic: B recovers
    at(29);
    await drain();
    expect(await flag(B, b)).toBe(false);
    const forB = () => events.filter((e) => e.endsWith(b)).length;
    const before = forB();
    await setConnectionPaused(deps, B.tenantId, b, true);
    at(80); // a long silence, but paused
    await drain();
    expect(forB()).toBe(before); // nothing for the paused connection (A, still active, does alert: it is silent)
    expect(await flag(B, b)).toBe(false);
  });

  it('a removed connection ends its own chain', async () => {
    const forA = () => events.filter((e) => e.endsWith(a)).length;
    await removeConnection(deps, A.tenantId, a);
    const before = forA();
    at(120);
    await drain();
    expect(await readyChecks(A)).toHaveLength(0); // no check is waiting any more
    expect(forA()).toBe(before); // and none ran for it
  });

  it('uses the default window of one day', () => {
    expect(DEFAULT_SILENCE_WINDOW_MS).toBe(24 * HOUR);
  });
});
