// What became of the old clinic's Meta leads that are not in the new tenant of a move (M12-02e; PADR-045). The first sweep after the
// opening asks Meta for the leads MADE in the 48 hours before it. So the line between "comes by itself" and "never comes" is
// 48 hours before the OPENING, not before the command that connected the Page: connect-target counts as if the tenant were opened
// at once, and the opening command counts again (tools/ops/tenant-lifecycle.ts). Later than that when another clinic had the Page in
// between: the sweep's own start function says from when on it asks. Reads only; ids, counts and times.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { SWEEP_LOOKBACK_MS } from '../inbound/sweep.ts';
import { createSweepStart } from '../leadads/index.ts';
import { type ConnectionGap, connectionGapIn } from '../tenancy/connection-gap.ts';
import { moveBeingOpened } from '../tenancy/moved-out.ts';
import { sourceConnections } from './release-connections.ts';

/** The Inquiry module's part; each call is made in the tenant transaction it is given. */
export interface MovedLeadsPort {
  /** provider lead id -> the Inquiry made from it (a lead whose person was erased has none) */
  inquiriesOfLeads(tx: TenantTx, leadIds: readonly string[]): Promise<Map<string, string>>;
  /** which of these Inquiries this tenant has */
  existingInquiries(tx: TenantTx, inquiryIds: readonly string[]): Promise<Set<string>>;
}

export interface LeadsLeft {
  /** not in the target, and young enough: the first sweep brings them */
  toSweep: number;
  /** inbox ids of the old clinic: not in the target and too old for the sweep, processed there or not. Nothing brings these */
  notComing: string[];
  /** processed, with no Inquiry left, and young enough: maybe a person who was erased. The sweep may bring them back (M12-02f) */
  maybeErased: number;
}

const BATCH = 500;
/** The first sweep runs some minutes after the opening. A lead this close to the line is called lost: a name too many, not too few. */
const SWEEP_START_MS = 15 * 60_000;

/** The old clinic's stored leads of one Page, over every connection it had with it. */
export const leadsOfPage = (tx: TenantTx, pageId: string) =>
  tx.db
    .selectFrom('inbound.inbox as e')
    .innerJoin('inbound.route as r', 'r.id', 'e.route_id')
    .where('e.system', '=', 'meta_leadgen')
    .where('r.system', '=', 'meta_leadgen')
    .where('r.external_id', '=', pageId);

export async function leadsLeft(
  d: { db: Database; leads: MovedLeadsPort },
  i: { from: string; to: string },
  /** swept: the target has this Page, so its sweep runs; false: the Page was given up, nothing comes */
  page: { pageId: string; swept: boolean },
  opening: Date,
): Promise<LeadsLeft> {
  const since = new Date(opening.getTime() - SWEEP_LOOKBACK_MS);
  const { from: start } = await createSweepStart(d.db)({
    tenantId: i.to,
    pageExternalId: page.pageId,
    since,
  });
  const line = Math.max(start.getTime(), since.getTime() + SWEEP_START_MS);
  const out: LeadsLeft = { toSweep: 0, notComing: [], maybeErased: 0 };
  for (let after: string | undefined; ; ) {
    const from = after;
    const { rows, made } = await d.db.withTenant(i.from, async (tx) => {
      let q = leadsOfPage(tx, page.pageId).select([
        'e.id',
        'e.vendor_event_id',
        'e.processed',
        'e.received_at',
        // Meta's own time of the lead (seconds), in the webhook's pointer and the sweep's alike; gone once the payload was cleared
        sql<string | null>`e.payload->>'created_time'`.as('made_at'),
      ]);
      if (from !== undefined) q = q.where('e.id', '>', from);
      const list = await q.orderBy('e.id').limit(BATCH).execute();
      return {
        rows: list,
        made: await d.leads.inquiriesOfLeads(
          tx,
          list.map((r) => r.vendor_event_id),
        ),
      };
    });
    if (rows.length === 0) return out;
    const { here, stored } = await d.db.withTenant(i.to, async (tx) => ({
      here: await d.leads.existingInquiries(tx, [...made.values()]),
      stored: new Set(
        (
          await tx.db
            .selectFrom('inbound.inbox')
            .select('vendor_event_id')
            .where('system', '=', 'meta_leadgen')
            .where(
              'vendor_event_id',
              'in',
              rows.map((r) => r.vendor_event_id),
            )
            .execute()
        ).map((r) => r.vendor_event_id),
      ),
    }));
    for (const r of rows) {
      const inquiry = made.get(r.vendor_event_id);
      if (stored.has(r.vendor_event_id) || (inquiry !== undefined && here.has(inquiry))) continue;
      const seconds = Number(r.made_at ?? Number.NaN);
      const madeAt = Number.isFinite(seconds) ? seconds * 1000 : r.received_at.getTime();
      const comes = page.swept && madeAt > line;
      if (r.processed && inquiry === undefined) {
        if (comes) out.maybeErased++;
      } else if (comes) out.toSweep++;
      else out.notComing.push(r.id);
    }
    after = rows.at(-1)?.id;
  }
}

const livePages = async (db: Database, tenantId: string): Promise<Set<string>> =>
  new Set(
    (
      await db.withTenant(tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.meta_page_connection')
          .select('page_id')
          .where('status', 'in', ['active', 'paused'])
          .execute(),
      )
    ).map((r) => r.page_id),
  );

export interface OpenUntil {
  /** opened before this, the first sweep finds every lead of the gap that it can find */
  openBefore: Date;
  /** another clinic had a Page during the gap: leads made before this are not found by the sweep; null: from the gap's start on */
  leadsFrom: Date | null;
  /** that other clinic is itself in a move: `leadsFrom` is when this tenant connected the Page, not when the other one stopped */
  otherInMove: boolean;
}
/** Until when the target must be open, by the sweep's own start function. */
export async function openUntil(db: Database, to: string, gap: ConnectionGap): Promise<OpenUntil> {
  const start = createSweepStart(db);
  let from = gap.startedAt;
  let otherInMove = false;
  for (const pageExternalId of await livePages(db, to)) {
    const s = await start({ tenantId: to, pageExternalId, since: gap.startedAt });
    if (s.from.getTime() > from.getTime()) ({ from, otherInMove } = s);
  }
  return {
    openBefore: new Date(gap.startedAt.getTime() + SWEEP_LOOKBACK_MS),
    leadsFrom: from.getTime() > gap.startedAt.getTime() ? from : null,
    otherInMove,
  };
}

/** For the opening of the target of a move, the first time only: what its first sweep will not bring. Null for any other tenant. */
export async function leadsAtOpening(
  d: { db: Database; leads: MovedLeadsPort },
  to: string,
  opening: Date,
): Promise<{ until: OpenUntil | null; pages: { id: string; leads: LeadsLeft }[] } | null> {
  const from = (await moveBeingOpened(d.db, to))?.source;
  if (from === undefined) return null;
  const gap = await d.db.withTenant(to, connectionGapIn);
  const live = await livePages(d.db, to);
  const pages = [];
  for (const p of (await sourceConnections(d.db, from, gap)).pages)
    pages.push({
      id: p.id,
      leads: await leadsLeft(d, { from, to }, { pageId: p.pageId, swept: live.has(p.pageId) }, opening),
    });
  return { until: gap && gap.pages.length > 0 ? await openUntil(d.db, to, gap) : null, pages };
}
