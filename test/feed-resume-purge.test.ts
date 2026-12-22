// M12-10: the feed's resume position and its 30-day purge (PADR-043, PADR-049), through the real GET /v1/changes and the
// real work queue on PostgreSQL. The platform clock runs in 2032, far from the database's own now(). Synthetic data only.
import { spawnSync } from 'node:child_process';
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
  renewFeeds,
  sequence,
} from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { showEveryEntry } from './support/feed.ts';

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
  api = await startApi(new Database(t.config), clock, {
    permissions: platformPermissions(),
    feedRules: showEveryEntry,
    logSink: (l) => lines.push(l),
  });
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
const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
/** a cursor of the side's own feed */
async function at(s: Side, seq: number): Promise<string> {
  const r = await pg.query('select feed_id from platform.feed_state where tenant_id = $1', [s.id]);
  return encode(`${r.rows[0].feed_id}.${seq}`);
}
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
    expect((await get(s, await at(s, 2))).status).toBe(200);
    const res = await get(s, await at(s, 3));
    expect(res.status).toBe(410);
    expect(((await res.json()) as { code: string }).code).toBe('cursor_expired');
  });
});

describe('the feed id in the cursor', () => {
  const code = async (res: Response) => [res.status, ((await res.json()) as { code: string }).code];

  it('a database put back to an earlier point: after the renewal an old cursor is 410, though the feed has passed its number', async () => {
    const s = await side('put back');
    const other = await side('not named');
    await write(s, 5);
    const old = (await read(s)).resume_cursor; // position 5
    // the database goes back to entry 2, then four other changes take the numbers 3 to 6
    await pg.query('delete from platform.change_entry where tenant_id = $1 and seq > 2', [s.id]);
    await pg.query('update platform.feed_state set last_seq = 2 where tenant_id = $1', [s.id]);
    await write(s, 4);
    const kept = (await read(other)).resume_cursor;
    const done = await renewFeeds(t.db, {
      tenantIds: [s.id],
      operator: 'ops',
      ticket: 'OPS-1',
      correlationId: uuidv7(),
    });
    expect(done).toEqual([{ tenantId: s.id }]);
    expect(await code(await get(s, old))).toEqual([410, 'cursor_expired']);
    const all = await read(s);
    expect(all.data).toHaveLength(6);
    expect((await read(s, all.resume_cursor)).data).toEqual([]);
    expect((await get(other, kept)).status).toBe(200); // only the named tenant
    const audits = await pg.query(
      `select tenant_id, data from platform.audit_log where action = 'feed.renewed' and tenant_id = any($1)`,
      [[s.id, other.id]],
    );
    expect(audits.rows).toEqual([{ tenant_id: s.id, data: { operator: 'ops', ticket: 'OPS-1' } }]);
  });

  it('the operator command changes nothing without --confirm, renews the named feed with it, and refuses an unknown tenant', async () => {
    const s = await side('command');
    const other = await side('command other');
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ['tools/ops/renew-feed.ts', '--operator', 'ops', '--ticket', 'OPS-2', ...args],
        {
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            PATH: process.env.PATH ?? '',
            NODE_ENV: 'test',
            CRM_DB_HOST: t.config.host,
            CRM_DB_PORT: String(t.config.port),
            CRM_DB_NAME: t.name,
            CRM_DB_PASSWORD: DB_PASSWORD,
          },
        },
      ).status;
    const [mine, theirs] = [await at(s, 0), await at(other, 0)];
    expect(run('--tenant', s.id)).toBe(0);
    expect(await at(s, 0)).toBe(mine);
    expect(run('--tenant', uuidv7(), '--confirm')).toBe(2);
    expect(run('--tenant', s.id, '--all', '--confirm')).toBe(2);
    expect(run('--tenant', s.id, '--confirm')).toBe(0);
    expect(await at(s, 0)).not.toBe(mine);
    expect(await at(other, 0)).toBe(theirs);
    expect(run('--all', '--confirm')).toBe(0);
    expect(await at(other, 0)).not.toBe(theirs);
  });

  it("another tenant's cursor and an old bare number are 410, though the feed has passed them; nonsense is 400", async () => {
    const a = await side('own');
    const b = await side('foreign');
    await write(a, 1);
    await write(b, 3);
    const theirs = (await read(a)).resume_cursor;
    expect(await code(await get(b, theirs))).toEqual([410, 'cursor_expired']);
    expect(await code(await get(b, encode('1')))).toEqual([410, 'cursor_expired']);
    expect(await code(await get(b, encode('not.a.cursor')))).toEqual([400, 'bad_request']);
  });

  it('a tenant without a feed row reads an empty page, and its cursor is refused once there is a feed', async () => {
    const s = await side('no row');
    await pg.query('delete from platform.feed_state where tenant_id = $1', [s.id]);
    const page = await read(s);
    expect(page).toEqual({ data: [], next_cursor: null, resume_cursor: expect.any(String) });
    const said = lines.filter((l) => l.includes('"feed.missing"')).map((l) => JSON.parse(l));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ level: 'warn', ref_type: 'tenant', ref_id: s.id });
    expect((await read(s, page.resume_cursor)).data).toEqual([]);
    await pg.query('insert into platform.feed_state (tenant_id) values ($1)', [s.id]);
    expect((await get(s, page.resume_cursor)).status).toBe(410);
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

describe('the documented recovery after 410', () => {
  it('page to the end, keep the last cursor, read in full, go on: nothing changed meanwhile is missed, with a purge in between', async () => {
    const s = await side('recovery');
    await write(s, 5);
    let page = await read(s, undefined, 2);
    const first = page.resume_cursor;
    while (page.next_cursor !== null) page = await read(s, page.next_cursor, 2);
    const kept = page.resume_cursor;

    // the full read runs now; meanwhile one change is open, another is saved, and every entry read so far is purged
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let wrote: () => void = () => undefined;
    const written = new Promise<void>((r) => {
      wrote = r;
    });
    const slowId = uuidv7();
    const slow = t.db.withTenant(s.id, async (tx) => {
      await recordChange(tx, registry, clock, change(slowId));
      wrote();
      await gate;
    });
    await written;
    const fastId = uuidv7();
    await t.db.withTenant(s.id, (tx) => recordChange(tx, registry, clock, change(fastId)));
    clock.advance(31 * DAY);
    expect(await arm(s)).toBe(true);
    await drain();
    release();
    await slow;
    await number(s);

    expect(ids(await read(s, kept))).toEqual([slowId, fastId]);
    expect((await get(s, first)).status).toBe(410); // the first page's cursor: the loop the contract warns about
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
    expect((await get(s, await at(s, 2))).status).toBe(410);
    expect(ids(await read(s, await at(s, 3)))).toEqual(young);
    expect(ids(await read(s))).toEqual(young); // a new client starts at the oldest entry still kept
    expect((await read(other, await at(other, 1))).data).toHaveLength(1);
    const said = lines
      .filter((l) => l.includes('"feed.purged"') && l.includes(s.id))
      .map((l) => JSON.parse(l));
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
    const reading = get(s, await at(s, 1));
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
    expect((await read(s, await at(s, 1))).data.length).toBeGreaterThanOrEqual(2);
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
