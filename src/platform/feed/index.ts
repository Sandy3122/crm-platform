// Change feed (PADR-043): thin entries written in the changing transaction; a per-tenant sequencer
// numbers them in a way that never skips a transaction that commits late.
//
// Rule: an entry is numbered only when its transaction ID is below the oldest transaction still
// running (pg_snapshot_xmin). Every transaction that could still add an entry with a lower ID has then
// finished, so numbers never get a gap behind a reader's cursor. The watermark is cluster-wide: a long
// transaction anywhere delays numbering (alert: oldest unsequenced entry > 60 s, PADR-059).
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { ChangeOp, FeedOrigin } from '../db/schema.ts';
import { ProblemError } from '../http/problems.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { FeedEntityType, FeedEntry } from './types.ts';

export * from './purge.ts';
export * from './renew.ts';
export * from './types.ts';
export * from './visibility.ts';

export const FEED_SEQUENCE_KIND = 'platform.feed_sequence';

export interface ChangeInput {
  entityType: FeedEntityType;
  entityId: string;
  entityVersion: number | bigint;
  op: ChangeOp;
  /** the surviving record's id; only with op `merged` (the database refuses it on any other) */
  mergedInto?: string;
  origin: FeedOrigin;
  correlationId: string;
}

/**
 * Record a change entry and make sure the tenant's sequencer will run. IDs and codes only.
 *
 * The sequencer item carries no dedupe key on purpose: a unique key makes every concurrent writer wait for the
 * first writer's commit (a unique-index conflict waits for the other transaction), so one slow transaction would
 * hold up every other write of the tenant. Duplicates are coalesced by the sequencer itself (feedSequencerKind).
 */
export async function recordChange(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  c: ChangeInput,
): Promise<void> {
  await tx.db
    .insertInto('platform.change_entry')
    .values({
      entity_type: c.entityType,
      entity_id: c.entityId,
      entity_version: c.entityVersion,
      op: c.op,
      origin: c.origin,
      merged_into: c.mergedInto ?? null,
    })
    .execute();
  await enqueue(tx, registry, clock, {
    kind: FEED_SEQUENCE_KIND,
    correlationId: c.correlationId,
    orderingKey: 'feed',
  });
}

/**
 * Record many change entries of one transaction at once (the restore tool's batches, M11-12) and make sure the tenant's
 * sequencer will run: the same entries as `recordChange` one by one, with ONE sequencer item for the batch. IDs and codes
 * only. No entries: nothing is written.
 */
export async function recordChanges(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  changes: readonly Omit<ChangeInput, 'correlationId'>[],
  correlationId: string,
): Promise<void> {
  if (changes.length === 0) return;
  await tx.db
    .insertInto('platform.change_entry')
    .values(
      changes.map((c) => ({
        entity_type: c.entityType,
        entity_id: c.entityId,
        entity_version: c.entityVersion,
        op: c.op,
        origin: c.origin,
        merged_into: c.mergedInto ?? null,
      })),
    )
    .execute();
  await enqueue(tx, registry, clock, { kind: FEED_SEQUENCE_KIND, correlationId, orderingKey: 'feed' });
}

/** The entries that were just numbered: those after `after`, up to and including `through`. */
export interface NumberedRange {
  after: bigint;
  through: bigint;
}

/**
 * Number every entry that can no longer be overtaken. Returns how many were numbered and how many wait. `onNumbered` runs in
 * the same transaction (webhook deliveries, M12-13): an entry is never numbered without what follows from it.
 */
export async function sequence(
  tx: TenantTx,
  clock: Clock,
  batch = 1000,
  onNumbered?: (range: NumberedRange) => Promise<unknown>,
): Promise<{ numbered: number; waiting: number }> {
  const state = await sql<{ last_seq: string }>`
    select last_seq from platform.feed_state for update`.execute(tx.db);
  const last = BigInt(state.rows[0]?.last_seq ?? '0');
  const r = await sql<{ n: string }>`
    with ready as (
      select id, row_number() over (order by xid, id) as rn
        from platform.change_entry
       where seq is null and xid < pg_snapshot_xmin(pg_current_snapshot())
       order by xid, id
       limit ${batch}
    ), numbered as (
      update platform.change_entry c
         set seq = ${last.toString()}::bigint + ready.rn, sequenced_at = ${clock.now()}
        from ready where c.id = ready.id
      returning c.seq
    )
    select count(*)::text as n from numbered`.execute(tx.db);
  const numbered = Number(r.rows[0]?.n ?? 0);
  if (numbered > 0) {
    await sql`update platform.feed_state set last_seq = last_seq + ${numbered}::bigint`.execute(tx.db);
    await onNumbered?.({ after: last, through: last + BigInt(numbered) });
  }
  const waiting = await sql<{ n: string }>`
    select count(*)::text as n from platform.change_entry where seq is null`.execute(tx.db);
  return { numbered, waiting: Number(waiting.rows[0]?.n ?? 0) };
}

/** A ProblemError, so the one HTTP error handler answers 410 cursor_expired (never a 500). */
export class CursorExpired extends ProblemError {
  constructor() {
    super('cursor_expired', {
      detail: 'The feed can no longer continue from this cursor; restart from a full read.',
    });
  }
}

/** A place in ONE feed: the number alone means nothing in another feed, or in this one after its numbers were put back. */
export interface FeedPosition {
  feedId: string;
  seq: string;
}

export interface FeedPage {
  entries: FeedEntry[];
  /** entries after this page are already numbered */
  hasMore: boolean;
  /** the position to go on from: the page's last entry, or where the read started when nothing came after it */
  resume: FeedPosition;
  /** the tenant has no feed row, which provisioning always makes: somebody must look */
  feedMissing: boolean;
}

/** The feed id of a tenant without a feed row. No row ever gets it, so a position with it is refused once there is one. */
const NO_FEED = '00000000-0000-0000-0000-000000000000';

/**
 * One page after `after`, and the position to go on from. Without `after` the read starts at the oldest entry still kept:
 * a new reader has missed nothing yet, so a purge must not lock it out.
 *
 * A given position is refused (`CursorExpired`) when
 *  * it belongs to another feed (another tenant, or this one before `renewFeeds`): its number says nothing here;
 *  * entries after it are purged;
 *  * it is ahead of the last number given out: waiting there would silently skip every entry until the numbers catch up.
 *
 * The purge point and the entries come from ONE statement, so from one snapshot: a purge that commits during the read
 * can never remove entries the check has just called safe. A late commit is numbered after `resume` (see the rule at
 * the top), so going on from there misses nothing.
 */
export async function readFeedPage(
  tx: TenantTx,
  after: FeedPosition | undefined,
  limit: number,
): Promise<FeedPage> {
  const r = await sql<
    { feed_id: string; last: string; purged: string } & { [K in keyof FeedEntry]: FeedEntry[K] | null }
  >`
    select s.feed_id, s.last_seq::text as last, s.purged_through_seq::text as purged, e.*
      from platform.feed_state s
      left join lateral (
        select c.seq::text as seq, c.entity_type, c.entity_id, c.entity_version::text as entity_version, c.op,
               c.origin, c.created_at::text as occurred_at, c.merged_into
          from platform.change_entry c
         where c.seq > coalesce(${after?.seq ?? null}::bigint, s.purged_through_seq)
         order by c.seq limit ${limit + 1}
      ) e on true
     order by e.seq::bigint`.execute(tx.db);
  const state = r.rows[0] ?? { feed_id: NO_FEED, last: '0', purged: '0' };
  const start = after ?? { feedId: state.feed_id, seq: state.purged };
  if (
    start.feedId !== state.feed_id ||
    BigInt(start.seq) < BigInt(state.purged) ||
    BigInt(start.seq) > BigInt(state.last)
  )
    throw new CursorExpired();
  const found = r.rows.flatMap(({ feed_id: _feed, last: _last, purged: _purged, ...e }) =>
    e.seq === null ? [] : [e as FeedEntry],
  );
  const entries = found.slice(0, limit);
  return {
    entries,
    hasMore: found.length > limit,
    resume: { feedId: start.feedId, seq: entries.at(-1)?.seq ?? start.seq },
    feedMissing: r.rows.length === 0,
  };
}

/**
 * The entries after a number of the tenant's feed as it is NOW, not filtered for any client. Only for a
 * caller that reads and forgets: a position that
 * is stored must keep its feed id, so it goes through `readFeedPage`.
 */
export async function readFeed(tx: TenantTx, afterSeq: bigint, limit = 500): Promise<FeedEntry[]> {
  const state = await tx.db.selectFrom('platform.feed_state').select('feed_id').executeTakeFirst();
  const after = { feedId: state?.feed_id ?? NO_FEED, seq: afterSeq.toString() };
  return (await readFeedPage(tx, after, limit)).entries;
}

/** The sequencer as a work kind: pool (b), runs while the tenant is paused (PADR-043, PADR-031). */
export function feedSequencerKind(
  clock: Clock,
  registry: () => WorkRegistry,
  onNumbered?: (tx: TenantTx, range: NumberedRange, correlationId: string) => Promise<unknown>,
): WorkKind {
  return {
    name: FEED_SEQUENCE_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'required',
    expiry: { kind: 'never', reason: 'numbering must eventually happen; a dropped run would stall the feed' },
    pause: { maintenance: 'run', suspended: 'run', besideExport: 'harmless' },
    retry: { maxAttempts: 20, baseDelayMs: 500, maxDelayMs: 30_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const result = await ctx.inTenant(async (tx) => {
        // Coalesce BEFORE numbering: an item visible now belongs to an entry that committed before the
        // numbering statement below takes its snapshot, so that statement sees the entry. Coalescing after
        // numbering could finish an item whose entry arrived in between, and nothing would number it.
        await tx.db
          .updateTable('platform.work_item')
          .set({ state: 'done', finished_at: clock.now(), last_error_code: null })
          .where('kind', '=', FEED_SEQUENCE_KIND)
          .where('state', '=', 'ready')
          .where('id', '<>', ctx.item.id)
          .where('not_before', '<=', clock.now())
          .execute();
        const r = await sequence(tx, clock, undefined, (range) =>
          onNumbered ? onNumbered(tx, range, ctx.item.id) : Promise.resolve(),
        );
        await ctx.completeIn(tx);
        return r;
      });
      if (result.waiting > 0) {
        // entries behind a still-running transaction: run again shortly (a new coalesced item)
        await ctx.inTenant((tx) =>
          enqueue(tx, registry(), clock, {
            kind: FEED_SEQUENCE_KIND,
            correlationId: ctx.item.id,
            orderingKey: 'feed',
            dedupeKey: 'feed',
            notBefore: new Date(clock.now().getTime() + 1000),
          }),
        );
      }
      return { status: 'done' };
    },
  };
}
