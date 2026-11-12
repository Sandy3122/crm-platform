// Deal subject links (M1-14; PADR-014 amendment B, 05a:424). A generic link from a Deal to a subject a VERTICAL owns
// (a type code and an opaque id). The core never interprets the type and no foreign key to the subject is possible;
// the owning vertical registers a validator for its type at the composition root (registerSubjectValidator), and
// that validator is the one check that the subject exists in the caller's tenant.
//
// Today no vertical registers one (src/verticals does not exist yet, and dental v1 has no subject distinct from the
// patient, 05a:424), so every link is refused with 404 `subject_type_unknown` - the seam working as designed. A
// subject the validator does not know (another tenant's included) answers 404 `subject_not_found`, the same for both.
// A closed Deal's subject links are read-only (409 deal_closed) until it is reopened.
import type { TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { bad, bumpDealVersion, CODE, type DealCtx, lockDealAndContact, logDeal } from './commands.ts';

/** True when the subject exists in the caller's tenant (it runs in the caller's tenant transaction). */
export type SubjectValidator = (c: DealCtx, subjectId: string) => Promise<boolean>;

const validators = new Map<string, SubjectValidator>();

/**
 * A vertical's seam: register the validator for a subject type it owns. Called once per type at the composition
 * root; registering a different validator for a type that already has one is a programming error.
 */
export function registerSubjectValidator(subjectType: string, validator: SubjectValidator): void {
  if (!CODE.test(subjectType)) throw new Error(`invalid subject type code: ${subjectType}`);
  const had = validators.get(subjectType);
  if (had !== undefined && had !== validator)
    throw new Error(`subject type already registered: ${subjectType}`);
  validators.set(subjectType, validator);
}

export interface SubjectLinkRecord {
  id: string;
  dealId: string;
  subjectType: string;
  subjectId: string;
  role: string;
  createdAt: Date;
}

export interface AddSubjectLinkInput {
  subjectType: string;
  subjectId: string;
  role: string;
}

interface LinkRow {
  id: string;
  deal_id: string;
  subject_type: string;
  subject_id: string;
  role: string;
  created_at: Date;
}

const toLink = (r: LinkRow): SubjectLinkRecord => ({
  id: r.id,
  dealId: r.deal_id,
  subjectType: r.subject_type,
  subjectId: r.subject_id,
  role: r.role,
  createdAt: new Date(r.created_at),
});

/** Link a subject to a Deal (the same link again returns the existing one). */
export async function addSubjectLink(
  c: DealCtx,
  dealId: string,
  input: AddSubjectLinkInput,
): Promise<SubjectLinkRecord> {
  if (typeof input.subjectType !== 'string' || !CODE.test(input.subjectType)) bad('subject_type', 'invalid');
  if (typeof input.role !== 'string' || !CODE.test(input.role)) bad('role', 'invalid');
  // Lock order: Contact, then Deal (lockDealAndContact). A subject validator runs after both locks, so it must
  // never take a row lock on a Contact (that would invert the order against a merge); it may only read.
  const deal = await lockDealAndContact(c, dealId);
  if (deal.outcome !== 'open') throw new ProblemError('deal_closed');
  const validator = validators.get(input.subjectType);
  if (!validator) throw new ProblemError('subject_type_unknown');
  if (
    typeof input.subjectId !== 'string' ||
    !isUuid(input.subjectId) ||
    !(await validator(c, input.subjectId))
  )
    throw new ProblemError('subject_not_found');
  const inserted = await c.tx.db
    .insertInto('deal.subject_link')
    .values({
      id: uuidv7(),
      deal_id: deal.id,
      subject_type: input.subjectType,
      subject_id: input.subjectId,
      role: input.role,
      created_at: c.clock.now(),
    })
    .onConflict((oc) => oc.constraint('subject_link_uq').doNothing())
    .returningAll()
    .executeTakeFirst();
  if (!inserted) {
    const existing = await c.tx.db
      .selectFrom('deal.subject_link')
      .selectAll()
      .where('deal_id', '=', deal.id)
      .where('subject_type', '=', input.subjectType)
      .where('subject_id', '=', input.subjectId)
      .where('role', '=', input.role)
      .executeTakeFirstOrThrow();
    return toLink(existing as LinkRow);
  }
  const version = await bumpDealVersion(c, deal.id, deal.version);
  await logDeal(c, 'deal.subject_linked', deal.id, version, 'updated', {
    link_id: inserted.id,
    subject_type: input.subjectType,
    role: input.role,
  });
  return toLink(inserted as LinkRow);
}

/** Remove a subject link; false when the Deal has no such link. A closed Deal: 409 deal_closed. */
export async function removeSubjectLink(c: DealCtx, dealId: string, linkId: string): Promise<boolean> {
  const deal = await lockDealAndContact(c, dealId);
  if (!isUuid(linkId)) return false;
  const target = await c.tx.db
    .selectFrom('deal.subject_link')
    .select('id')
    .where('id', '=', linkId)
    .where('deal_id', '=', deal.id)
    .executeTakeFirst();
  if (!target) return false;
  if (deal.outcome !== 'open') throw new ProblemError('deal_closed');
  await c.tx.db.deleteFrom('deal.subject_link').where('id', '=', target.id).execute();
  const version = await bumpDealVersion(c, deal.id, deal.version);
  await logDeal(c, 'deal.subject_unlinked', deal.id, version, 'updated', { link_id: target.id });
  return true;
}

/** The subject links of a Deal in id order. */
export async function listSubjectLinks(tx: TenantTx, dealId: string): Promise<SubjectLinkRecord[]> {
  if (!isUuid(dealId)) return [];
  const rows = await tx.db
    .selectFrom('deal.subject_link')
    .selectAll()
    .where('deal_id', '=', dealId)
    .orderBy('id')
    .limit(500)
    .execute();
  return rows.map((r) => toLink(r as LinkRow));
}
