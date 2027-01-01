// Deal commands (M1-14; PADR-014 amendment A, 05a:423; R-004 follow-up note). A Deal is made from one Inquiry and has
// exactly one primary Contact: the Inquiry's own. Each command runs inside the caller's tenant transaction and writes,
// in that same transaction, the record, a change-feed entry (ids and versions only) and an audit row (ids and codes
// only). No name goes to the feed, the audit data or an error.
//
// Rules (tested in test/deal*.test.ts):
//  * primary_contact_id is set once from the Inquiry and is never written by the application again. The composite
//    foreign key (tenant_id, inquiry_id, primary_contact_id) -> inquiry.inquiry (tenant_id, id, contact_id) ON UPDATE
//    CASCADE keeps it equal to the Inquiry's Contact: when a Contact merge moves the Inquiry (inquiryMergeMover),
//    PostgreSQL re-points the Deal in the same statement. dealMergeMover only moves Deal Parties (and bumps the
//    version of the Deals whose primary is about to move, see there).
//  * The outcome is open, won or lost (no stage table in M1); lost needs a lost-reason CODE (no lookup list in M1).
//  * A closed Deal's parties and subject links are read-only until it is reopened (409 deal_closed).
//  * A Contact merge or erasure never cascades into the Deal itself (PADR-014 amendment E): an erased primary Contact
//    stays referenced as the anonymised row, exactly as the Inquiry does.
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { DealOutcome, DealOutcomeReason } from '../../platform/db/schema.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { applyFieldValues } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import type { FieldCatalogue, Grants } from '../../platform/policy/index.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';

/** Same shape as the Contact module's context, so one transaction context serves both modules' commands. */
export type DealCtx = ContactCtx;

export const CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;

export interface DealRecord {
  id: string;
  inquiryId: string;
  primaryContactId: string;
  locationId: string;
  amountMinor: number;
  currency: string;
  outcome: DealOutcome;
  closedAt: Date | null;
  outcomeReason: DealOutcomeReason | null;
  lostReason: string | null;
  assigneeMembershipId: string | null;
  /** M9-11: the one product this Deal names, or null (a free-text Deal, unchanged behaviour) */
  productId: string | null;
  /** M15-DEL3 (PADR-107): a won Deal whose product was deleted keeps its name here (productId is then null) */
  productName: string | null;
  customValues: Record<string, unknown>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class StaleDealVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

export interface DealCustomWrite {
  /** definition id -> value; null clears */
  changes: Record<string, unknown>;
  grants: Grants;
  catalogue: FieldCatalogue;
}

export const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export interface DealRow {
  id: string;
  inquiry_id: string;
  primary_contact_id: string;
  location_id: string;
  amount_minor: string | number;
  currency: string;
  outcome: DealOutcome;
  closed_at: Date | null;
  outcome_reason: DealOutcomeReason | null;
  lost_reason: string | null;
  assignee_membership_id: string | null;
  product_id: string | null;
  /** schema 110; absent (undefined) on an older database */
  product_name?: string | null;
  custom_values: unknown;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toRecord = (r: DealRow): DealRecord => ({
  id: r.id,
  inquiryId: r.inquiry_id,
  primaryContactId: r.primary_contact_id,
  locationId: r.location_id,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  outcome: r.outcome,
  closedAt: r.closed_at ? new Date(r.closed_at) : null,
  outcomeReason: r.outcome_reason,
  lostReason: r.lost_reason,
  assigneeMembershipId: r.assignee_membership_id,
  productId: r.product_id ?? null,
  // M15-DEL-F: only while no product is set. The kept name is written once (schema 110 guard), so a Deal reopened after its
  // product was deleted and then given another product still holds the old name: it must never be shown next to the new one
  productName: r.product_id == null ? (r.product_name ?? null) : null,
  customValues: (r.custom_values as Record<string, unknown> | null) ?? {},
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

/**
 * Raise a Deal's version by one with no other column change, so a party or subject-link change is visible to the
 * ETag, the feed and any ordered-by-version receiver, not just to a fresh GET of the party list. The caller holds
 * the Deal row already (lockDeal); this does one more UPDATE and returns the new version to feed into logDeal.
 * Never call this for a true no-op (re-adding the same party with the same visibility, removing a party that
 * was already gone): a party or subject change that changed nothing on the row bumps nothing either.
 */
export async function bumpDealVersion(c: DealCtx, dealId: string, currentVersion: number): Promise<number> {
  const version = currentVersion + 1;
  await c.tx.db
    .updateTable('deal.deal')
    .set({ version, updated_at: c.clock.now() })
    .where('id', '=', dealId)
    .execute();
  return version;
}

/** Feed entry (ids and version) and audit row (ids, codes and counts) for one change of a Deal. */
export async function logDeal(
  c: DealCtx,
  action: string,
  id: string,
  version: number,
  op: 'created' | 'updated',
  data: Record<string, string | number> = {},
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'deal',
    entityId: id,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, { ...c.actor, action, entityType: 'deal', entityId: id, data: { version, ...data } });
}

/** Another tenant's id, an unknown id and a malformed id are the same: undefined (RLS hides the other tenant's row). */
export async function getDeal(tx: TenantTx, id: string): Promise<DealRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('deal.deal').selectAll().where('id', '=', id).executeTakeFirst();
  return r ? toRecord(r as DealRow) : undefined;
}

/**
 * The Deal row locked for a change (FOR NO KEY UPDATE: a Deal Party insert's foreign key check takes FOR KEY SHARE on
 * the Deal, and must not be blocked by this lock). Unknown: not_found.
 */
export async function lockDeal(
  c: Pick<DealCtx, 'tx'>,
  id: string,
  expectedVersion?: number,
): Promise<DealRow> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('deal.deal')
        .selectAll()
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (expectedVersion !== undefined && expectedVersion !== cur.version)
    throw new StaleDealVersion(cur.version);
  return cur as DealRow;
}

/**
 * The Deal locked for a change, after its primary Contact (FOR SHARE, the same order as the Deal Party code: Contact
 * first, then the Deal). A Deal of an erased Contact answers 410 during the lag, then 404, like an Inquiry or a Task
 * of that Contact (M1-21). A merge moves the Deal to the survivor in its own transaction: if that happened between
 * the read and the lock, the caller reads again (409 `record_merged`; the Deal itself is not merged, the id of its
 * Contact moved: a retry succeeds).
 */
export async function lockDealAndContact(c: DealCtx, id: string, expectedVersion?: number): Promise<DealRow> {
  for (let attempt = 0; ; attempt++) {
    const seen = isUuid(id)
      ? await c.tx.db
          .selectFrom('deal.deal')
          .select('primary_contact_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!seen) throw new ProblemError('not_found');
    try {
      await lockContactShared(c, seen.primary_contact_id);
    } catch (e) {
      // a merge moved the Deal to the survivor since the read: read it once more before refusing
      if (attempt === 0 && e instanceof ProblemError && e.code === 'record_merged') continue;
      throw e;
    }
    const cur = await lockDeal(c, id, expectedVersion);
    if (cur.primary_contact_id !== seen.primary_contact_id) throw new ProblemError('record_merged');
    return cur;
  }
}

function checkAmount(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0)
    return bad('amount_minor', 'invalid');
  return amount;
}
function checkCurrency(currency: unknown): string {
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) return bad('currency', 'invalid');
  return currency;
}

async function assertLocation(c: DealCtx, locationId: unknown): Promise<string> {
  const ok =
    typeof locationId === 'string' && isUuid(locationId)
      ? await c.tx.db
          .selectFrom('platform.location')
          .select('id')
          .where('id', '=', locationId)
          .executeTakeFirst()
      : undefined;
  // another tenant's Location and an unknown one are refused the same way
  if (!ok) return bad('location_id', 'unknown');
  return ok.id;
}

async function assertMembership(c: DealCtx, membershipId: string | null | undefined): Promise<void> {
  if (membershipId === null || membershipId === undefined) return;
  const ok = isUuid(membershipId)
    ? await c.tx.db
        .selectFrom('iam.membership')
        .select('id')
        .where('id', '=', membershipId)
        .where('status', '=', 'active')
        // only staff own work: a platform operator's Membership is temporary support access (M10-02)
        .where('kind', '=', 'staff')
        .executeTakeFirst()
    : undefined;
  if (!ok) bad('assignee_membership_id', 'unknown');
}

/**
 * M9-11: a product a Deal may NEWLY name. Null or absent: nothing to check. Another tenant's product and an unknown id
 * are refused the same way (row-level security hides the other tenant's row; the composite key refuses it anyway); a
 * deactivated product is refused too. The caller asks this only for a new reference, never for one the Deal already
 * holds: deactivating a product does not rewrite history.
 */
async function assertProduct(c: DealCtx, productId: string | null | undefined): Promise<void> {
  if (productId === null || productId === undefined) return;
  const p = isUuid(productId)
    ? await c.tx.db
        .selectFrom('deal.product')
        .select(['id', 'active'])
        .where('id', '=', productId)
        // FOR SHARE: a concurrent deactivation waits until this Deal write commits (or sees it as inactive here)
        .forShare()
        .executeTakeFirst()
    : undefined;
  if (!p) return bad('product_id', 'unknown');
  if (!p.active) bad('product_id', 'inactive');
}

export interface CreateDealInput {
  inquiryId: string;
  /** default: the Inquiry's Location */
  locationId?: string;
  amountMinor: number;
  currency: string;
  assigneeMembershipId?: string | null;
  /** M9-11: an active product of the tenant, or null/absent for none */
  productId?: string | null;
  custom?: DealCustomWrite;
}

export async function createDeal(c: DealCtx, input: CreateDealInput): Promise<DealRecord> {
  const amount = checkAmount(input.amountMinor);
  const currency = checkCurrency(input.currency);
  const seen = isUuid(input.inquiryId)
    ? await c.tx.db
        .selectFrom('inquiry.inquiry')
        .select(['id', 'contact_id', 'location_id'])
        .where('id', '=', input.inquiryId)
        .executeTakeFirst()
    : undefined;
  if (!seen) throw new ProblemError('not_found');
  // the Inquiry's Contact first (FOR SHARE): a merge or erasure of it waits for this Deal, or refuses it (merged 409,
  // erased 410 during the lag, then 404). A merge locks the Contacts before it moves the Inquiry, so once this lock
  // is held the Inquiry's Contact cannot change under us.
  await lockContactShared(c, seen.contact_id);
  const inq = await c.tx.db
    .selectFrom('inquiry.inquiry')
    .select(['id', 'contact_id', 'location_id'])
    .where('id', '=', seen.id)
    .executeTakeFirstOrThrow();
  if (inq.contact_id !== seen.contact_id) throw new ProblemError('record_merged');
  const locationId = await assertLocation(c, input.locationId ?? inq.location_id);
  await assertMembership(c, input.assigneeMembershipId);
  await assertProduct(c, input.productId);
  const id = uuidv7();
  const now = c.clock.now();
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'deal',
        recordId: id,
        current: {},
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: true,
      })
    : {};
  await c.tx.db
    .insertInto('deal.deal')
    .values({
      id,
      inquiry_id: inq.id,
      primary_contact_id: inq.contact_id,
      location_id: locationId,
      amount_minor: amount,
      currency,
      assignee_membership_id: input.assigneeMembershipId ?? null,
      product_id: input.productId ?? null,
      custom_values: JSON.stringify(custom) as never,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await logDeal(c, 'deal.created', id, 1, 'created', { inquiry_id: inq.id });
  return (await getDeal(c.tx, id)) as DealRecord;
}

export interface UpdateDealInput {
  locationId?: string;
  amountMinor?: number;
  currency?: string;
  assigneeMembershipId?: string | null;
  /** M9-11: null clears; a new product is checked (active, own tenant), the one already held is not */
  productId?: string | null;
  custom?: DealCustomWrite;
  /** refuse the change when the stored version is different (a lost update) */
  expectedVersion?: number;
}

/**
 * Only the Location, amount, currency, assignee, product and custom fields change here; the outcome through
 * close/reopen.
 */
export async function updateDeal(c: DealCtx, id: string, input: UpdateDealInput): Promise<DealRecord> {
  const amount = input.amountMinor !== undefined ? checkAmount(input.amountMinor) : undefined;
  const currency = input.currency !== undefined ? checkCurrency(input.currency) : undefined;
  const cur = await lockDealAndContact(c, id, input.expectedVersion);
  const locationId = input.locationId !== undefined ? await assertLocation(c, input.locationId) : undefined;
  await assertMembership(c, input.assigneeMembershipId);
  // only a NEW reference is checked: leaving product_id out, or sending the one already held, never fails even when
  // that product was deactivated since (history is not rewritten)
  if (input.productId !== undefined && input.productId !== cur.product_id)
    await assertProduct(c, input.productId);
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'deal',
        recordId: cur.id,
        current: (cur.custom_values as Record<string, unknown> | null) ?? {},
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: false,
      })
    : undefined;
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('deal.deal')
    .set({
      ...(locationId !== undefined ? { location_id: locationId } : {}),
      ...(amount !== undefined ? { amount_minor: amount } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(input.assigneeMembershipId !== undefined
        ? { assignee_membership_id: input.assigneeMembershipId }
        : {}),
      ...(input.productId !== undefined ? { product_id: input.productId } : {}),
      ...(custom !== undefined ? { custom_values: JSON.stringify(custom) as never } : {}),
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  await logDeal(c, 'deal.updated', cur.id, version, 'updated');
  return (await getDeal(c.tx, cur.id)) as DealRecord;
}

export interface CloseDealInput {
  outcome: 'won' | 'lost';
  /** a short CODE; required for lost, refused for won */
  lostReason?: string | null;
  /** default 'explicit' (a person); 'automation' for a workflow */
  reason?: DealOutcomeReason;
  expectedVersion?: number;
}

/** Won or lost, once: a closed Deal answers 409 deal_closed (two concurrent closes: one wins). */
export async function closeDeal(c: DealCtx, id: string, input: CloseDealInput): Promise<DealRecord> {
  if (input.outcome !== 'won' && input.outcome !== 'lost') bad('outcome', 'invalid');
  const reason = input.reason ?? 'explicit';
  if (reason !== 'explicit' && reason !== 'automation') bad('reason', 'invalid');
  const lostReason = input.lostReason ?? null;
  if (lostReason !== null && (typeof lostReason !== 'string' || !CODE.test(lostReason)))
    bad('lost_reason', 'invalid');
  if (input.outcome === 'lost' && lostReason === null) throw new ProblemError('lost_reason_required');
  if (input.outcome === 'won' && lostReason !== null) throw new ProblemError('lost_reason_not_allowed');
  const cur = await lockDealAndContact(c, id, input.expectedVersion);
  if (cur.outcome !== 'open') throw new ProblemError('deal_closed');
  const version = cur.version + 1;
  const now = c.clock.now();
  await c.tx.db
    .updateTable('deal.deal')
    .set({
      outcome: input.outcome,
      closed_at: now,
      outcome_reason: reason,
      lost_reason: lostReason,
      version,
      updated_at: now,
    })
    .where('id', '=', cur.id)
    .execute();
  await logDeal(c, 'deal.closed', cur.id, version, 'updated', {
    outcome: input.outcome,
    ...(lostReason !== null ? { lost_reason: lostReason } : {}),
  });
  return (await getDeal(c.tx, cur.id)) as DealRecord;
}

/** Back to open (clears the outcome fields). An open Deal: 400 outcome/already_open. */
export async function reopenDeal(
  c: DealCtx,
  id: string,
  opts: { expectedVersion?: number } = {},
): Promise<DealRecord> {
  const cur = await lockDealAndContact(c, id, opts.expectedVersion);
  if (cur.outcome === 'open') bad('outcome', 'already_open');
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('deal.deal')
    .set({
      outcome: 'open',
      closed_at: null,
      outcome_reason: null,
      lost_reason: null,
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  await logDeal(c, 'deal.reopened', cur.id, version, 'updated');
  return (await getDeal(c.tx, cur.id)) as DealRecord;
}

export interface DealQuery {
  after?: string;
  limit: number;
  /** the Locations the caller may see Deals in */
  locations: 'all' | string[];
  inquiryId?: string;
  /** the primary Contact */
  contactId?: string;
  outcome?: DealOutcome;
}

/**
 * A page of Deals in id order, filtered by ids and codes only. Holds are not applied here: the caller leaves out a
 * held Contact's Deals for a viewer without retention_hold.view (the route does, with the viewer's grants).
 */
export async function listDeals(tx: TenantTx, q: DealQuery): Promise<DealRecord[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  for (const v of [q.after, q.inquiryId, q.contactId]) if (v !== undefined && !isUuid(v)) return [];
  let query = tx.db.selectFrom('deal.deal').selectAll().orderBy('id').limit(q.limit);
  if (q.locations !== 'all') query = query.where('location_id', 'in', q.locations);
  if (q.after) query = query.where('id', '>', q.after);
  if (q.inquiryId) query = query.where('inquiry_id', '=', q.inquiryId);
  if (q.contactId) query = query.where('primary_contact_id', '=', q.contactId);
  if (q.outcome) query = query.where('outcome', '=', q.outcome);
  return (await query.execute()).map((r) => toRecord(r as DealRow));
}

/** The Deals whose primary Contact this is (see listDeals; the caller states its Location scope). */
export async function listDealsOfContact(
  tx: TenantTx,
  contactId: string,
  q: Omit<DealQuery, 'contactId'>,
): Promise<DealRecord[]> {
  if (!isUuid(contactId)) return [];
  return listDeals(tx, { ...q, contactId });
}

/**
 * The Deal module's part of a Contact merge. Deal Parties of the loser move to the survivor; a row that would duplicate
 * one of the survivor's (same Deal, role) is dropped (deal_party_uq), and so is a party row that would now equal the
 * Deal's primary Contact (the primary is never a party).
 *
 * primary_contact_id needs NO move here: the ON UPDATE CASCADE foreign key re-points it when the Inquiry mover moves
 * the Inquiry in the same merge transaction. The database does not bump the Deal's version or write a feed entry for
 * that, so this mover does both for the Deals whose primary is the loser, which keeps the ETag and the change feed
 * honest. That only finds them while the Inquiry has not moved yet: run this mover BEFORE makeInquiryMergeMover at
 * the composition root (src/app/main.ts), so `primary_contact_id` still names the loser when the match is taken;
 * the ON UPDATE CASCADE fires afterward, inside the SAME transaction, when the Inquiry mover moves
 * `inquiry.contact_id`. Reversed, the cascade still keeps the primary correct, but this mover's match finds
 * nothing, so the version/feed bump for that case is silently skipped. (Pinned by a production-order test:
 * test/deal-isolation.test.ts "merge-order".)
 *
 * Every Deal this touches - by a primary-contact match, a moved or collapsed party row, or the primary-equals-party
 * cleanup below - gets exactly ONE version bump and ONE feed entry, however many of those it is touched by.
 */
export const dealMergeMover: MergeMover = async (c, m) => {
  // Deals whose primary is the loser: a real correctness match ONLY while this mover runs before the Inquiry
  // mover (see the header). Gathered before the party move below so the two sets are independent of each other.
  const primaryMatch = await c.tx.db
    .selectFrom('deal.deal')
    .select('id')
    .where('primary_contact_id', '=', m.loserId)
    .execute();
  // the loser's party rows move to the survivor; a row that would duplicate one the survivor already has (same
  // deal, role) collapses into it instead (ON CONFLICT DO NOTHING on deal_party_uq) and is not counted as moved
  const moved = await sql<{ moved_deal_id: string; put_deal_id: string | null }>`
    with mine as (
      delete from deal.deal_party where contact_id = ${m.loserId}
      returning id, deal_id, role, visibility, created_at
    ), put as (
      insert into deal.deal_party (id, deal_id, contact_id, company_id, role, visibility, created_at)
      select id, deal_id, ${m.survivorId}::uuid, null, role, visibility, created_at from mine
      on conflict on constraint deal_party_uq do nothing
      returning deal_id
    ) select mine.deal_id as moved_deal_id, put.deal_id as put_deal_id
        from mine left join put on put.deal_id = mine.deal_id`.execute(c.tx.db);
  // the survivor as a party of a Deal whose primary is (or is about to become, through the cascade) the survivor
  const cleaned = await sql<{ deal_id: string }>`
    delete from deal.deal_party p
     using deal.deal d
     where d.tenant_id = p.tenant_id and d.id = p.deal_id
       and p.contact_id = ${m.survivorId}
       and d.primary_contact_id in (${m.loserId}, ${m.survivorId})
    returning p.deal_id`.execute(c.tx.db);
  // every Deal this touched, by any of the three operations above, gets exactly ONE version bump and feed entry
  const touched = new Set<string>([
    ...primaryMatch.map((r) => r.id),
    ...moved.rows.map((r) => r.moved_deal_id),
    ...cleaned.rows.map((r) => r.deal_id),
  ]);
  if (touched.size > 0) {
    // locked in id order before the multi-row update, the order the field-index backfill reads Deals in (M7-12b)
    await c.tx.db
      .selectFrom('deal.deal')
      .select('id')
      .where('id', 'in', [...touched])
      .orderBy('id')
      .forUpdate()
      .execute();
    const bumped = await c.tx.db
      .updateTable('deal.deal')
      .set((eb) => ({ version: eb('version', '+', 1), updated_at: c.clock.now() }))
      .where('id', 'in', [...touched])
      .returning(['id', 'version'])
      .execute();
    for (const r of bumped)
      await recordChange(c.tx, c.registry, c.clock, {
        entityType: 'deal',
        entityId: r.id,
        entityVersion: r.version,
        op: 'updated',
        origin: c.origin,
        correlationId: c.actor.correlationId,
      });
  }
  // report rows that actually landed on the survivor (put_deal_id set), not rows that merely left the loser
  return { deal_parties: moved.rows.filter((r) => r.put_deal_id !== null).length };
};

/**
 * The Deal module's part of an erasure (runs inside eraseContact, which holds the Contacts locked): the erased
 * Contacts' party rows go. The Deal itself, its Company parties and its primary_contact_id are never touched
 * (amendment E: no cascade into shared records; a Contact is anonymised, never deleted).
 */
export const dealErasureHook: ErasureHook = async (c, e) => {
  if (e.erasedIds.length === 0) return { deal_parties: 0 };
  const gone = await c.tx.db
    .deleteFrom('deal.deal_party')
    .where('contact_id', 'in', e.erasedIds)
    .returning(['id', 'deal_id'])
    .execute();
  const touched = new Set(gone.map((r) => r.deal_id));
  if (touched.size > 0) {
    // locked in id order before the multi-row update, the order the field-index backfill reads Deals in (M7-12b)
    await c.tx.db
      .selectFrom('deal.deal')
      .select('id')
      .where('id', 'in', [...touched])
      .orderBy('id')
      .forUpdate()
      .execute();
    const bumped = await c.tx.db
      .updateTable('deal.deal')
      .set((eb) => ({ version: eb('version', '+', 1), updated_at: c.clock.now() }))
      .where('id', 'in', [...touched])
      .returning(['id', 'version'])
      .execute();
    for (const r of bumped)
      await recordChange(c.tx, c.registry, c.clock, {
        entityType: 'deal',
        entityId: r.id,
        entityVersion: r.version,
        op: 'updated',
        origin: c.origin,
        correlationId: c.actor.correlationId,
      });
  }
  return { deal_parties: gone.length };
};

/**
 * Stored custom values for the field-index backfill (M7-12b): the Deals, closed ones too (their rows stay) holding a
 * value for one custom field, ids after `after` ascending, locked FOR SHARE (a write in flight is waited for and its
 * new value read). The platform's backfill reads stored values only through this; it never reads this module's table.
 */
export async function dealFieldValues(
  tx: TenantTx,
  q: { fieldId: string; after: string | null; limit: number },
): Promise<{ id: string; values: unknown }[]> {
  let query = tx.db
    .selectFrom('deal.deal')
    .select(['id', 'custom_values as values'])
    .where(sql<boolean>`custom_values ? ${q.fieldId}`);
  if (q.after !== null) query = query.where('id', '>', q.after);
  return query.orderBy('id').limit(q.limit).forShare().execute();
}
