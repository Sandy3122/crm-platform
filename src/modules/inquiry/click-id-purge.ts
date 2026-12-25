// The 90-day deletion of click ids (M16-02; PADR-101 point 9, PADR-049). Modelled on the feed purge (src/platform/feed/purge.ts).
//
//  * The seven click ids of a Lead (gclid, gbraid, wbraid, fbclid, fbc, fbp and the WhatsApp ctwa_clid) and the click time are
//    emptied 90 days after the CLICK: exactly 90 days old is due. A Lead stored with a click id always has a click time (the
//    moment it was stored when none was told). Without one (older rows, an older export) the days count from when the Lead's
//    first touch was stored (inquiry.first_touch.captured_at), which a restore and a move carry over unchanged, so a Lead loaded
//    from an old export ages out from its first day, not from the day of the load. A row with neither is due at once.
//  * M16-06: a WhatsApp click filled in from a linked thread has a click time of its own (wa_clicked_at), and its id goes 90 days
//    after it. Without one (a Lead stored with its WhatsApp click id, an older row or export) it goes with the click time, else
//    with the first touch, as before. So a Lead with a website click and a later WhatsApp click loses each id at its own time.
//  * M16-03a: the other platforms' click ids a business keeps (inquiry.touch_click_id, msclkid and ten more) are deleted 90
//    days after their click time (always set; exactly 90 days old is due), in the same runs and batches.
//  * The Meta lead id and the result seed stay: the lead id stops a Meta lead from coming in twice, the seed gives the same
//    result ids again (M16-11b). The touches and URL values stay too; they go with the person.
//  * One item per tenant and day, armed by the worker's hourly check when a row is due. A full batch comes back in a minute.
//    A dead item is said, and a fresh one is armed a day after it.
//  * Suspended: runs (deleting is what the business owes). Maintenance: waits (a restore or a move may be writing the rows) and
//    catches up after. Offboarding: does not run; the tenant's rows are deleted as a whole.
//  * Moved to another tenant (`moved_out_at`): runs in maintenance and while offboarding, because that tenant never opens again,
//    until its deletion begins (step 5). As the raw-message clearing (src/platform/inbound/raw-purge.ts): the mark is read again
//    by every run, so after a cancelled move the business is an ordinary one and its item waits like any other.
// Alerts, logs and the work item hold ids and counts only, never a click id.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { Logger, MetricsRegistry } from '../../platform/log/index.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../../platform/tenancy/suspension.ts';
import {
  enqueue,
  ranWithinADay,
  releaseForMovedOut,
  type WorkKind,
  type WorkRegistry,
} from '../../platform/work/index.ts';

export const CLICK_ID_PURGE_KIND = 'inquiry.purge_click_ids';
export const CLICK_ID_RETENTION_DAYS = 90;
export const CLICK_ID_PURGE_BATCH = 1_000;
export const CLICK_ID_PURGE_SOON_MS = 60_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'purge_click_ids';

export interface ClickIdPurgeAlert {
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function clickIdPurgeAlert(logger: Logger, metrics: MetricsRegistry): ClickIdPurgeAlert {
  const purged = metrics.counter('click_ids_purged_total');
  const dead = metrics.counter('click_id_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    purged({ tenantId, workItemId, count }) {
      purged.inc({}, count);
      line(tenantId, workItemId).info('inquiry.click_ids_purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'click_id_retention',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('inquiry.click_id_purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

const cutoffOf = (now: Date): Date => new Date(now.getTime() - CLICK_ID_RETENTION_DAYS * DAY_MS);

/** the row still holds a click id (the same text as the predicates of both partial indexes in migration 000083) */
const ANY_ID = sql`(x.ctwa_clid is not null or x.gclid is not null or x.gbraid is not null or x.wbraid is not null
  or x.fbclid is not null or x.fbc is not null or x.fbp is not null)`;

/** a website click id (all but the WhatsApp one) */
const WEB_ID = sql`(x.gclid is not null or x.gbraid is not null or x.wbraid is not null or x.fbclid is not null
  or x.fbc is not null or x.fbp is not null)`;

/**
 * The due rows (`x` the identifier row) come in three arms, each served by its own partial index (a row may be in two; it is
 * taken once):
 *  - by the click time: 90 days past it (index first_touch_identifier_click_due). Every Lead stored with a click id of a
 *    visit since M16-02 has one. A click time left without its ids is emptied with them.
 *  - M16-06, by the WhatsApp click time: 90 days past it (index first_touch_identifier_wa_click_due).
 *  - without a click time (rows written before M16-02, and loaded from an older export): 90 days past the first touch, and
 *    at once when there is none (index first_touch_identifier_click_untimed). A WhatsApp click id with its own time is not
 *    judged here.
 * What is emptied is decided per group (`webDue`, `waDue` below), so each id goes at its own time whichever arm found the row.
 */
const byClick = (cutoff: Date) => sql`
  from inquiry.first_touch_identifier x
  where (${ANY_ID} or x.clicked_at is not null) and x.clicked_at <= ${cutoff}`;
const byWaClick = (cutoff: Date) => sql`
  from inquiry.first_touch_identifier x
  where (x.ctwa_clid is not null or x.wa_clicked_at is not null) and x.wa_clicked_at <= ${cutoff}`;
const byCapture = (cutoff: Date) => sql`
  from inquiry.first_touch_identifier x
  left join inquiry.first_touch f on f.tenant_id = x.tenant_id and f.inquiry_id = x.inquiry_id
  where x.clicked_at is null and ${ANY_ID} and (${WEB_ID} or x.wa_clicked_at is null)
    and (f.captured_at is null or f.captured_at <= ${cutoff})`;
/** the website click ids and their click time are due (`t` the row, `w.captured_at` its first touch) */
const webDue = (cutoff: Date) =>
  sql<boolean>`coalesce(t.clicked_at <= ${cutoff}, w.captured_at is null or w.captured_at <= ${cutoff})`;
/** the WhatsApp click id and its click time are due: by its own time, else the click time, else the first touch */
const waDue = (cutoff: Date) =>
  sql<boolean>`coalesce(coalesce(t.wa_clicked_at, t.clicked_at) <= ${cutoff},
    w.captured_at is null or w.captured_at <= ${cutoff})`;
/** M16-03a: the other platforms' click ids (`o`), by their click time (index touch_click_id_clicked) */
const byOther = (cutoff: Date) => sql`
  from inquiry.touch_click_id o
  where o.clicked_at <= ${cutoff}`;
/** whether any row of the tenant is due */
const anyDue = (cutoff: Date) =>
  sql<boolean>`(exists (select 1 ${byClick(cutoff)}) or exists (select 1 ${byWaClick(cutoff)})
    or exists (select 1 ${byCapture(cutoff)}) or exists (select 1 ${byOther(cutoff)}))`;

/**
 * Empty the click ids of at most `batch` due rows (identifier rows and other platforms' click ids together). Nothing is waited
 * for, so this never waits in a circle with an erasure or a merge: an identifier row another transaction holds is skipped, and
 * an other platform's click id is deleted only when its lead can be held (`for key share ... skip locked`). An erasure and a
 * merge take their leads `for update` first, so their leads are skipped (the application may not lock a click id row itself: it
 * may not update one). Answers how many, and whether more may be due: a full batch, or a due row left (skipped), comes back in a
 * minute; the hourly check arms a new run while one is due, so a skipped row is never left for good.
 */
export async function purgeClickIds(
  tx: TenantTx,
  cutoff: Date,
  batch = CLICK_ID_PURGE_BATCH,
): Promise<{ purged: number; more: boolean }> {
  const r = await sql<{ n: number }>`
    with by_click as (
      select x.tenant_id, x.inquiry_id ${byClick(cutoff)} limit ${batch} for update of x skip locked
    ), by_wa_click as (
      select x.tenant_id, x.inquiry_id ${byWaClick(cutoff)}
       limit greatest(${batch}::int - (select count(*)::int from by_click), 0) for update of x skip locked
    ), by_capture as (
      select x.tenant_id, x.inquiry_id ${byCapture(cutoff)}
       limit greatest(${batch}::int - (select count(*)::int from by_click) - (select count(*)::int from by_wa_click), 0)
         for update of x skip locked
    ), due as (
      select d.tenant_id, d.inquiry_id, f.captured_at
        from (select * from by_click union select * from by_wa_click union select * from by_capture) d
        left join inquiry.first_touch f on f.tenant_id = d.tenant_id and f.inquiry_id = d.inquiry_id
    ),
    by_other as (
      select o.tenant_id, o.inquiry_id, o.name
        from inquiry.touch_click_id o
        join inquiry.inquiry i on i.tenant_id = o.tenant_id and i.id = o.inquiry_id
       where o.clicked_at <= ${cutoff}
       -- the oldest first, which also keeps the plan on index touch_click_id_clicked
       order by o.clicked_at
       limit greatest(${batch}::int - (select count(*)::int from due), 0)
         for key share of i skip locked
    ), gone as (
      update inquiry.first_touch_identifier t
         set gclid = case when ${webDue(cutoff)} then null else t.gclid end,
             gbraid = case when ${webDue(cutoff)} then null else t.gbraid end,
             wbraid = case when ${webDue(cutoff)} then null else t.wbraid end,
             fbclid = case when ${webDue(cutoff)} then null else t.fbclid end,
             fbc = case when ${webDue(cutoff)} then null else t.fbc end,
             fbp = case when ${webDue(cutoff)} then null else t.fbp end,
             clicked_at = case when ${webDue(cutoff)} then null else t.clicked_at end,
             ctwa_clid = case when ${waDue(cutoff)} then null else t.ctwa_clid end,
             wa_clicked_at = case when ${waDue(cutoff)} then null else t.wa_clicked_at end
        from due w
       where t.tenant_id = w.tenant_id and t.inquiry_id = w.inquiry_id
      returning 1
    ), other_gone as (
      delete from inquiry.touch_click_id t
       using by_other
       where t.tenant_id = by_other.tenant_id and t.inquiry_id = by_other.inquiry_id and t.name = by_other.name
      returning 1
    ) select (select count(*)::int from gone) + (select count(*)::int from other_gone) as n`.execute(tx.db);
  const purged = r.rows[0]?.n ?? 0;
  if (purged === batch) return { purged, more: true };
  // this transaction sees its own rows emptied, so a row still due here is one that was skipped
  const left = await sql<{ left: boolean }>`select ${anyDue(cutoff)} as left`.execute(tx.db);
  return { purged, more: left.rows[0]?.left === true };
}

/**
 * The worker's hourly call for each runnable tenant and each one being offboarded (where only a moved-out one is armed).
 * Arms a run when one is due; answers whether it did.
 */
export async function ensureClickIdPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  // under the lock: the deletion (step 5) takes it alone before it empties the work queue, so nothing is armed after that
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const standing = await clearingStandingIn(tx);
  if (standing === 'closed') return false;
  const movedOut = standing === 'moved_out';
  // an item armed before the move (or held by a worker that died) runs from now on
  if (movedOut) await releaseForMovedOut(tx, registry, CLICK_ID_PURGE_KIND);
  const due = await sql<{ due: boolean }>`
    select ${anyDue(cutoffOf(now))}
       and not ${ranWithinADay(CLICK_ID_PURGE_KIND, now)} as due`.execute(tx.db);
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, {
    kind: CLICK_ID_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
    runsWhenMovedOut: movedOut,
  });
  return true;
}

export function clickIdPurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: ClickIdPurgeAlert | undefined;
}): WorkKind {
  return {
    name: CLICK_ID_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still empties the same click ids' },
    // it empties click ids, which an export holds (PADR-100)
    pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true, besideExport: 'counts' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const purged = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const standing = await clearingStandingIn(tx);
        if (standing === 'closed' || standing === 'maintenance') return 'not_now' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await purgeClickIds(tx, cutoffOf(now));
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: CLICK_ID_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + CLICK_ID_PURGE_SOON_MS),
            runsWhenMovedOut: standing === 'moved_out',
          });
        await ctx.completeIn(tx);
        return r.purged;
      });
      // the worker's next hourly check arms a fresh item, held until maintenance ends
      if (purged === 'not_now') return { status: 'dropped', reason: 'tenant_paused' };
      // after the commit: a rolled-back or fenced run says nothing
      if (purged > 0)
        deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count: purged });
      return { status: 'done' };
    },
  };
}
