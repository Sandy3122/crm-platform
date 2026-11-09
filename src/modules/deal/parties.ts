// Deal Parties (M1-14; PADR-014 amendment A, 05a:423; PADR-017 Stage 04, 05a:536; R-004 follow-up note §3). The
// other people (a Contact) and organizations (a Company) on a Deal, each with a tenant-managed role CODE (plain T: a
// label that grants nothing, never T->P) and a platform-defined visibility code (`none`, `own_data_only`; the
// accepted own-data-only rule, 05a:256 - `financial_summary` needs an owner amendment first and is not built).
//
// Rules:
//  * Exactly one of contact_id / company_id (the database checks it).
//  * The primary Contact is never a party row (422 deal_party_is_primary). The database cannot check this (a CHECK
//    constraint cannot read another row), so this command is the one place that enforces it; dealMergeMover keeps it
//    true across a merge.
//  * The same (Deal, party, role) again only changes its visibility (idempotent; deal_party_uq, NULLS NOT DISTINCT).
//  * Locks: the Contact or Company FIRST (FOR SHARE, the lockContactShared / lockCompanyShared pattern), then the Deal
//    (FOR NO KEY UPDATE). A merge or erasure locks the Contact FOR UPDATE and then looks for its party rows, so a party
//    can never be attached to a Contact mid-merge or mid-erasure; taking the Deal first could deadlock against a
//    merge whose mover inserts a party row on this Deal.
//  * A closed Deal's parties are read-only (409 deal_closed) until it is reopened.
import type { TenantTx } from '../../platform/db/index.ts';
import type { DealPartyVisibility } from '../../platform/db/schema.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { lockCompanyShared } from '../company/index.ts';
import { lockContactShared } from '../contact/index.ts';
import { bad, bumpDealVersion, CODE, type DealCtx, lockDeal, logDeal } from './commands.ts';

export const VISIBILITIES: readonly DealPartyVisibility[] = ['none', 'own_data_only'];

export interface DealPartyRecord {
  id: string;
  dealId: string;
  contactId: string | null;
  companyId: string | null;
  role: string;
  visibility: DealPartyVisibility;
  createdAt: Date;
}

export interface AddDealPartyInput {
  contactId?: string | null;
  companyId?: string | null;
  role: string;
  visibility?: DealPartyVisibility;
}

interface PartyRow {
  id: string;
  deal_id: string;
  contact_id: string | null;
  company_id: string | null;
  role: string;
  visibility: DealPartyVisibility;
  created_at: Date;
}

const toParty = (r: PartyRow): DealPartyRecord => ({
  id: r.id,
  dealId: r.deal_id,
  contactId: r.contact_id,
  companyId: r.company_id,
  role: r.role,
  visibility: r.visibility,
  createdAt: new Date(r.created_at),
});

/** Add a party (or change the visibility of the same party with the same role). Returns the party row. */
export async function addDealParty(
  c: DealCtx,
  dealId: string,
  input: AddDealPartyInput,
): Promise<DealPartyRecord> {
  const contactId = input.contactId ?? null;
  const companyId = input.companyId ?? null;
  if ((contactId === null) === (companyId === null)) bad('party', 'exactly_one_of_contact_or_company');
  if (typeof input.role !== 'string' || !CODE.test(input.role)) bad('role', 'invalid');
  const visibility = input.visibility ?? 'none';
  if (!VISIBILITIES.includes(visibility)) bad('visibility', 'invalid');
  // the Deal must exist before anything else is looked at (an unknown Deal answers 404 whatever the party is)
  const peek = isUuid(dealId)
    ? await c.tx.db
        .selectFrom('deal.deal')
        .select(['id', 'outcome'])
        .where('id', '=', dealId)
        .executeTakeFirst()
    : undefined;
  if (!peek) throw new ProblemError('not_found');
  // the party first (FOR SHARE), then the Deal: see the header for the lock order
  const party =
    contactId !== null
      ? (await lockContactShared(c, contactId)).id
      : (await lockCompanyShared(c, companyId as string)).id;
  const deal = await lockDeal(c, peek.id);
  if (deal.outcome !== 'open') throw new ProblemError('deal_closed');
  if (contactId !== null && deal.primary_contact_id === party)
    throw new ProblemError('deal_party_is_primary');
  // read the existing row (if any) first, so a true no-op (the same party, role and visibility again) never
  // bumps the Deal's version: only a real change to the party list is feed- and ETag-visible
  const existing = await c.tx.db
    .selectFrom('deal.deal_party')
    .select('visibility')
    .where('deal_id', '=', deal.id)
    .where('role', '=', input.role)
    .where(contactId !== null ? 'contact_id' : 'company_id', '=', party)
    .where(contactId !== null ? 'company_id' : 'contact_id', 'is', null)
    .executeTakeFirst();
  const row = await c.tx.db
    .insertInto('deal.deal_party')
    .values({
      id: uuidv7(),
      deal_id: deal.id,
      contact_id: contactId !== null ? party : null,
      company_id: companyId !== null ? party : null,
      role: input.role,
      visibility,
      created_at: c.clock.now(),
    })
    .onConflict((oc) => oc.constraint('deal_party_uq').doUpdateSet({ visibility }))
    .returningAll()
    .executeTakeFirstOrThrow();
  const changed = existing === undefined || existing.visibility !== visibility;
  if (changed) {
    const version = await bumpDealVersion(c, deal.id, deal.version);
    await logDeal(c, 'deal.party_added', deal.id, version, 'updated', {
      party_id: row.id,
      ...(contactId !== null ? { contact_id: party } : { company_id: party }),
      role: input.role,
      visibility,
    });
  }
  return toParty(row as PartyRow);
}

/** Remove a party row; false when the Deal has no such party. A closed Deal: 409 deal_closed. */
export async function removeDealParty(c: DealCtx, dealId: string, partyId: string): Promise<boolean> {
  const peek = isUuid(dealId)
    ? await c.tx.db.selectFrom('deal.deal').select('id').where('id', '=', dealId).executeTakeFirst()
    : undefined;
  if (!peek) throw new ProblemError('not_found');
  const target = isUuid(partyId)
    ? await c.tx.db
        .selectFrom('deal.deal_party')
        .select(['id', 'contact_id', 'company_id'])
        .where('id', '=', partyId)
        .where('deal_id', '=', peek.id)
        .executeTakeFirst()
    : undefined;
  if (!target) return false;
  const deal = await lockDeal(c, peek.id);
  if (deal.outcome !== 'open') throw new ProblemError('deal_closed');
  const gone = await c.tx.db
    .deleteFrom('deal.deal_party')
    .where('id', '=', target.id)
    .where('deal_id', '=', deal.id)
    .returning('id')
    .execute();
  if (gone.length === 0) return false;
  const version = await bumpDealVersion(c, deal.id, deal.version);
  await logDeal(c, 'deal.party_removed', deal.id, version, 'updated', { party_id: target.id });
  return true;
}

/** The parties of a Deal in id order (the route cuts it down to the Contacts the caller may see). */
export async function listDealParties(tx: TenantTx, dealId: string): Promise<DealPartyRecord[]> {
  if (!isUuid(dealId)) return [];
  const rows = await tx.db
    .selectFrom('deal.deal_party')
    .selectAll()
    .where('deal_id', '=', dealId)
    .orderBy('id')
    .limit(500)
    .execute();
  return rows.map((r) => toParty(r as PartyRow));
}
