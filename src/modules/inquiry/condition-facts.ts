// The facts of a lead that an automation condition may ask (M16-08b; PADR-051, 101). The platform engine may not import
// this module, so it asks through `RecordFactsPort`, registered by the composition root in the API and the worker
// (src/app/workflow-facts.ts). Only what is declared here can be asked: a lead's name, phone, e-mail, note and message
// are never declared, so there is no list of forbidden fields to keep.
//
// Readings (task M16-08b, build choices checked 2026-12-24):
//  * every fact needs `inquiries.view` tenant-wide to be named (the same rule as a custom field a condition names);
//  * "existing customer" is the fact stored when the lead was created (`patient_kind`), as the reports use it;
//  * "repeated lead" = another lead of the same Contact created before this one (created_at, then id). After a merge the
//    leads are together, so it can become true later;
//  * `source` is the business's own source list (often empty), `source_category` the kind (Meta, Google, website ...);
//  * read live, inside the run's tenant transaction: another tenant's lead is simply not there;
//  * fail closed: a lead that is gone is `blocked_record_gone` (an erased lead or Contact is stopped before every
//    condition, src/app/workflow-people.ts); a Contact that cannot be read (merged away, not there) is
//    `blocked_no_contact` for "repeated". Never "empty" when in doubt.
// URL values and click ids (part 2) are more facts in this same port.
import type {
  FactChoice,
  FactValue,
  RecordFact,
  RecordFactsPort,
} from '../../platform/automation/conditions.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { FieldDef } from '../../platform/policy/index.ts';
import { contactReadableForTags } from '../contact/index.ts';
import { SOURCE_CATEGORIES } from './commands.ts';

const ENTITY = 'inquiry';
const VIEW = 'inquiries.view';

const def = (name: string, type: FieldDef['type'], label: string): FieldDef => ({
  id: `${ENTITY}.${name}`,
  module: 'inquiry',
  entity: ENTITY,
  type,
  label,
  permission: VIEW,
  classification: 'normal',
});

/** The lead facts of part 1. Stage, lost reason, Location, person and source are ids of the tenant's own lists. */
const FACTS: readonly RecordFact[] = [
  { field: def('stage', 'choice', 'Stage'), optionsFrom: 'inquiry_stages' },
  { field: def('lost_reason', 'choice', 'Lost reason'), optionsFrom: 'inquiry_lost_reasons' },
  { field: def('location', 'choice', 'Location'), optionsFrom: 'locations' },
  { field: def('assignee', 'choice', 'Assigned to'), optionsFrom: 'memberships' },
  { field: def('source', 'choice', 'Source'), optionsFrom: 'inquiry_sources' },
  {
    field: def('source_category', 'choice', 'Source type'),
    optionsFrom: 'source_categories',
    options: SOURCE_CATEGORIES,
  },
  {
    field: def('customer_kind', 'choice', 'New or existing customer'),
    optionsFrom: 'customer_kinds',
    options: ['new', 'existing'],
  },
  { field: def('repeated', 'boolean', 'Repeated lead') },
];

interface LeadRow {
  contact_id: string;
  location_id: string;
  stage_id: string;
  lost_reason_id: string | null;
  assignee_membership_id: string | null;
  patient_kind: 'new' | 'existing';
  created_at: Date;
}

async function leadOf(tx: TenantTx, id: string): Promise<LeadRow | undefined> {
  if (!isUuid(id)) return undefined;
  return tx.db
    .selectFrom('inquiry.inquiry')
    .select([
      'contact_id',
      'location_id',
      'stage_id',
      'lost_reason_id',
      'assignee_membership_id',
      'patient_kind',
      'created_at',
    ])
    .where('id', '=', id)
    .executeTakeFirst();
}

/** The ids among `ids` that are in this tenant's list and in use now (not retired, not removed). */
async function liveIds(tx: TenantTx, factId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
  const list = [...new Set(ids)].filter(isUuid);
  if (list.length === 0) return new Set();
  let rows: { id: string }[];
  switch (factId) {
    case 'inquiry.stage':
      rows = await tx.db
        .selectFrom('inquiry.stage')
        .select('id')
        .where('id', 'in', list)
        .where('retired_at', 'is', null)
        .execute();
      break;
    case 'inquiry.lost_reason':
      rows = await tx.db
        .selectFrom('inquiry.lost_reason')
        .select('id')
        .where('id', 'in', list)
        .where('retired_at', 'is', null)
        .execute();
      break;
    case 'inquiry.source':
      rows = await tx.db
        .selectFrom('inquiry.source')
        .select('id')
        .where('id', 'in', list)
        .where('retired_at', 'is', null)
        .execute();
      break;
    case 'inquiry.location':
      rows = await tx.db.selectFrom('platform.location').select('id').where('id', 'in', list).execute();
      break;
    case 'inquiry.assignee':
      // only staff own work: a platform operator's Membership is temporary support access (as `assertMembership`)
      rows = await tx.db
        .selectFrom('iam.membership')
        .select('id')
        .where('id', 'in', list)
        .where('status', '=', 'active')
        .where('kind', '=', 'staff')
        .execute();
      break;
    default:
      rows = [];
  }
  return new Set(rows.map((r) => r.id));
}

/**
 * The choices of a fact with a list (M16-08d), for the builder's pickers: the tenant's stages, lost reasons and sources
 * (retired ones marked), its Locations, and its active staff by id only (staff have no name of their own; the route adds
 * the sign-in e-mail for a caller who may manage members). In the order the business sees them elsewhere.
 */
async function choicesOf(tx: TenantTx, factId: string): Promise<readonly FactChoice[]> {
  const listed = (rows: { id: string; label: string; retired_at: Date | string | null }[]) =>
    rows.map((r) => ({ id: r.id, label: r.label, retired: r.retired_at !== null }));
  switch (factId) {
    case 'inquiry.stage':
      return listed(
        await tx.db
          .selectFrom('inquiry.stage')
          .select(['id', 'label', 'retired_at'])
          .orderBy('position')
          .orderBy('id')
          .execute(),
      );
    case 'inquiry.lost_reason':
      return listed(
        await tx.db
          .selectFrom('inquiry.lost_reason')
          .select(['id', 'label', 'retired_at'])
          .orderBy('label')
          .orderBy('id')
          .execute(),
      );
    case 'inquiry.source':
      return listed(
        await tx.db
          .selectFrom('inquiry.source')
          .select(['id', 'label', 'retired_at'])
          .orderBy('label')
          .orderBy('id')
          .execute(),
      );
    case 'inquiry.location':
      return (
        await tx.db
          .selectFrom('platform.location')
          .select(['id', 'name'])
          .orderBy('name')
          .orderBy('id')
          .execute()
      ).map((r) => ({ id: r.id, label: r.name, retired: false }));
    case 'inquiry.assignee':
      // the same people `liveIds` accepts: active staff, never a platform operator's temporary Membership
      return (
        await tx.db
          .selectFrom('iam.membership')
          .select('id')
          .where('status', '=', 'active')
          .where('kind', '=', 'staff')
          .orderBy('id')
          .execute()
      ).map((r) => ({ id: r.id, label: null, retired: false }));
    default:
      return [];
  }
}

/** Whether another lead of the same Contact was created before this one. */
async function repeated(tx: TenantTx, leadId: string, lead: LeadRow): Promise<boolean> {
  const r = await sql<{ found: boolean }>`
    select exists (
      select 1 from inquiry.inquiry
       where contact_id = ${lead.contact_id}
         and id <> ${leadId}
         and (created_at, id) < (${lead.created_at}, ${leadId}::uuid)
    ) as found`.execute(tx.db);
  return r.rows[0]?.found === true;
}

async function readFact(
  tx: TenantTx,
  run: { entityType: string; entityId: string },
  factId: string,
): Promise<FactValue | null | { blocked: string }> {
  if (run.entityType !== ENTITY) return { blocked: 'blocked_wrong_entity' };
  const lead = await leadOf(tx, run.entityId);
  if (!lead) return { blocked: 'blocked_record_gone' };
  switch (factId) {
    case 'inquiry.stage':
      return lead.stage_id;
    case 'inquiry.lost_reason':
      return lead.lost_reason_id;
    case 'inquiry.location':
      return lead.location_id;
    case 'inquiry.assignee':
      return lead.assignee_membership_id;
    case 'inquiry.customer_kind':
      return lead.patient_kind;
    case 'inquiry.source':
    case 'inquiry.source_category': {
      const t = await tx.db
        .selectFrom('inquiry.first_touch')
        .select(['source_id', 'source_category'])
        .where('inquiry_id', '=', run.entityId)
        .executeTakeFirst();
      // every lead is created with its first touch; one without it cannot be judged
      if (!t) return { blocked: 'blocked_unknown_field' };
      return factId === 'inquiry.source' ? t.source_id : t.source_category;
    }
    case 'inquiry.repeated':
      // a Contact that cannot be read (merged away, not there) has no trustworthy list of leads
      if (!(await contactReadableForTags(tx, lead.contact_id))) return { blocked: 'blocked_no_contact' };
      return repeated(tx, run.entityId, lead);
    default:
      return { blocked: 'blocked_unknown_field' };
  }
}

export const inquiryConditionFacts: RecordFactsPort = {
  entityType: ENTITY,
  facts: async () => FACTS,
  locationFact: 'inquiry.location',
  liveOptions: liveIds,
  choices: choicesOf,
  read: readFact,
};
