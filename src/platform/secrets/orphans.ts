// Secrets a `put` left behind (M15 C1 review). A `put` runs inside the caller's request transaction; when AWS finishes the create
// after our deadline, or the process stops between the create and the commit, the transaction rolls back and nobody knows the
// reference. The store already removes it at once when it can (aws.ts); this finds what is left.
//
// REPORT ONLY (re-audit, two HIGH): the daily check never deletes.
//  * An older program version (a rolling deployment, a rollback) does not know a newer reference column: it would take live
//    secrets for orphans and delete them for good.
//  * A restored copy or a recovery test in the same account would see secrets production made after its snapshot.
// So the check counts the tenant's secrets (of this deployment only) older than ORPHAN_GRACE_MS that no row names, and says so
// with `reason_code: secret_orphans_found` for an alarm: the count and the tenant id, never a name or a value. When the live
// catalogue shows a reference column that this program does not know, it says `secret_reference_unknown` and counts nothing.
// Removing them is the operator's command (tools/ops/secret-orphans.ts), after a look, with a recovery window.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Logger } from '../log/index.ts';
import { enqueue, ranWithinADay, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { SecretRef, SecretStore } from './index.ts';

export const SECRET_ORPHANS_KIND = 'platform.secret_orphans';
/** a secret younger than this is never counted as an orphan: its request may still write its row */
export const ORPHAN_GRACE_MS = 6 * 3_600_000;
export const ORPHANS_FOUND = 'secret_orphans_found';
export const REFERENCE_UNKNOWN = 'secret_reference_unknown';
const DEDUPE_KEY = 'secret_orphans';

/**
 * What the rows of the tenant say about these references (the tenant's own transaction): which of them a row names, and whether
 * the live catalogue has a reference column the program does not know (then `named` cannot be trusted).
 */
export type ReferenceCensus = (
  tx: TenantTx,
  refs: readonly string[],
) => Promise<{ unknownColumns: boolean; named: Set<string> }>;

export type OrphanFinding =
  | { kind: 'unknown_column' }
  | {
      kind: 'found';
      orphans: { ref: SecretRef; createdAt: Date }[];
    };

/**
 * The tenant's secrets of this deployment created before `before` that no row names. Shared by the daily report and the operator's
 * command, so both answer the same. A secret without a creation time is never an orphan. A failure throws.
 */
export async function findSecretOrphans(o: {
  secrets: SecretStore;
  tenantId: string;
  before: Date;
  census: ReferenceCensus;
  inTenant: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
}): Promise<OrphanFinding> {
  const list = o.secrets.listOwn;
  if (!list) return { kind: 'found', orphans: [] };
  const all = await list.call(o.secrets, o.tenantId);
  const old = all.filter(
    (s): s is { ref: SecretRef; createdAt: Date } =>
      s.createdAt !== undefined && s.createdAt.getTime() < o.before.getTime(),
  );
  // the census runs even when nothing is old: an unknown column is said every day, not only on a day with an orphan
  const census = await o.inTenant((tx) =>
    o.census(
      tx,
      old.map((s) => s.ref),
    ),
  );
  if (census.unknownColumns) return { kind: 'unknown_column' };
  return {
    kind: 'found',
    orphans: old.filter((s) => !census.named.has(s.ref)),
  };
}

/** The worker's hourly call for each runnable tenant: arms the day's check when none ran in the last day. */
export async function ensureSecretOrphanSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  const r = await sql<{ ran: boolean }>`select ${ranWithinADay(SECRET_ORPHANS_KIND, now)} as ran`.execute(
    tx.db,
  );
  if (r.rows[0]?.ran) return false;
  await enqueue(tx, registry, clock, { kind: SECRET_ORPHANS_KIND, correlationId, dedupeKey: DEDUPE_KEY });
  return true;
}

export function secretOrphansKind(opts: {
  secrets: SecretStore;
  census: ReferenceCensus;
  logger: Logger;
}): WorkKind {
  return {
    name: SECRET_ORPHANS_KIND,
    pool: 'd', // a store that hangs never takes a place from a customer's message
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 86_400_000 }, // the next day's check does the same
    // a move or an offboarding changes which rows name which secret: wait for them
    pause: { maintenance: 'hold', suspended: 'run', offboarding: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 300_000,
    timeoutMs: 240_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const tenantId = ctx.item.tenantId;
      const found = await findSecretOrphans({
        secrets: opts.secrets,
        tenantId,
        before: new Date(ctx.clock.now().getTime() - ORPHAN_GRACE_MS),
        census: opts.census,
        inTenant: (fn) => ctx.inTenant(fn),
      });
      const { correlationId } = await ctx.details();
      const log = opts.logger.with({ tenantId, correlationId });
      if (found.kind === 'unknown_column')
        log.warn('secrets.orphans_unknown_column', { reason_code: REFERENCE_UNKNOWN });
      else if (found.orphans.length > 0)
        log.warn('secrets.orphans_found', { reason_code: ORPHANS_FOUND, count: found.orphans.length });
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  };
}
