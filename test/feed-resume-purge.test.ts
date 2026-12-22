// M12-10: the feed's resume position and its 30-day purge (PADR-043, PADR-049), through the real GET /v1/changes and the
// real work queue on PostgreSQL. The platform clock runs in 2032, far from the database's own now(). Synthetic data only.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database, sql } from '../src/platform/db/index.ts';
import {
  ensureFeedPurge,
  FEED_PURGE_BATCH,
  FEED_PURGE_KIND,
  FEED_PURGE_SOON_MS,
  FEED_RETENTION_DAYS,
  feedPurgeAlert,
  feedSequencerKind,
  purgeFeed,
  recordChange,
  registerFeedPurge,
  sequence,
} from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const DAY = 86_400_000;
const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
const lines: string[] = [];
let t: TestDb;
let pg: Client;
let api: ApiHarness;
let pool: WorkerPool;
let count = 0;

interface Side {
  id: string;
  membershipId: string;
}
interface Page {
  data: { id: string }[];
  next_cursor: string | null;
  resume_cursor: string;
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  pg = await t.raw('postgres');
  api = await startApi(new Database(t.config), clock, { permissions: platformPermissions() });
  const logger = createLogger({ clock, destination: { write: (l: string) => lines.push(l) > 0 } as never });
  registry.register(feedSequencerKind(clock, () => registry));
  registerFeedPurge(registry, { clock, alert: feedPurgeAlert(logger, new MetricsRegistry()) });
  pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'feed-purge',
    concurrency: 1,
    random: () => 0,
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

async function side(label: string): Promise<Side> {
  const id = (await makeTenant(t.db, `Feed ${label} ${++count}`, 'AE')).tenantId;
  const identityId = uuidv7();
  await t.db.withPlatform((tx) =>
    tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute(),
  );
  const m = await t.db.withTenant(id, (tx) =>
    tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return { id, membershipId: m.id };
}
/** A fresh session each time: the clock moves by weeks and a session would end. */
async function get(s: Side, cursor?: string, limit = 50): Promise<Response> {
  const cookie = await makeSession(t.db, s.id, s.membershipId, clock.now(), ['changes.view']);
  const q = `limit=${limit}${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
  return fetch(`${api.base}/v1/changes?${q}`, withSession(cookie));
}
async function read(s: Side, cursor?: string, limit?: number): Promise<Page> {
  const res = await get(s, cursor, limit);
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}
const ids = (p: Page) => p.data.map((e) => e.id);
const at = (seq: number) => Buffer.from(String(seq), 'utf8').toString('base64url');
const change = (entityId: string) => ({
  entityType: 'contact' as const,
  entityId,
  entityVersion: 1,
  op: 'created' as const,
  origin: 'user' as const,
  correlationId: entityId,
});
/** Numbering waits for transactions of other test files too (the watermark is cluster-wide). */
async function number(s: Side): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await t.db.withTenant(s.id, (tx) => sequence(tx, clock))).waiting > 0) {
    if (Date.now() > deadline) throw new Error('entries are still waiting for a number');
    await new Promise((r) => setTimeout(r, 25));
  }
}
async function write(s: Side, n: number): Promise<string[]> {
  const made = Array.from({ length: n }, () => uuidv7());
  for (const id of made) await t.db.withTenant(s.id, (tx) => recordChange(tx, registry, clock, change(id)));
  await number(s);
  return made;
}
const arm = (s: Side) => t.db.withTenant(s.id, (tx) => ensureFeedPurge(tx, registry, clock, uuidv7()));
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
}
const left = async (s: Side): Promise<number> =>
  (await pg.query('select count(*)::int as n from platform.change_entry where tenant_id = $1', [s.id]))
    .rows[0].n;

describe('resume_cursor', () => {
  it('an empty feed gives one, and what is written next arrives after it', async () => {
    const s = await side('empty');
    const first = await read(s);
    expect(first).toEqual({ data: [], next_cursor: null, resume_cursor: expect.any(String) });
    expect((await read(s, first.resume_cursor)).resume_cursor).toBe(first.resume_cursor); // stays usable
    const made = await write(s, 2);
    expect(ids(await read(s, first.resume_cursor))).toEqual(made);
  });

  it('in the middle it is next_cursor; paging to the end and going on gives every entry once', async () => {
    const s = await side('pages');
    const made = await write(s, 5);
    const seen: string[] = [];
    let page = await read(s, undefined, 2);
    seen.push(...ids(page));
    while (page.next_cursor !== null) {
      expect(page.resume_cursor).toBe(page.next_cursor);
      page = await read(s, page.next_cursor, 2);
      seen.push(...ids(page));
    }
    const more = await write(s, 1);
    seen.push(...ids(await read(s, page.resume_cursor, 2)));
    expect(seen).toEqual([...made, ...more]);
  });

  it('a change that started before the client caught up and is saved afterwards is not missed', async () => {
    const s = await side('late');
    await write(s, 1);
    const slowId = uuidv7();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let wrote: () => void = () => undefined;
    const written = new Promise<void>((r) => {
      wrote = r;
    });
    const slow = t.db.withTenant(s.id, async (tx) => {
      await recordChange(tx, registry, clock, change(slowId));
      wrote();
      await gate;
    });
    await written;
    const fastId = uuidv7();
    await t.db.withTenant(s.id, (tx) => recordChange(tx, registry, clock, change(fastId)));
    await t.db.withTenant(s.id, (tx) => sequence(tx, clock));
    const start = await read(s);
    const caughtUp = await read(s, start.resume_cursor);
    expect(caughtUp.data).toEqual([]); // neither is shown yet: the fast one waits behind the slow one
    release();
    await slow;
    await number(s);
    expect(ids(await read(s, caughtUp.resume_cursor))).toEqual([slowId, fastId]);
  });

  it('a position ahead of the feed (another copy of it) is 410, never a silent wait', async () => {
    const s = await side('ahead');
    await write(s, 2);
    expect((await get(s, at(2))).status).toBe(200);
    const res = await get(s, at(3));
    expect(res.status).toBe(410);
    expect(((await res.json()) as { code: string }).code).toBe('cursor_expired');
  });
});

describe('merged_into', () => {
  it('a merge entry names the survivor, an older one says null, any other entry has no such field', async () => {
    const s = await side('merge');
    const survivor = uuidv7();
    for (const c of [
      { ...change(uuidv7()), op: 'merged' as const, mergedInto: survivor },
      { ...change(uuidv7()), op: 'merged' as const }, // as written before the column existed
      change(survivor),
    ])
      await t.db.withTenant(s.id, (tx) => recordChange(tx, registry, clock, c));
    await number(s);
    const [named, old, plain] = (await read(s)).data;
    expect(named).toHaveProperty('merged_into', survivor);
    expect(old).toHaveProperty('merged_into', null);
    expect(plain).not.toHaveProperty('merged_into');
    await expect(
      t.db.withTenant(s.id, (tx) =>
        recordChange(tx, registry, clock, { ...change(uuidv7()), mergedInto: survivor }),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('the 30-day purge', () => {
  it('removes only entries past 30 days of its own tenant; a cursor at the edge continues, one before it is 410', async () => {
    const s = await side('edge');
    const other = await side('other');
    await write(s, 3);
    await write(other, 2);
    clock.advance(10 * DAY);
    const young = await write(s, 2);
    clock.advance((FEED_RETENTION_DAYS - 10) * DAY); // the first three are exactly 30 days old: not past it
    expect(await arm(s)).toBe(false);
    clock.advance(1);
    expect(await arm(s)).toBe(true);
    expect(await arm(s)).toBe(false); // one item however often it is asked
    await drain();

    expect(await left(s)).toBe(2);
    expect(await left(other)).toBe(2);
    expect((await get(s, at(2))).status).toBe(410);
    expect(ids(await read(s, at(3)))).toEqual(young);
    expect(ids(await read(s))).toEqual(young); // a new client starts at the oldest entry still kept
    expect((await read(other, at(1))).data).toHaveLength(1);
    const said = lines.filter((l) => l.includes('"feed.purged"')).map((l) => JSON.parse(l));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ count: 3, ref_id: s.id });
  });

  it('a purge that commits while a client reads answers 410, never a page with entries missing', async () => {
    const s = await side('race');
    await write(s, 3);
    let purged: () => void = () => undefined;
    const isPurged = new Promise<void>((r) => {
      purged = r;
    });
    let commit: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      commit = r;
    });
    // the purge holds the entries' table until it commits, so the read below has to wait half way
    const purge = t.db.withTenant(s.id, async (tx) => {
      await sql`lock table platform.change_entry in access exclusive mode`.execute(tx.db);
      await purgeFeed(tx, new Date(clock.now().getTime() + 1), 2);
      purged();
      await gate;
    });
    await isPurged;
    const reading = get(s, at(1));
    try {
      const deadline = Date.now() + 8_000;
      const waiting = async () =>
        (
          await pg.query(
            `select 1 from pg_locks where not granted and relation = 'platform.change_entry'::regclass
                and database = (select oid from pg_database where datname = current_database())`,
          )
        ).rowCount;
      while (!(await waiting())) {
        if (Date.now() > deadline) throw new Error('the read never waited for the purge');
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      commit();
    }
    await purge;
    expect((await reading).status).toBe(410); // entry 2 is gone: a page starting at entry 3 would hide that
  });

  it('a fully purged feed still gives a usable position', async () => {
    const s = await side('all gone');
    await write(s, 3);
    const before = await read(s);
    clock.advance(31 * DAY);
    await arm(s);
    await drain();
    expect(await left(s)).toBe(0);
    const fresh = await read(s);
    expect(fresh).toEqual({ data: [], next_cursor: null, resume_cursor: before.resume_cursor });
    const made = await write(s, 1);
    expect(ids(await read(s, fresh.resume_cursor))).toEqual(made);
  });

  it('never deletes past a younger entry, nor one that has no number yet', async () => {
    const s = await side('front');
    await write(s, 3);
    // two workers' clocks can differ: the second entry is numbered "later" than the third
    await pg.query('update platform.change_entry set sequenced_at = $2 where tenant_id = $1 and seq = 2', [
      s.id,
      new Date(clock.now().getTime() + DAY),
    ]);
    await t.db.withTenant(s.id, (tx) => recordChange(tx, registry, clock, change(uuidv7())));
    const cutoff = new Date(clock.now().getTime() + 1);
    expect(await t.db.withTenant(s.id, (tx) => purgeFeed(tx, cutoff))).toEqual({ purged: 1, more: false });
    expect(await left(s)).toBe(3);
    expect((await read(s, at(1))).data.length).toBeGreaterThanOrEqual(2);
  });

  it('works in batches: a full one comes back in a minute, and the next run is a day later', async () => {
    const s = await side('batches');
    await pg.query(
      `insert into platform.change_entry (tenant_id, seq, entity_type, entity_id, entity_version, op, origin, sequenced_at)
       select $1, g, 'contact', gen_random_uuid(), 1, 'created', 'import', $2 from generate_series(1, $3::int) g`,
      [s.id, clock.now(), FEED_PURGE_BATCH + 3],
    );
    await pg.query('update platform.feed_state set last_seq = $2 where tenant_id = $1', [
      s.id,
      FEED_PURGE_BATCH + 3,
    ]);
    clock.advance(31 * DAY);
    await arm(s);
    await drain();
    expect(await left(s)).toBe(3);
    clock.advance(FEED_PURGE_SOON_MS + 1000);
    await drain();
    expect(await left(s)).toBe(0);
    await write(s, 1);
    await pg.query('update platform.change_entry set sequenced_at = $2 where tenant_id = $1', [
      s.id,
      new Date(clock.now().getTime() - 40 * DAY),
    ]);
    expect(await arm(s)).toBe(false);
    clock.advance(DAY + 1000);
    expect(await arm(s)).toBe(true);
    await drain();
  });

  it('runs for a suspended tenant and waits for one in maintenance', async () => {
    const s = await side('suspended');
    const m = await side('maintenance');
    await write(s, 1);
    await write(m, 1);
    clock.advance(31 * DAY);
    await pg.query(`update platform.tenant set state = 'suspended' where id = $1`, [s.id]);
    await pg.query(
      `update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1`,
      [m.id],
    );
    await arm(s);
    await arm(m);
    await drain();
    expect(await left(s)).toBe(0);
    expect(await left(m)).toBe(1);
    await pg.query(`update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`, [
      m.id,
    ]);
    await drain();
    expect(await left(m)).toBe(0);
  });

  it('the composed runtime knows the kind', () => {
    expect(composeRuntime(t.db, clock).registry.get(FEED_PURGE_KIND).deadLetterOwner).toBe(
      'platform_operations',
    );
  });
});
