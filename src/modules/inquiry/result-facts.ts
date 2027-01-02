// M16-11b part 2 (plan 4.4, 4.5): what the ad-result module reads of a lead, read only. An event only wakes that module; it then
// reads the real state here: the lead's person and Location, its stage now, every move into a stage (from `inquiry.stage_change`,
// because an event names the lead and not the move), how the lead came in (`first_touch.provenance`), the click ids it can be
// sent by, and its links to visits. The values of the click ids are given to the caller in memory only; they are never logged,
// audited or put into a work item or an error, and this file writes nothing.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin, InquiryOutcome } from '../../platform/db/schema.ts';
import { getFieldDefinition } from '../../platform/fields/index.ts';
import { isUuid } from '../../platform/ids.ts';

/** One move into a stage. The first stage of the lead counts as entered when the lead was made (`origin: 'created'`). */
export interface InquiryStageEntry {
  /** null: a stage deleted since (PADR-107); it matches no rule */
  toStageId: string | null;
  /** the category of the stage it went to */
  outcome: InquiryOutcome;
  origin: FeedOrigin | 'created';
  changedAt: Date;
}

/** The ids a platform can count a lead by. Never logged; null where the lead has none. */
export interface InquiryResultClickIds {
  gclid: string | null;
  gbraid: string | null;
  wbraid: string | null;
  fbclid: string | null;
  fbc: string | null;
  ctwaClid: string | null;
  metaLeadId: string | null;
  /** when the web click happened (`clicked_at`), and when the WhatsApp ad was tapped (`wa_clicked_at`, older rows: `clicked_at`) */
  clickedAt: Date | null;
  waClickedAt: Date | null;
}

export interface InquiryResultFacts {
  inquiryId: string;
  contactId: string;
  locationId: string;
  stageId: string;
  outcome: InquiryOutcome;
  createdAt: Date;
  /** `captured`, or `imported:<system>`; null for a lead without its first-touch row */
  provenance: string | null;
  /**
   * M16-13b: the lead's first touch is a click-to-WhatsApp ad (`source_category` `whatsapp_ad`), with or without its click id: such a
   * lead is sent the WhatsApp way, and without a click id it ends `no_click_id` (it says so) instead of making no row. Absent: false.
   */
  whatsappAd?: boolean;
  /** null: the lead has no identifier row any more (its person was erased) */
  clickIds: InquiryResultClickIds | null;
  /** oldest first; the first is the lead's first stage, at the moment it was made */
  stageEntries: InquiryStageEntry[];
  /** the lead's links to visit seats, oldest first */
  links: { attendeeId: string; linkedAt: Date }[];
}

const at = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

/** The facts of one lead; undefined when the business has no such lead. */
export async function inquiryResultFacts(
  tx: TenantTx,
  inquiryId: string,
): Promise<InquiryResultFacts | undefined> {
  if (!isUuid(inquiryId)) return undefined;
  const lead = await tx.db
    .selectFrom('inquiry.inquiry')
    .select(['id', 'contact_id', 'location_id', 'stage_id', 'outcome', 'created_at'])
    .where('id', '=', inquiryId)
    .executeTakeFirst();
  if (!lead) return undefined;
  const touch = await tx.db
    .selectFrom('inquiry.first_touch')
    .select(['provenance', 'source_category'])
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  const ids = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select([
      'gclid',
      'gbraid',
      'wbraid',
      'fbclid',
      'fbc',
      'ctwa_clid',
      'meta_lead_id',
      'clicked_at',
      'wa_clicked_at',
    ])
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  const moves = await tx.db
    .selectFrom('inquiry.stage_change')
    .select(['from_stage_id', 'to_stage_id', 'outcome', 'origin', 'changed_at'])
    .where('inquiry_id', '=', inquiryId)
    .orderBy('changed_at')
    .orderBy('id')
    .execute();
  const stages = await tx.db.selectFrom('inquiry.stage').select(['id', 'category']).execute();
  const category = new Map(stages.map((s) => [s.id, s.category]));
  // the first stage: where the first move came from, or the stage now when it never moved
  const firstStage = moves[0]?.from_stage_id ?? lead.stage_id;
  const links = await tx.db
    .selectFrom('inquiry.attendee_link')
    .select(['booking_attendee_id', 'linked_at'])
    .where('inquiry_id', '=', inquiryId)
    .orderBy('linked_at')
    .orderBy('id')
    .execute();
  return {
    inquiryId: lead.id,
    contactId: lead.contact_id,
    locationId: lead.location_id,
    stageId: lead.stage_id,
    outcome: lead.outcome,
    createdAt: new Date(lead.created_at),
    provenance: touch?.provenance ?? null,
    whatsappAd: touch?.source_category === 'whatsapp_ad',
    clickIds: ids
      ? {
          gclid: ids.gclid,
          gbraid: ids.gbraid,
          wbraid: ids.wbraid,
          fbclid: ids.fbclid,
          fbc: ids.fbc,
          ctwaClid: ids.ctwa_clid,
          metaLeadId: ids.meta_lead_id,
          clickedAt: at(ids.clicked_at),
          waClickedAt: at(ids.wa_clicked_at) ?? (ids.ctwa_clid ? at(ids.clicked_at) : null),
        }
      : null,
    stageEntries: [
      {
        toStageId: firstStage,
        outcome: category.get(firstStage) ?? 'open',
        origin: 'created',
        changedAt: new Date(lead.created_at),
      },
      // the moves of a settings delete (origin `settings_move`) are no stage transition: never a result to send
      ...moves
        .filter((m) => m.origin !== 'settings_move')
        .map((m) => ({
          toStageId: m.to_stage_id,
          outcome: m.outcome,
          origin: m.origin,
          changedAt: new Date(m.changed_at),
        })),
    ],
    links: links.map((l) => ({ attendeeId: l.booking_attendee_id, linkedAt: new Date(l.linked_at) })),
  };
}

/** The leads linked to these visit seats, by id (the order the ad-result module locks them in). */
export async function inquiriesOfAttendees(tx: TenantTx, attendeeIds: readonly string[]): Promise<string[]> {
  const ids = attendeeIds.filter(isUuid);
  if (ids.length === 0) return [];
  const rows = await tx.db
    .selectFrom('inquiry.attendee_link')
    .select('inquiry_id')
    .distinct()
    .where('booking_attendee_id', 'in', ids)
    .orderBy('inquiry_id')
    .execute();
  return rows.map((r) => r.inquiry_id);
}

/**
 * M16-12a: the number a lead holds in one of its own fields, for the value of an ad result read at sending. Only an active number
 * field of leads with the classification `normal` counts (a sensitive or health field is never sent); empty, not a number or another
 * field: null (the result goes without a value). Read only, in memory.
 */
export async function inquiryResultNumber(
  tx: TenantTx,
  inquiryId: string,
  fieldId: string,
): Promise<number | null> {
  if (!isUuid(inquiryId) || !isUuid(fieldId)) return null;
  const f = await getFieldDefinition(tx, fieldId);
  if (
    f?.entityType !== 'inquiry' ||
    f.type !== 'number' ||
    f.classification !== 'normal' ||
    f.status !== 'active'
  )
    return null;
  const r = await tx.db
    .selectFrom('inquiry.inquiry')
    .select(sql<unknown>`custom_values -> ${f.id}::text`.as('v')) // the values are kept by field id
    .where('id', '=', inquiryId)
    .executeTakeFirst();
  const v = r?.v;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}
