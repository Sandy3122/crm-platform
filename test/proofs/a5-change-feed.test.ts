// Proof A5 — change feed late commit (claude/14 section 2a; PADR-043, PADR-049, PADR-016).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { feedRules } from '../../src/app/feed-rules.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../../src/app/tenant-export.ts';
import {
  type ContactCtx,
  confirmMerge,
  createContact,
  eraseContact,
  placeContactHold,
  proposeMerge,
} from '../../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../../src/modules/conversation/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { Database, sql } from '../../src/platform/db/index.ts';
import { consumeOnce, EventBus } from '../../src/platform/events/index.ts';
import { requestExport } from '../../src/platform/export/index.ts';
import {
  CursorExpired,
  feedSequencerKind,
  purgeFeed,
  readFeed,
  recordChange,
  sequence,
} from '../../src/platform/feed/index.ts';
import { createFiles, type Files } from '../../src/platform/files/index.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import { applyDataMigration, type DataMigrationStep } from '../../src/platform/restore/index.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions, makeSession, startApi, withSession } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { showEveryEntry } from '../support/feed.ts';
import { testKeys } from '../support/identity.ts';
import { moveEarlierExport as moveTenant } from '../support/move.ts';
import { bearerCall, registerClient } from '../support/service-client.ts';

let t: TestDb;
let A: string;
let B: string;
const clock = new TestClock('2026-04-01T10:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const permissions = platformPermissions();

async function member(tenantId: string, perms: string[]): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return makeSession(t.db, tenantId, membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  A = (await makeTenant(t.db, 'Feed clinic')).tenantId;
  B = (await makeTenant(t.db, 'Other clinic')).tenantId;
});
afterAll(async () => t?.dispose());

const change = (entityId: string, origin: Parameters<typeof recordChange>[3]['origin'] = 'user') => ({
  entityType: 'contact' as const,
  entityId,
  entityVersion: 1,
  op: 'created' as const,
  origin,
  correlationId: entityId,
});

/** Cursors of a tenant's own feed, as the route writes them (they carry the feed's id, M12-10). */
async function cursorsOf(tenantId: string): Promise<(seq: string) => string> {
  const { feed_id } = await t.db.withTenant(tenantId, (tx) =>
    tx.db.selectFrom('platform.feed_state').select('feed_id').executeTakeFirstOrThrow(),
  );
  return (seq) => Buffer.from(`${feed_id}.${seq}`, 'utf8').toString('base64url');
}

// The numbering watermark is cluster-wide (a transaction anywhere delays it, by design), so a test that
// shares PostgreSQL with other test files waits until nothing is left waiting instead of guessing a count.
async function sequenceUntilDrained(timeoutMs = 20_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let total = 0;
  for (;;) {
    const r = await t.db.withTenant(A, (tx) => sequence(tx, clock));
    total += r.numbered;
    if (r.waiting === 0) return total;
    if (Date.now() > deadline)
      throw new Error(`feed still has ${r.waiting} entries waiting after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('A5 late commit', () => {
  it('a slow transaction that commits after a later one is still delivered: no gap behind a cursor', async () => {
    const slowId = uuidv7();
    const fastId = uuidv7();
    let releaseSlow: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowWrote: () => void = () => undefined;
    const wrote = new Promise<void>((r) => {
      slowWrote = r;
    });

    // T1 starts first (lower transaction id), writes its entry, and stays open
    const slow = t.db.withTenant(A, async (tx) => {
      await recordChange(tx, registry, clock, change(slowId));
      slowWrote();
      await gate;
    });
    await wrote;
    // T2 starts later, writes and commits first
    await t.db.withTenant(A, (tx) => recordChange(tx, registry, clock, change(fastId)));

    // the sequencer runs while T1 is still open: T2's entry must wait, or a reader would pass T1
    const during = await t.db.withTenant(A, (tx) => sequence(tx, clock));
    expect(during.numbered).toBe(0);
    let cursor = 0n;
    const seenDuring = await t.db.withTenant(A, (tx) => readFeed(tx, cursor));
    expect(seenDuring).toEqual([]);

    releaseSlow();
    await slow;
    // numbering also waits for transactions of other test files in the cluster (the watermark is cluster-wide), so
    // run until nothing is left waiting; both entries must be numbered, once, in start order
    expect(await sequenceUntilDrained()).toBe(2);
    const entries = await t.db.withTenant(A, (tx) => readFeed(tx, cursor));
    expect(entries.map((e) => e.entity_id)).toEqual([slowId, fastId]);
    expect(entries.map((e) => e.seq)).toEqual(['1', '2']);
    cursor = BigInt(entries.at(-1)?.seq ?? '0');
    expect(await t.db.withTenant(A, (tx) => readFeed(tx, cursor))).toEqual([]);
  });

  it('under concurrent writers, every committed entry is numbered once, without gaps', async () => {
    const ids = Array.from({ length: 60 }, () => uuidv7());
    await Promise.all(
      ids.map((id, i) =>
        t.db
          .withTenant(A, async (tx) => {
            await recordChange(tx, registry, clock, change(id));
            await sql`select pg_sleep(${(i % 5) * 0.01})`.execute(tx.db);
            if (i % 7 === 0) throw new Error('rolled back on purpose');
          })
          .catch(() => undefined),
      ),
    );
    const total = await sequenceUntilDrained();
    const all = await t.db.withTenant(A, (tx) => readFeed(tx, 0n, 10_000));
    const seqs = all.map((e) => Number(e.seq));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // 1..n, no gap, no duplicate
    const committed = ids.filter((_, i) => i % 7 !== 0);
    expect(all.filter((e) => committed.includes(e.entity_id))).toHaveLength(committed.length);
    expect(all.some((e) => ids.filter((_, i) => i % 7 === 0).includes(e.entity_id))).toBe(false);
    expect(total).toBe(committed.length);
  });
});

describe('A5 origins, contents, cursor expiry, pause', () => {
  it('restore- and migration-origin entries appear in the feed but never become business events', async () => {
    const restored = uuidv7();
    const migrated = uuidv7();
    await t.db.withTenant(A, async (tx) => {
      await recordChange(tx, registry, clock, change(restored, 'restore'));
      await recordChange(tx, registry, clock, change(migrated, 'migration'));
    });
    await sequenceUntilDrained();
    const entries = await t.db.withTenant(A, (tx) => readFeed(tx, 0n, 10_000));
    expect(entries.find((e) => e.entity_id === restored)?.origin).toBe('restore');
    expect(entries.find((e) => e.entity_id === migrated)?.origin).toBe('migration');

    const bus = new EventBus(registry, clock);
    await expect(
      t.db.withTenant(A, (tx) =>
        bus.emit(tx, {
          type: 'contact.created',
          origin: 'restore' as never,
          entityType: 'contact',
          entityId: restored,
          entityVersion: 1,
          correlationId: restored,
        }),
      ),
    ).rejects.toThrow(/never emits business events/);
  });

  it('entries carry no personal data: the table holds IDs, versions and codes only', async () => {
    const su = await t.raw('postgres');
    const cols = (
      await su.query(`select column_name, data_type from information_schema.columns
                                   where table_schema = 'platform' and table_name = 'change_entry' order by ordinal_position`)
    ).rows;
    expect(cols.map((c) => `${c.column_name}:${c.data_type}`)).toEqual([
      'tenant_id:uuid',
      'id:uuid',
      'xid:xid8',
      'seq:bigint',
      'entity_type:text',
      'entity_id:uuid',
      'entity_version:bigint',
      'op:text',
      'origin:text',
      'created_at:timestamp with time zone',
      'sequenced_at:timestamp with time zone',
      'merged_into:uuid',
    ]);
    const texts = (await su.query(`select distinct entity_type, op, origin from platform.change_entry`)).rows;
    for (const r of texts) for (const v of Object.values(r)) expect(String(v)).toMatch(/^[a-z_]{1,40}$/);
  });

  it('a cursor older than the retention gets cursor_expired (410), never a silent skip', async () => {
    const su = await t.raw('postgres');
    await su.query(`update platform.change_entry set sequenced_at = '2026-01-01' where seq <= 3`);
    await t.db.withTenant(A, (tx) => purgeFeed(tx, new Date('2026-03-01')));
    await expect(t.db.withTenant(A, (tx) => readFeed(tx, 1n))).rejects.toBeInstanceOf(CursorExpired);
    const fromPurgePoint = await t.db.withTenant(A, (tx) => readFeed(tx, 3n));
    expect(fromPurgePoint[0]?.seq).toBe('4');
  });

  it('M1-17: an expired cursor reaches the client of the real GET /v1/changes route as HTTP 410 cursor_expired, not a 500, and a read from the purge point continues', async () => {
    const api = await startApi(new Database(t.config), clock, { permissions, feedRules: showEveryEntry });
    try {
      const cookie = await member(A, ['changes.view']);
      const encode = await cursorsOf(A);
      const expired = await fetch(`${api.base}/v1/changes?cursor=${encode('1')}`, withSession(cookie));
      expect(expired.status).toBe(410);
      expect(((await expired.json()) as { code: string }).code).toBe('cursor_expired');

      const resumed = await fetch(`${api.base}/v1/changes?cursor=${encode('3')}`, withSession(cookie));
      expect(resumed.status).toBe(200);
      const body = (await resumed.json()) as { data: { id: string }[] };
      expect(body.data.length).toBeGreaterThan(0);
    } finally {
      await api.stop();
    }
  });

  it('M1-17: GET /v1/changes refuses a caller without changes.view', async () => {
    const api = await startApi(new Database(t.config), clock, { permissions, feedRules: showEveryEntry });
    try {
      const cookie = await member(A, []);
      const res = await fetch(`${api.base}/v1/changes`, withSession(cookie));
      expect(res.status).toBe(403);
    } finally {
      await api.stop();
    }
  });

  it("M1-17: GET /v1/changes is per tenant, even with overlapping seq numbers and each tenant's own purge point", async () => {
    // B gets its own entries, numbered independently, so B's seq range overlaps A's (both start at 1).
    const bId = uuidv7();
    await t.db.withTenant(B, (tx) => recordChange(tx, registry, clock, change(bId)));
    await t.db.withTenant(B, async (tx) => {
      let waiting = 1;
      while (waiting > 0) ({ waiting } = await sequence(tx, clock));
    });

    const api = await startApi(new Database(t.config), clock, { permissions, feedRules: showEveryEntry });
    try {
      const cookieB = await member(B, ['changes.view']);
      const res = await fetch(`${api.base}/v1/changes`, withSession(cookieB));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((e) => e.id)).toEqual([bId]);

      // A's purge point is at seq 3 (set earlier in this file); B never purged, so the same cursor is not expired.
      const encode = await cursorsOf(B);
      const notExpiredForB = await fetch(
        `${api.base}/v1/changes?cursor=${encode('1')}`,
        withSession(cookieB),
      );
      expect(notExpiredForB.status).toBe(200);
    } finally {
      await api.stop();
    }
  });

  it('M1-17: a cursor past the signed bigint range answers 400, not a database overflow 500', async () => {
    const api = await startApi(new Database(t.config), clock, { permissions, feedRules: showEveryEntry });
    try {
      const cookie = await member(A, ['changes.view']);
      const tooBig = Buffer.from('99999999999999999999', 'utf8').toString('base64url');
      const res = await fetch(`${api.base}/v1/changes?cursor=${tooBig}`, withSession(cookie));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('bad_request');
    } finally {
      await api.stop();
    }
  });

  it('M1-17: inserting an unknown entity_type fails the entity_type CHECK', async () => {
    await expect(
      t.db.withTenant(A, (tx) =>
        tx.db
          .insertInto('platform.change_entry')
          .values({
            entity_type: 'not_a_real_entity',
            entity_id: uuidv7(),
            entity_version: 1,
            op: 'created',
            origin: 'user',
          })
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('the sequencer runs while the tenant is paused (maintenance), through the work queue', async () => {
    const su = await t.raw('postgres');
    await su.query(`update platform.tenant set mode = 'maintenance' where id = $1`, [A]);
    const id = uuidv7();
    await t.db.withTenant(A, (tx) => recordChange(tx, registry, clock, change(id, 'restore')));
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'seq', concurrency: 2 });
    // a run that finds entries behind a still-open transaction (cluster-wide) reschedules itself 1 s later
    let entries = await t.db.withTenant(A, (tx) => readFeed(tx, 3n, 10_000));
    for (let i = 0; i < 400 && !entries.some((e) => e.entity_id === id); i++) {
      await pool.runOnce();
      clock.advance(1_000);
      entries = await t.db.withTenant(A, (tx) => readFeed(tx, 3n, 10_000));
      if (!entries.some((e) => e.entity_id === id)) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(entries.find((e) => e.entity_id === id)?.seq).toBeTruthy();
    await su.query(`update platform.tenant set mode = 'normal' where id = $1`, [A]);
  });

  it('the sequencer runs while the tenant is paused (suspended), through the work queue', async () => {
    const su = await t.raw('postgres');
    await su.query(`update platform.tenant set state = 'suspended' where id = $1`, [A]);
    const id = uuidv7();
    await t.db.withTenant(A, (tx) => recordChange(tx, registry, clock, change(id, 'restore')));
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'seq2', concurrency: 2 });
    // a run that finds entries behind a still-open transaction (cluster-wide) reschedules itself 1 s later
    let entries = await t.db.withTenant(A, (tx) => readFeed(tx, 3n, 10_000));
    for (let i = 0; i < 400 && !entries.some((e) => e.entity_id === id); i++) {
      await pool.runOnce();
      clock.advance(1_000);
      entries = await t.db.withTenant(A, (tx) => readFeed(tx, 3n, 10_000));
      if (!entries.some((e) => e.entity_id === id)) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(entries.find((e) => e.entity_id === id)?.seq).toBeTruthy();
    await su.query(`update platform.tenant set state = 'active' where id = $1`, [A]);
  });
});

describe('outbox: events and their consumers', () => {
  it('an event and its consumer items commit or roll back with the business change; consumers run once', async () => {
    const reg = new WorkRegistry();
    const effects: string[] = [];
    reg.register({
      name: 'test.reminder_consumer',
      pool: 'b',
      priority: 1,
      orderingKey: 'none',
      expiry: { kind: 'after', ms: 3_600_000 },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000 },
      leaseMs: 30_000,
      timeoutMs: 5_000,
      deadLetterOwner: 'platform_operations',
      handler: async (ctx) => {
        const { refId } = await ctx.details();
        await ctx.inTenant(async (tx) => {
          await consumeOnce(tx, 'reminders', String(refId), async () => {
            effects.push(String(refId));
          });
          await consumeOnce(tx, 'reminders', String(refId), async () => {
            effects.push('DUPLICATE');
          });
          await ctx.completeIn(tx);
        });
        return { status: 'done' };
      },
    });
    const bus = new EventBus(reg, clock);
    bus.subscribe({
      consumer: 'reminders',
      eventTypes: ['booking.scheduled'],
      kind: 'test.reminder_consumer',
    });
    const ev = (entityId: string) => ({
      type: 'booking.scheduled',
      origin: 'user' as const,
      entityType: 'booking',
      entityId,
      entityVersion: 1,
      correlationId: entityId,
    });

    await expect(
      t.db.withTenant(A, async (tx) => {
        await bus.emit(tx, ev(uuidv7()));
        throw new Error('business change failed');
      }),
    ).rejects.toThrow();
    const kept = uuidv7();
    const eventId = await t.db.withTenant(A, (tx) => bus.emit(tx, ev(kept)));
    await t.db.withTenant(A, (tx) => bus.emit(tx, { ...ev(uuidv7()), type: 'contact.updated' })); // nobody subscribed

    await new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'c', concurrency: 4 }).runOnce();
    expect(effects).toEqual([eventId]);
  });
});

// ---- A5 (1), M11-13: the real write paths of the restore and migration origins ------------------------------------------
// The platform-level proof above writes the entries itself. These two run the real tools: the tenant move
// (src/platform/restore, origin `restore`) and the migration-origin writer (applyDataMigration, origin `migration`).
// Synthetic data only; their own tenants, files folder and runtime, so the tenants above are untouched.
describe('A5 (1): real restore and migration write paths (M11-13)', () => {
  const rt = buildRuntime(clock);
  const keys = testKeys();
  const catalogue = registerConversationPermissions(platformPermissions());
  let dir = '';
  let files: Files;
  let S = '';
  let N = '';
  let sourceMember = '';
  const contactIds: string[] = [];
  const restoreDeps = () => ({ db: t.db, clock, registry: rt.registry, files });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'crm-a5-restore-'));
    files = createFiles({ dir, encryptionKey: randomBytes(32) });
    registerTenantExport(rt.registry, { db: t.db, clock, files });
    registerRestoreRebuildKinds(rt.registry);
    const s = await makeTenant(t.db, 'A5 move source');
    S = s.tenantId;
    N = (await makeTenant(t.db, 'A5 move target')).tenantId;
    const m = await addStaffMember(t.db, keys, { tenantId: S, email: `a5-move-${uuidv7()}@example.invalid` });
    sourceMember = m.membershipId;
    await grantPermissions(t.db, S, { kind: 'membership', id: sourceMember }, [
      'export.run',
      'health_data.view',
      'sensitive_data.view',
      'revenue.view',
      'conversations.view',
    ]);
    await t.db.withTenant(S, async (tx) => {
      for (const name of ['Wrenfield Testperson', 'Ostrava Sampleton'])
        contactIds.push(
          (
            await createContact(
              {
                tx,
                clock,
                registry: rt.registry,
                actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
                origin: 'user',
              },
              { name, locationId: s.locationIds[0] as string },
            )
          ).id,
        );
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const events = (tenantId: string) =>
    t.db.withTenant(tenantId, async (tx) =>
      Number(
        (await sql<{ n: number }>`select count(*)::int as n from platform.business_event`.execute(tx.db))
          .rows[0]?.n,
      ),
    );
  const contactEntries = (tenantId: string) =>
    t.db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['entity_id', 'origin'])
        .where('entity_type', '=', 'contact')
        .orderBy('entity_id')
        .orderBy('origin')
        .execute(),
    );

  it('a tenant move writes one feed entry per moved row with origin restore, and no business event', async () => {
    const { id } = await t.db.withTenant(S, (tx) =>
      requestExport(
        tx,
        { registry: rt.registry, clock },
        { membershipId: sourceMember, correlationId: uuidv7() },
      ),
    );
    for (let i = 0; i < 5; i++)
      await new WorkerPool(t.db, rt.registry, clock, {
        pool: 'd',
        workerId: 'a5-export',
        concurrency: 2,
        holdsPermission: (tx, membershipId, permission, locationId) =>
          createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
            permission,
            locationId ?? undefined,
          ),
      }).runOnce();
    // an operator put both tenants in maintenance (the move's precondition)
    const root = await t.raw('postgres');
    await root.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = $1 where id = any($2)",
      [clock.now(), [S, N]],
    );
    const before = await events(N);
    await moveTenant(restoreDeps(), { fromTenantId: S, exportId: id, toTenantId: N, confirm: true });
    const entries = await contactEntries(N);
    expect(entries.map((e) => [e.entity_id, e.origin])).toEqual(
      [...contactIds].sort().map((c) => [c, 'restore']),
    );
    expect(await events(N)).toBe(before);
  });

  it('the migration-origin writer writes one feed entry per changed row with origin migration, and no business event', async () => {
    const step: DataMigrationStep = {
      name: 'a5.contact_touch',
      since: 1,
      entity: 'contacts',
      feed: 'contact',
      reads: [],
      async apply(tx, ids) {
        const r = await tx.db
          .updateTable('contact.contact')
          .set((eb) => ({ version: eb('version', '+', 1) }))
          .where('id', 'in', [...ids])
          .returning(['id', 'version'])
          .execute();
        return r.map((x) => ({ id: x.id, version: Number(x.version) }));
      },
    };
    const before = await events(N);
    expect(
      await applyDataMigration(restoreDeps(), {
        tenantId: N,
        step,
        ids: contactIds,
        correlationId: uuidv7(),
      }),
    ).toBe(contactIds.length);
    const entries = await contactEntries(N);
    expect(entries.filter((e) => e.origin === 'migration').map((e) => e.entity_id)).toEqual(
      [...contactIds].sort(),
    );
    expect(entries.filter((e) => e.origin === 'restore')).toHaveLength(contactIds.length);
    expect(await events(N)).toBe(before);
  });
});

// Per record type and per kind of caller, against each record's own GET: test/feed-visibility.test.ts.
describe('A5 (2): a partner client reads only the entries of records it may see', () => {
  it('a client for one Location pages the whole feed of real writes: its own records and what is gone, never the rest', async () => {
    const rt = composeRuntime(t.db, clock);
    const tenant = await makeTenant(t.db, 'A5 partner clinic');
    const here = tenant.locationIds[0] as string;
    const run = <R>(fn: (c: ContactCtx) => Promise<R>) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        fn({
          tx,
          clock,
          registry: rt.registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'user',
        }),
      );
    const there = await run(async ({ tx }) => {
      const l = await tx.db
        .insertInto('platform.location')
        .values({ name: 'Other', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return l.id;
    });
    const person = (name: string, locationId: string) =>
      run((c) => createContact(c, { name, locationId })).then((c) => c.id);
    const mine = await person('Mine Testperson', here);
    const elsewhere: string[] = [];
    for (let i = 0; i < 6; i++) elsewhere.push(await person(`Elsewhere ${i}`, there));
    const held = await person('Held Testperson', here);
    const loser = await person('Double Testperson', here);
    const gone = await person('Gone Testperson', there);
    await run((c) => placeContactHold(c, held, { reason: 'dispute', reviewOn: '2026-10-01' }));
    const survivor = elsewhere[0] as string;
    const request = await run((c) => proposeMerge(c, { loserId: loser, survivorId: survivor }));
    await run((c) => confirmMerge(c, request.id));
    const all = ['contacts.view', 'retention_hold.view', 'retention.manage', 'locations.view'];
    const grants = new Grants(all.map((permission) => ({ permission, scope: { type: 'tenant' as const } })));
    await run((c) => eraseContact(c, gone, { keys: fingerprintKeys(randomBytes(32)), grants }));
    for (let waiting = 1; waiting > 0; )
      ({ waiting } = await t.db.withTenant(tenant.tenantId, (tx) => sequence(tx, clock)));

    const client = await registerClient(t.db, tenant, { permissions: ['changes.view'] });
    const actor = { kind: 'service_client' as const, id: client.id };
    await grantPermissions(t.db, tenant.tenantId, actor, ['contacts.view'], here);
    const api = await startApi(t.db, clock, {
      permissions: buildPermissionCatalogue(),
      feedRules,
    });
    try {
      const token = await api.token({ tenantId: tenant.tenantId, clientId: client.clientId });
      const seen: string[][] = [];
      let empty = 0;
      for (let cursor: string | null = ''; cursor !== null; ) {
        const res = await bearerCall(
          api,
          token,
          'GET',
          `/v1/changes?limit=2${cursor && `&cursor=${cursor}`}`,
        );
        expect(res.status).toBe(200);
        const p = (await res.json()) as {
          data: { id: string; change_type: string; merged_into?: string | null }[];
          next_cursor: string | null;
        };
        if (p.data.length === 0) empty++;
        for (const e of p.data)
          seen.push([e.change_type, e.id, ...(e.merged_into === undefined ? [] : [String(e.merged_into)])]);
        cursor = p.next_cursor;
      }
      expect(seen).toEqual([
        ['created', mine],
        ['removed_from_scope', held],
        ['merged', loser, 'null'],
        ['erased', gone],
      ]);
      expect(empty).toBeGreaterThan(0); // pages with nothing to show did not stop the reader
    } finally {
      await api.stop();
    }
  });
});
