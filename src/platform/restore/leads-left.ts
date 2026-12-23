// What became of the old clinic's Meta leads that are not in the new tenant of a move (M12-02e; PADR-045). The first sweep after the
// opening asks Meta for the leads MADE in the 48 hours before the opening, however late it runs (../leadads/first-sweep.ts). So the
// line between "comes by itself" and "never comes" is 48 hours before the OPENING, not before the command that connected the Page:
// connect-target counts as if the tenant were opened at once, and the opening command counts again (tools/ops/tenant-lifecycle.ts).
// Later than that when another clinic had the Page in between: the sweep's own start function says from when on it asks. An hour
// after the opening `leadsNotHere` compares again (M12-02c). Reads only; ids, counts and times.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { SWEEP_LOOKBACK_MS } from '../inbound/sweep.ts';
import { firstSweeps, moveOpening } from '../leadads/first-sweep.ts';
import { createSweepStart } from '../leadads/index.ts';
import { type ConnectionGap, connectionGapIn } from '../tenancy/connection-gap.ts';
import type { EntryNext, LeadFates } from '../tenancy/entries-left.ts';
import { moveBeingOpened, moveMarkOf } from '../tenancy/moved-out.ts';
import { RestoreRefused } from './core.ts';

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
/** The list is made some seconds before the opening writes its time. A lead this close to the line is called lost: a name too many. */
const LIST_TO_OPENING_MS = 60_000;

/**
 * The old clinic's stored leads of one Page, over every connection it had with it. An entry of the type `history` is no lead: an
 * earlier load made it to carry an answer (M12-05).
 */
export const leadsOfPage = (tx: TenantTx, pageId: string) =>
  tx.db
    .selectFrom('inbound.inbox as e')
    .innerJoin('inbound.route as r', 'r.id', 'e.route_id')
    .where('e.system', '=', 'meta_leadgen')
    .where('e.event_type', '<>', 'history')
    .where('r.system', '=', 'meta_leadgen')
    .where('r.external_id', '=', pageId);

interface Fate {
  id: string;
  receivedAt: Date;
  processed: boolean;
  next: EntryNext | 'none';
}
/** What happens to each stored lead of one Page when the target opens at `opening`. */
async function eachLead(
  d: { db: Database; leads: MovedLeadsPort },
  i: { from: string; to: string },
  /** swept: the target has this Page, so its sweep runs; false: the Page was given up, nothing comes */
  page: { pageId: string; swept: boolean },
  opening: Date,
  tell: (f: Fate) => void,
): Promise<void> {
  const since = new Date(opening.getTime() - SWEEP_LOOKBACK_MS);
  const { from: start } = await createSweepStart(d.db)({
    tenantId: i.to,
    pageExternalId: page.pageId,
    since,
  });
  const line = Math.max(start.getTime(), since.getTime() + LIST_TO_OPENING_MS);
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
    if (rows.length === 0) return;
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
      const known = stored.has(r.vendor_event_id) || (inquiry !== undefined && here.has(inquiry));
      const seconds = Number(r.made_at ?? Number.NaN);
      const madeAt = Number.isFinite(seconds) ? seconds * 1000 : r.received_at.getTime();
      const comes = page.swept && madeAt > line;
      const gone = r.processed && inquiry === undefined;
      const next = known ? 'none' : comes ? (gone ? 'maybe_erased' : 'sweep') : gone ? 'none' : 'by_hand';
      tell({ id: r.id, receivedAt: r.received_at, processed: r.processed, next });
    }
    after = rows.at(-1)?.id;
  }
}

/** Counted for one Page, for `connect-target`. The ids and what to do with each are the opening's to say (`leadFates`). */
export async function leadsLeft(
  d: { db: Database; leads: MovedLeadsPort },
  i: { from: string; to: string },
  page: { pageId: string; swept: boolean },
  opening: Date,
): Promise<LeadsLeft> {
  const out: LeadsLeft = { toSweep: 0, notComing: [], maybeErased: 0 };
  await eachLead(d, i, page, opening, ({ id, next }) => {
    if (next === 'sweep') out.toSweep++;
    if (next === 'maybe_erased') out.maybeErased++;
    if (next === 'by_hand') out.notComing.push(id);
  });
  return out;
}

/** For the first opening of the target (tenancy/entries-left.ts): the same answer, over every Page the old clinic ever had. */
export const leadFates =
  (d: { db: Database; leads: MovedLeadsPort }): LeadFates =>
  async (i, opening) => {
    const live = await livePages(d.db, i.to);
    const pages = await d.db.withTenant(i.from, (tx) =>
      tx.db
        .selectFrom('inbound.route')
        .select('external_id')
        .distinct()
        .where('system', '=', 'meta_leadgen')
        .execute(),
    );
    const out = new Map<string, Fate>();
    for (const { external_id: pageId } of pages)
      await eachLead(d, i, { pageId, swept: live.has(pageId) }, opening, (f) => out.set(f.id, f));
    return out;
  };

export interface LeadsNotHere {
  openedAt: Date;
  /** Pages whose first sweep since the opening has not succeeded yet: what is missing for them says nothing so far */
  waiting: string[];
  /** inbox ids of the old clinic: the opening said that these come by themselves, the first sweep ran, and they are not here */
  missing: { id: string; receivedAt: Date }[];
}

/**
 * About an hour after the opening of a moved clinic (M12-02c): which of the leads that should have come by themselves did not. By
 * the recorded opening time, so it asks the same question as the opening and the sweep. Null: this tenant was never opened as the
 * target of a move. Reads only.
 */
export async function leadsNotHere(
  d: { db: Database; leads: MovedLeadsPort },
  tenantId: string,
): Promise<LeadsNotHere | null> {
  const found = await d.db.withTenant(tenantId, async (tx) => {
    const opening = await moveOpening(tx);
    return opening && { opening, pages: await firstSweeps(tx, opening.at) };
  });
  if (!found) return null;
  const { opening, pages } = found;
  const old = await moveMarkOf(d.db, opening.source);
  if (old?.movedTo !== tenantId) throw new RestoreRefused('not_the_source');
  // its leads are gone with it: "nothing is missing" would be no answer
  if (old.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  const out: LeadsNotHere = { openedAt: opening.at, waiting: [], missing: [] };
  for (const { pageId, done } of pages) {
    if (!done) {
      out.waiting.push(pageId);
      continue;
    }
    await eachLead(
      d,
      { from: opening.source, to: tenantId },
      { pageId, swept: true },
      opening.at,
      ({ id, receivedAt, next }) => {
        if (next === 'sweep') out.missing.push({ id, receivedAt });
      },
    );
  }
  return out;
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

/** `openUntil` for the first opening of the target of a move whose Page was released; null for any other tenant. */
export async function openUntilAtOpening(db: Database, to: string): Promise<OpenUntil | null> {
  if ((await moveBeingOpened(db, to)) === null) return null;
  const gap = await db.withTenant(to, connectionGapIn);
  return gap && gap.pages.length > 0 ? openUntil(db, to, gap) : null;
}
