// The starting rows of what a business keeps of a visit (M16-03a; PADR-017, 051, 101): the nine standard UTM names and the
// four click names a business starts with, kept and editable, and the three starting source rules (gclid, gbraid and wbraid
// count as Google Ads; none for fbclid, which unpaid Facebook links carry too).
//
//  * Safe to run twice and from two places at once (a per-tenant advisory lock, `on conflict do nothing`). A name the business
//    ignored stays ignored. A starting rule is written only by the run that wrote its name, so a rule the business deleted
//    never comes back.
//  * A new business gets them at set-up (`finishTenant`, its own transaction). A business made before M16 gets them from one
//    work item (`inquiry.tracking_setup`), armed by the worker's hourly check while a standard name is missing. Until it ran,
//    the intake uses the same names and rules from this file (M16-03a part 2), so the first lead keeps its UTM values.
//  * Origin `parameter_change`: an audit entry with a count, no business event and no change-feed entry.
import { type ActorType, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { SourceRuleCategory } from '../../platform/db/schema.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../../platform/tenancy/suspension.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { STANDARD_CLICK_NAMES, STANDARD_URL_VALUES } from './visit.ts';

export const TRACKING_SETUP_KIND = 'inquiry.tracking_setup';
const DEDUPE_KEY = 'tracking_setup';
/** the advisory lock of this set-up, per tenant (`hashtextextended(tenant, 1603)`) */
const LOCK_SEED = 1603;
const DAY_MS = 86_400_000;

/** The names every business starts with: the nine UTM names, then the four click names. */
export const STANDARD_TRACKING_NAMES: readonly string[] = [...STANDARD_URL_VALUES, ...STANDARD_CLICK_NAMES];

/** The starting source rules: a lead whose visit carries one of these counts as Google Ads. */
export const STANDARD_SOURCE_RULES: readonly {
  urlName: string;
  match: 'present';
  category: SourceRuleCategory;
  position: number;
}[] = [
  { urlName: 'gclid', match: 'present', category: 'google_ads', position: 0 },
  { urlName: 'gbraid', match: 'present', category: 'google_ads', position: 1 },
  { urlName: 'wbraid', match: 'present', category: 'google_ads', position: 2 },
];

export interface TrackingSetupActor {
  /** the set-up job, an operator, or (M16-03a part 2) the person whose settings change needs the rows first */
  actorType: ActorType;
  actorId: string | null;
  correlationId: string;
}

/** Write the starting rows the business does not have yet; answers how many names were added. */
export async function ensureTrackingRows(
  tx: TenantTx,
  clock: Clock,
  actor: TrackingSetupActor,
): Promise<number> {
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, ${LOCK_SEED}))`.execute(
    tx.db,
  );
  const now = clock.now();
  const added = await tx.db
    .insertInto('inquiry.url_value')
    .values(
      STANDARD_TRACKING_NAMES.map((name) => ({
        name,
        label: null,
        state: 'kept' as const,
        standard: true,
        created_at: now,
        updated_at: now,
      })),
    )
    .onConflict((oc) => oc.columns(['tenant_id', 'name']).doNothing())
    .returning('name')
    .execute();
  if (added.length === 0) return 0;
  const newNames = new Set(added.map((r) => r.name));
  const rules = STANDARD_SOURCE_RULES.filter((r) => newNames.has(r.urlName));
  if (rules.length > 0)
    await tx.db
      .insertInto('inquiry.source_rule')
      .values(
        rules.map((r) => ({
          url_name: r.urlName,
          match: r.match,
          pattern: null,
          category: r.category,
          position: r.position,
          standard: true,
          created_at: now,
          updated_at: now,
        })),
      )
      .execute();
  await audit(tx, {
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'tracking.standard_values_added',
    correlationId: actor.correlationId,
    data: { origin: 'parameter_change', count: added.length },
  });
  return added.length;
}

/**
 * The worker's hourly call for each runnable tenant: arms the set-up while a standard name is missing (the application never
 * deletes one, so once it ran this answers false for good). Answers whether it armed one.
 */
export async function ensureTrackingSetup(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  // a run that died in the last day is not armed again every hour (platform operations look at it first); a waiting item
  // takes the new one's place (the dedupe key)
  const dayAgo = new Date(clock.now().getTime() - DAY_MS);
  const r = await sql<{ due: boolean }>`
    select (select count(*) from inquiry.url_value
             where name in (${sql.join(STANDARD_TRACKING_NAMES)})) < ${STANDARD_TRACKING_NAMES.length}
       and not exists (select 1 from platform.work_item
                        where kind = ${TRACKING_SETUP_KIND} and state = 'dead' and claimed_at > ${dayAgo}) as due`.execute(
    tx.db,
  );
  if (!r.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, { kind: TRACKING_SETUP_KIND, correlationId, dedupeKey: DEDUPE_KEY });
  return true;
}

export function trackingSetupKind(deps: { clock: Clock }): WorkKind {
  return {
    name: TRACKING_SETUP_KIND,
    // a few rows in the tenant's own tables, no vendor call
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late run writes the same starting rows; until then the code gives them',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const ran = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        if ((await clearingStandingIn(tx)) !== 'normal') return false;
        if (!(await ctx.stillClaimedIn(tx))) return true; // the pool records "fenced"
        await ensureTrackingRows(tx, deps.clock, { actorType: 'system', actorId: null, correlationId });
        await ctx.completeIn(tx);
        return true;
      });
      // the hourly check arms a fresh item once the business is open again
      return ran ? { status: 'done' } : { status: 'dropped', reason: 'tenant_paused' };
    },
  };
}
