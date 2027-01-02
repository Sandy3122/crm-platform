// Inquiry commands (M1-11a; PADR-014, 018, 030, 034, 052). An Inquiry is one enquiry of one Contact at one Location.
// Each command runs inside the caller's tenant transaction and writes, in that same transaction, the record, a
// change-feed entry (ids and versions only), an audit row (ids and codes only) and, where reporting needs it, a
// business event. No name, click id or free text goes to the feed, the audit data, an event or an error.
//
// Rules (tested in test/inquiry.test.ts):
//  * One pipeline of stages per tenant. A stage move copies the stage's category into the Inquiry's STORED outcome
//    (open, won, lost); reports read that, never the stage list. Lost needs a lost reason; reopening clears it.
//  * Attribution (first touch) is written once, in the create transaction; the database refuses any change.
//    Click ids, lead ids and raw source values are kept apart (erasable) and never returned.
//  * patient_kind is decided at creation (an attended visit before now: existing) and never recomputed.
//  * A Contact or a Company can be a Referrer; the credit can be set, corrected or cleared later. A change marks the
//    old reporting keys dirty before it and the new ones after it (`Reporting.markDirtyFor`).
//  * Merging two Contacts moves the loser's Inquiries and Referrer; erasing a Contact deletes its Inquiries'
//    identifiers and free text and keeps source, campaign, stage and outcome (`inquiryMergeMover`,
//    `inquiryErasureHook`, registered by the composition root).
//  * The search row (M8-09, `indexInquiry`: the Contact's name and the Inquiry's Location) is written in the same
//    transaction as a create, an update and a merge, and removed by an erasure.
import { audit } from '../../platform/audit/index.ts';
import { exitRunsOfRecord } from '../../platform/automation/records.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { RequestChannel, SourceCategory } from '../../platform/db/schema.ts';
import { type EventBus, type EventInput, isEventOrigin } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import {
  applyFieldValues,
  catalogueId,
  changedCustomFields,
  deleteFieldIndexRows,
  listFieldDefinitions,
} from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { clearLeadLogLinks } from '../../platform/inbound/lead-outcome.ts';
import { websiteWhatsappReady, whatsappTrackingReady } from '../../platform/inbound/websites.ts';
import type { ParameterTemplate } from '../../platform/parameters/index.ts';
import { type FieldCatalogue, Grants } from '../../platform/policy/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { deleteSearchRows } from '../../platform/search/index.ts';
import { lockCompanyShared } from '../company/index.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';
import { adNameOrNull, adNamesReady } from './ad-names.ts';
import {
  DENTAL_INACTIVITY_TEMPLATE,
  ensureInactivityParameter,
  type InactivityConfig,
  inactivityConfig,
} from './inactivity.ts';
import { mapWritable } from './map-writable.ts';
import { INQUIRY_ENTITY, indexInquiry } from './search-index.ts';
import { type LeadSiteMarks, siteMarkColumns } from './site-marks.ts';
import {
  newResultSeed,
  type ParsedVisit,
  parseVisit,
  storeOtherClickIds,
  storeTouches,
  type VisitInput,
} from './visit.ts';

/**
 * The Contact module's context plus the two platform services the Inquiry commands reach: the event bus (reporting
 * and automations react to Inquiry events) and reporting (to mark the old rollup keys of a moved Inquiry). Both are
 * optional so a Contact-only caller (a merge, an erasure) can run the Inquiry mover and hook.
 */
export type InquiryCtx = ContactCtx & {
  bus?: EventBus;
  /** set only by automation actions: the run's chain depth, carried on every event this write publishes */
  chainDepth?: number;
  /** set only by automation actions (M16-08c): the event that started the run, as the cause of every event published */
  causationId?: string;
  reporting?: Reporting;
  /** the composition root's one inactivity config (seeding parameter version 1); default: the dental template */
  inactivity?: InactivityConfig;
};

export type Outcome = 'open' | 'won' | 'lost';
export type OutcomeReason = 'explicit' | 'inactivity' | 'automation';
export type AttendeeLinkMethod = 'exact' | 'auto_matched' | 'staff_confirmed';

export const SOURCE_CATEGORIES: readonly SourceCategory[] = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
  'unknown',
];
const LINK_METHODS: readonly AttendeeLinkMethod[] = ['exact', 'auto_matched', 'staff_confirmed'];
const PROVENANCE = /^(captured|imported:[a-z][a-z0-9_]{0,31})$/;
const REQUEST_CHANNELS: readonly RequestChannel[] = ['website', 'webhook', 'meta_form'];
const AD_CODE = /^[A-Za-z0-9_.:-]{1,100}$/;

export interface FirstTouch {
  provenance: string;
  sourceCategory: SourceCategory;
  sourceId: string | null;
  campaignId: string | null;
  adsetId: string | null;
  adId: string | null;
  formId: string | null;
  organic: boolean;
  waSourceType: string | null;
  /** null when an import did not know it */
  firstTouchAt: Date | null;
}

export interface InquiryRecord {
  id: string;
  contactId: string;
  locationId: string;
  stageId: string;
  outcome: Outcome;
  closedAt: Date | null;
  outcomeReason: OutcomeReason | null;
  lostReasonId: string | null;
  assigneeMembershipId: string | null;
  patientKind: 'new' | 'existing';
  referrerId: string | null;
  lastActivityAt: Date;
  customValues: Record<string, unknown>;
  version: number;
  createdAt: Date;
  firstTouch: FirstTouch;
}

export class StaleInquiryVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

export interface InquiryCustomWrite {
  /** definition id -> value; null clears */
  changes: Record<string, unknown>;
  grants: Grants;
  catalogue: FieldCatalogue;
  /**
   * M16-03a: a lead from outside (Meta form, website form, form API) is created even when a required field of the business
   * is empty: nobody can be asked to fill it, and refusing would lose the person. Staff routes never set it.
   */
  skipRequired?: boolean;
}

/** The stages, lost reasons and sources a tenant starts with (configuration, injected; never a code path). */
export interface InquiryTemplate {
  stages: {
    key: string;
    label: string;
    category: Outcome;
    initial?: boolean;
    inactivityTarget?: boolean;
  }[];
  lostReasons: { key: string; label: string }[];
  sources: { key: string; label: string; category: SourceCategory }[];
  /** the inactivity rule's starting value and the range the tenant may move it in (default: the dental choice) */
  inactivityDays?: ParameterTemplate;
}

export const DEFAULT_INQUIRY_TEMPLATE: InquiryTemplate = {
  stages: [
    { key: 'new', label: 'New', category: 'open', initial: true },
    { key: 'contacted', label: 'Contacted', category: 'open' },
    { key: 'booked', label: 'Booked', category: 'open' },
    { key: 'won', label: 'Won', category: 'won' },
    { key: 'lost', label: 'Lost', category: 'lost' },
    { key: 'no_response', label: 'No response', category: 'lost', inactivityTarget: true },
  ],
  lostReasons: [
    { key: 'price', label: 'Price' },
    { key: 'no_response_other', label: 'No response (other)' },
    { key: 'went_elsewhere', label: 'Went elsewhere' },
    { key: 'not_eligible', label: 'Not eligible' },
    { key: 'other', label: 'Other' },
  ],
  sources: [
    { key: 'meta_ads', label: 'Meta ads', category: 'meta_ads' },
    { key: 'whatsapp_ad', label: 'WhatsApp ad', category: 'whatsapp_ad' },
    { key: 'google_ads', label: 'Google ads', category: 'google_ads' },
    { key: 'website', label: 'Website', category: 'website' },
    { key: 'referral', label: 'Referral', category: 'referral' },
    { key: 'walk_in', label: 'Walk-in', category: 'walk_in' },
    { key: 'phone', label: 'Phone', category: 'phone' },
    { key: 'organic_social', label: 'Organic social', category: 'organic_social' },
    { key: 'other', label: 'Other', category: 'other' },
    { key: 'unknown', label: 'Unknown', category: 'unknown' },
  ],
};

/** The dental vertical's template (injected at the composition root until src/verticals/dental exists). */
export const dentalInquiryTemplate: InquiryTemplate = {
  ...DEFAULT_INQUIRY_TEMPLATE,
  inactivityDays: DENTAL_INACTIVITY_TEMPLATE,
};

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

interface Row {
  id: string;
  contact_id: string;
  location_id: string;
  stage_id: string;
  outcome: Outcome;
  closed_at: Date | null;
  outcome_reason: OutcomeReason | null;
  lost_reason_id: string | null;
  assignee_membership_id: string | null;
  patient_kind: 'new' | 'existing';
  referrer_id: string | null;
  last_activity_at: Date;
  custom_values: unknown;
  version: number;
  created_at: Date;
  provenance: string;
  source_category: SourceCategory;
  source_id: string | null;
  campaign_id: string | null;
  adset_id: string | null;
  ad_id: string | null;
  form_id: string | null;
  organic: boolean;
  wa_source_type: string | null;
  first_touch_at: Date | null;
}

const toRecord = (r: Row): InquiryRecord => ({
  id: r.id,
  contactId: r.contact_id,
  locationId: r.location_id,
  stageId: r.stage_id,
  outcome: r.outcome,
  closedAt: r.closed_at,
  outcomeReason: r.outcome_reason,
  lostReasonId: r.lost_reason_id,
  assigneeMembershipId: r.assignee_membership_id,
  patientKind: r.patient_kind,
  referrerId: r.referrer_id,
  lastActivityAt: r.last_activity_at,
  customValues: r.custom_values as Record<string, unknown>,
  version: r.version,
  createdAt: r.created_at,
  firstTouch: {
    provenance: r.provenance,
    sourceCategory: r.source_category,
    sourceId: r.source_id,
    campaignId: r.campaign_id,
    adsetId: r.adset_id,
    adId: r.ad_id,
    formId: r.form_id,
    organic: r.organic,
    waSourceType: r.wa_source_type,
    firstTouchAt: r.first_touch_at,
  },
});

/** The Inquiry with its first touch; the identifier table is never read here. */
const selectInquiries = (tx: TenantTx) =>
  tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('inquiry.first_touch as f', (j) =>
      j.onRef('f.tenant_id', '=', 'i.tenant_id').onRef('f.inquiry_id', '=', 'i.id'),
    )
    .select([
      'i.id',
      'i.contact_id',
      'i.location_id',
      'i.stage_id',
      'i.outcome',
      'i.closed_at',
      'i.outcome_reason',
      'i.lost_reason_id',
      'i.assignee_membership_id',
      'i.patient_kind',
      'i.referrer_id',
      'i.last_activity_at',
      'i.custom_values',
      'i.version',
      'i.created_at',
      'f.provenance',
      'f.source_category',
      'f.source_id',
      'f.campaign_id',
      'f.adset_id',
      'f.ad_id',
      'f.form_id',
      'f.organic',
      'f.wa_source_type',
      'f.first_touch_at',
    ]);

const membershipOf = (c: InquiryCtx): string | null =>
  c.actor.actorType === 'membership' ? c.actor.actorId : null;

async function log(c: InquiryCtx, action: string, id: string, version: number, op: 'created' | 'updated') {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'inquiry',
    entityId: id,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, { ...c.actor, action, entityType: 'inquiry', entityId: id, data: { version } });
}

/** A business event for reporting and automations; origins that never emit (restore, import ...) emit nothing. */
async function emit(
  c: InquiryCtx,
  type: string,
  id: string,
  version: number,
  data?: EventInput['data'],
): Promise<void> {
  if (!c.bus || !isEventOrigin(c.origin)) return;
  await c.bus.emit(c.tx, {
    type,
    origin: c.origin,
    entityType: 'inquiry',
    entityId: id,
    entityVersion: version,
    correlationId: c.actor.correlationId,
    ...(c.causationId ? { causationId: c.causationId } : {}),
    chainDepth: c.chainDepth ?? c.events?.chainDepth ?? 0,
    ...(data ? { data } : {}),
  });
}

/** Mark the rollup keys this Inquiry is in NOW (before a change: the old keys; after it: the new ones). */
async function markKeys(c: InquiryCtx, type: string, id: string): Promise<void> {
  await c.reporting?.markDirtyFor(c.tx, {
    type,
    entityType: 'inquiry',
    entityId: id,
    correlationId: c.actor.correlationId,
  });
}

/** Another tenant's id, an unknown id and a malformed id are the same: undefined (RLS hides the other tenant's row). */
export async function getInquiry(tx: TenantTx, id: string): Promise<InquiryRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await selectInquiries(tx).where('i.id', '=', id).executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

/**
 * Lock an Inquiry for a change the way erasure and merge lock: its Contact first (FOR SHARE, which also refuses a
 * merged Contact with 409 and an erased one with 410 during the lag, then 404), then the Inquiry (FOR UPDATE).
 * `extraContacts` (a Referrer's Contact) are locked with it, all in id order like a merge locks its pair.
 */
async function lockInquiryAndContact(
  c: InquiryCtx,
  id: string,
  expectedVersion?: number,
  extraContacts: string[] = [],
  opts: { noWait?: boolean } = {},
) {
  const seen = isUuid(id)
    ? await c.tx.db.selectFrom('inquiry.inquiry').select('contact_id').where('id', '=', id).executeTakeFirst()
    : undefined;
  if (!seen) throw new ProblemError('not_found');
  for (const contactId of [...new Set([seen.contact_id, ...extraContacts])].sort())
    await lockContactShared(c, contactId, opts);
  const cur = await lockInquiry(c, id, expectedVersion);
  // a merge moved it to another Contact between the read and the lock
  if (cur.contact_id !== seen.contact_id) throw new ProblemError('not_found');
  return cur;
}

/**
 * M16-08c: the lock an automation action takes before it reads what it will decide on: the Contact first (a merged one
 * answers 409, an erased one 410 or 404), then the lead, exactly as every command of this module locks. The commands that
 * write afterwards take the same locks again in the same transaction, which costs nothing. Returns the lead as it is now.
 */
export async function lockInquiryForChange(
  c: InquiryCtx,
  id: string,
  /** M16-08c: do not wait for the Contact's lock (see `lockContactShared`); the caller holds a savepoint */
  opts: { noWait?: boolean } = {},
): Promise<InquiryRecord> {
  await lockInquiryAndContact(c, id, undefined, [], opts);
  return (await getInquiry(c.tx, id)) as InquiryRecord;
}

/**
 * M16-08f F2: how a lead's request came in, as an automation's answer needs it (05f §47 addition B): the channel lead intake
 * recorded (`website`, `webhook`, `meta_form`; null: typed by staff, sent through the public API, loaded, or a webhook whose
 * "submitted at" could not be used), the first touch's provenance and time, and when the lead was stored. Ids and codes
 * only. Undefined: no such lead here (another tenant's reads as missing).
 */
export async function leadRequestOf(
  tx: TenantTx,
  inquiryId: string,
): Promise<
  | { channel: RequestChannel | null; provenance: string; firstTouchAt: Date | null; createdAt: Date }
  | undefined
> {
  if (!isUuid(inquiryId)) return undefined;
  const r = await tx.db
    .selectFrom('inquiry.inquiry as i')
    .leftJoin('inquiry.first_touch as f', 'f.inquiry_id', 'i.id')
    .select(['i.created_at', 'f.request_channel', 'f.provenance', 'f.first_touch_at'])
    .where('i.id', '=', inquiryId)
    .executeTakeFirst();
  if (!r) return undefined;
  return {
    channel: r.request_channel ?? null,
    // no first touch row at all: nothing proves a request
    provenance: r.provenance ?? 'unknown',
    firstTouchAt: r.first_touch_at ?? null,
    createdAt: new Date(r.created_at),
  };
}

/**
 * M16-08c (PADR-101 amendment): a field, stage or Location changed by an automation is not activity of the business, so it
 * leaves the inactivity clock alone; otherwise an automation that touches leads would keep dead leads open for ever. An
 * assignment counts as activity whatever made it (by role or a named person), as it always did, and so does a REOPEN (a
 * closed lead moved to an open stage), or the inactivity rule and an automation would close and reopen it every day.
 */
const isAutomation = (c: InquiryCtx): boolean => c.origin === 'automation';

/** The row, locked for a change; not_found like an unknown one. */
async function lockInquiry(c: InquiryCtx, id: string, expectedVersion?: number) {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('inquiry.inquiry')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (expectedVersion !== undefined && expectedVersion !== cur.version)
    throw new StaleInquiryVersion(cur.version);
  return cur;
}

/**
 * Seed the tenant's stages, lost reasons and sources from the template. Idempotent: a key that exists is left as it
 * is (the tenant may have changed its label or retired it). A per-tenant advisory lock makes two first calls one.
 */
export async function ensureInquirySetup(
  c: InquiryCtx,
  template: InquiryTemplate = DEFAULT_INQUIRY_TEMPLATE,
  /** the one inactivity config the composition root built (routes and work kinds get the same one) */
  inactivity?: InactivityConfig,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, 1101))`.execute(
    c.tx.db,
  );
  const now = c.clock.now();
  const hasStages = await c.tx.db.selectFrom('inquiry.stage').select('id').limit(1).executeTakeFirst();
  if (!hasStages) {
    let position = 0;
    for (const s of template.stages)
      await c.tx.db
        .insertInto('inquiry.stage')
        .values({
          key: s.key,
          label: s.label,
          category: s.category,
          position: position++,
          is_initial: s.initial === true,
          is_inactivity_target: s.inactivityTarget === true,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing())
        .execute();
  }
  for (const r of template.lostReasons)
    await c.tx.db
      .insertInto('inquiry.lost_reason')
      .values({ key: r.key, label: r.label, created_at: now })
      .onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing())
      .execute();
  for (const s of template.sources)
    await c.tx.db
      .insertInto('inquiry.source')
      .values({ key: s.key, label: s.label, category: s.category, created_at: now })
      .onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing())
      .execute();
  // the inactivity rule's version 1 (forward, effective now) when the tenant has none
  await ensureInactivityParameter(
    c.tx,
    c.clock,
    inactivity ?? c.inactivity ?? inactivityConfig(template.inactivityDays ?? DENTAL_INACTIVITY_TEMPLATE),
  );
}

async function ensureSetupOnce(c: InquiryCtx): Promise<void> {
  const any = await c.tx.db.selectFrom('inquiry.stage').select('id').limit(1).executeTakeFirst();
  if (!any) await ensureInquirySetup(c);
}

export interface CreateInquiryInput {
  contactId: string;
  locationId: string;
  sourceCategory?: string;
  sourceId?: string;
  campaignId?: string;
  adsetId?: string;
  adId?: string;
  /** M15-S111: the Meta campaign, ad set and ad names (lead intake only); kept from schema 111, left out below it */
  campaignName?: string;
  adsetName?: string;
  adName?: string;
  formId?: string;
  organic?: boolean;
  waSourceType?: string;
  /** `captured` (default) or `imported:<system>` */
  provenance?: string;
  /** click ids, lead ids and raw values: stored apart, erasable, never returned */
  identifiers?: {
    ctwaClid?: string;
    metaLeadId?: string;
    waSourceUrl?: string;
    waHeadline?: string;
    rawSourceValue?: string;
  };
  patientKind?: 'new' | 'existing';
  assigneeMembershipId?: string;
  custom?: InquiryCustomWrite;
  firstTouchAt?: Date;
  /**
   * M16-08f F2a: how the person's request came in (a website form, an incoming webhook, a Meta lead form). Set by lead intake
   * ONLY (src/app/lead-intake.ts), once: the public API and staff never set it (their body does not know the field), and the
   * first touch is never updated. It needs the provenance `captured`.
   */
  requestChannel?: RequestChannel;
  /** M16-02: the website visit that made the Lead; what breaks a limit is dropped and counted, never refused */
  visit?: VisitInput;
  /**
   * M15-S7 (PADR-105): a lead made from a chat: the website's own visitor id and the code the chat matched, and the New / Returning
   * label. Written with the Lead only (the label may afterwards only be emptied); nothing on schema 107. Set by lead intake only.
   */
  siteMarks?: LeadSiteMarks;
}

async function assertLocation(c: InquiryCtx, locationId: string): Promise<void> {
  const ok = isUuid(locationId)
    ? await c.tx.db
        .selectFrom('platform.location')
        .select('id')
        .where('id', '=', locationId)
        .executeTakeFirst()
    : undefined;
  // another tenant's Location and an unknown one are refused the same way
  if (!ok) bad('location_id', 'unknown');
}

async function assertMembership(c: InquiryCtx, membershipId: string | null | undefined): Promise<void> {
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

function validateAttribution(input: CreateInquiryInput): void {
  if (
    input.sourceCategory !== undefined &&
    !SOURCE_CATEGORIES.includes(input.sourceCategory as SourceCategory)
  )
    bad('source_category', 'invalid');
  if (input.provenance !== undefined && !PROVENANCE.test(input.provenance)) bad('provenance', 'invalid');
  if (input.requestChannel !== undefined) {
    if (!REQUEST_CHANNELS.includes(input.requestChannel)) bad('request_channel', 'invalid');
    // a request the person made is captured, never imported
    if ((input.provenance ?? 'captured') !== 'captured') bad('request_channel', 'invalid');
  }
  for (const [field, v] of [
    ['campaign_id', input.campaignId],
    ['adset_id', input.adsetId],
    ['ad_id', input.adId],
    ['form_id', input.formId],
    ['wa_source_type', input.waSourceType],
  ] as const)
    if (v !== undefined && v !== null && !AD_CODE.test(v)) bad(field, 'invalid');
  if (input.sourceId !== undefined && !isUuid(input.sourceId)) bad('source_id', 'unknown');
  for (const [field, v] of Object.entries(input.identifiers ?? {}))
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 500)) bad(field, 'invalid');
  if (input.patientKind !== undefined && !['new', 'existing'].includes(input.patientKind))
    bad('patient_kind', 'invalid');
}

export async function createInquiry(c: InquiryCtx, input: CreateInquiryInput): Promise<InquiryRecord> {
  validateAttribution(input);
  // Lock the Contact against a concurrent erasure or merge and check it is still active: they look for Inquiries
  // under their own lock, so an Inquiry created after that look would keep identifiers of an erased person.
  await lockContactShared(c, input.contactId);
  await assertLocation(c, input.locationId);
  await assertMembership(c, input.assigneeMembershipId);
  await ensureSetupOnce(c);
  const initial = await c.tx.db
    .selectFrom('inquiry.stage')
    .select('id')
    .where('is_initial', '=', true)
    .where('retired_at', 'is', null)
    .executeTakeFirst();
  // the tenant retired its only initial stage: a clean refusal, never a 500
  if (!initial) throw new ProblemError('inquiry_stage_retired');
  if (input.sourceId !== undefined) {
    const src = await c.tx.db
      .selectFrom('inquiry.source')
      .select('id')
      .where('id', '=', input.sourceId)
      .executeTakeFirst();
    if (!src) bad('source_id', 'unknown');
  }
  const now = c.clock.now();
  const patientKind =
    input.patientKind ??
    ((await c.tx.db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('contact_id', '=', input.contactId)
      .where('status', '=', 'attended')
      .where('attended_at', '<', now)
      .limit(1)
      .executeTakeFirst())
      ? 'existing'
      : 'new');
  const id = uuidv7();
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'inquiry',
        recordId: id,
        current: {},
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: input.custom.skipRequired !== true,
      })
    : {};
  await c.tx.db
    .insertInto('inquiry.inquiry')
    .values({
      id,
      contact_id: input.contactId,
      location_id: input.locationId,
      stage_id: initial.id,
      outcome: 'open',
      patient_kind: patientKind,
      assignee_membership_id: input.assigneeMembershipId ?? null,
      last_activity_at: now,
      custom_values: JSON.stringify(custom) as never,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await c.tx.db
    .insertInto('inquiry.first_touch')
    .values({
      inquiry_id: id,
      provenance: input.provenance ?? 'captured',
      source_category: (input.sourceCategory as SourceCategory | undefined) ?? 'unknown',
      source_id: input.sourceId ?? null,
      campaign_id: input.campaignId ?? null,
      adset_id: input.adsetId ?? null,
      ad_id: input.adId ?? null,
      form_id: input.formId ?? null,
      organic: input.organic === true,
      wa_source_type: input.waSourceType ?? null,
      first_touch_at: input.firstTouchAt ?? now,
      captured_at: now,
      request_channel: input.requestChannel ?? null,
      ...(await adNameColumns(c.tx, input)),
    })
    .execute();
  const visit = parseVisit(input.visit, now);
  await writeIdentifiers(c, id, input.identifiers ?? {}, visit, await siteMarkColumns(c.tx, input.siteMarks));
  await storeTouches(c.tx, id, visit, now);
  await storeOtherClickIds(c.tx, id, visit, now);
  await indexInquiry(c.tx, c.clock, id);
  await log(c, 'inquiry.created', id, 1, 'created');
  await emit(c, 'inquiry.created', id, 1);
  // only how many: never which name or value (they are typed by a visitor)
  if (visit.dropped > 0) input.visit?.onDropped?.(visit.dropped);
  return (await getInquiry(c.tx, id)) as InquiryRecord;
}

/** M15-S111: the Meta ad names of a new Lead, as checked values; none on schema 110 (the columns are not there) or when none came. */
async function adNameColumns(
  tx: TenantTx,
  input: CreateInquiryInput,
): Promise<{ campaign_name?: string | null; adset_name?: string | null; ad_name?: string | null }> {
  const names = {
    campaign_name: adNameOrNull(input.campaignName),
    adset_name: adNameOrNull(input.adsetName),
    ad_name: adNameOrNull(input.adName),
  };
  if (names.campaign_name === null && names.adset_name === null && names.ad_name === null) return {};
  return (await adNamesReady(tx)) ? names : {};
}

/**
 * The identifier row of a new Lead: every Lead has one now, for its result seed (M16-02). With a click id (also the WhatsApp
 * one) the click time is the one told, else the moment the Lead is stored; without any click id none is kept. M16-06: a
 * WhatsApp click filled in later from a linked thread gets a time of its own (wa_clicked_at); afterwards an empty place may
 * only be filled and a value emptied, never changed (the trigger of migration 000090).
 */
async function writeIdentifiers(
  c: InquiryCtx,
  id: string,
  ids: NonNullable<CreateInquiryInput['identifiers']>,
  visit: ParsedVisit,
  /** M15-S7: the checked marks and label of a lead made from a chat (siteMarkColumns); empty otherwise */
  marks: Awaited<ReturnType<typeof siteMarkColumns>> = {},
): Promise<void> {
  const anyClick = Object.values(visit.clickIds).some((v) => v !== null) || !!ids.ctwaClid;
  await c.tx.db
    .insertInto('inquiry.first_touch_identifier')
    .values({
      inquiry_id: id,
      // an empty text is none (before M16-02 a Lead with only empty identifiers had no row)
      ctwa_clid: ids.ctwaClid || null,
      meta_lead_id: ids.metaLeadId || null,
      wa_source_url: ids.waSourceUrl || null,
      wa_headline: ids.waHeadline || null,
      raw_source_value: ids.rawSourceValue || null,
      ...visit.clickIds,
      // with a click id there is always a click time, so its deletion finds it by the index (migration 000083)
      clicked_at: anyClick ? (visit.clickedAt ?? c.clock.now()) : null,
      result_seed: newResultSeed(),
      ...marks,
    })
    .execute();
}

/** The Inquiry of this tenant that came from this Meta lead (M12-05), if any. An erasure deletes the id with its row. */
export async function leadOfMetaLead(tx: TenantTx, metaLeadId: string): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select('inquiry_id')
    .where('meta_lead_id', '=', metaLeadId)
    .orderBy('inquiry_id')
    .limit(1)
    .executeTakeFirst();
  return r?.inquiry_id;
}

/** Whether an Inquiry of this tenant came from this Meta lead (M12-05). */
export async function hasLeadOfMetaLead(tx: TenantTx, metaLeadId: string): Promise<boolean> {
  return (await leadOfMetaLead(tx, metaLeadId)) !== undefined;
}

export interface InquiryQuery {
  after?: string;
  limit: number;
  /** the Locations the caller may see Inquiries in (applied inside the query) */
  locations: 'all' | string[];
  contactId?: string;
  stageId?: string;
  outcome?: Outcome;
  sourceCategory?: string;
  referrerId?: string;
}

/** A page of Inquiries in id order, filtered by ids and categories only. */
export async function listInquiries(tx: TenantTx, q: InquiryQuery): Promise<InquiryRecord[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  for (const v of [q.after, q.contactId, q.stageId, q.referrerId])
    if (v !== undefined && !isUuid(v)) return [];
  let query = selectInquiries(tx).orderBy('i.id').limit(q.limit);
  if (q.locations !== 'all') query = query.where('i.location_id', 'in', q.locations);
  if (q.after) query = query.where('i.id', '>', q.after);
  if (q.contactId) query = query.where('i.contact_id', '=', q.contactId);
  if (q.stageId) query = query.where('i.stage_id', '=', q.stageId);
  if (q.outcome) query = query.where('i.outcome', '=', q.outcome);
  if (q.sourceCategory) query = query.where('f.source_category', '=', q.sourceCategory as SourceCategory);
  if (q.referrerId) query = query.where('i.referrer_id', '=', q.referrerId);
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/** Every Inquiry of one Contact (the route checks the Contact is visible). */
export async function listInquiriesOfContact(tx: TenantTx, contactId: string): Promise<InquiryRecord[]> {
  if (!isUuid(contactId)) return [];
  const rows = await selectInquiries(tx).where('i.contact_id', '=', contactId).orderBy('i.id').execute();
  return rows.map((r) => toRecord(r as Row));
}

/**
 * The Inquiries among `ids` the caller's Location scope lets through, in id order. For a candidate set computed
 * elsewhere (a custom-field filter's typed-index match, a reporting drill-down cell) that still needs the same
 * record-level authorization the plain list applies; the caller still runs `seeable()` and `present()` on the
 * result, same as `listInquiries`.
 */
export async function listInquiriesByIds(
  tx: TenantTx,
  q: { ids: string[]; locations: 'all' | string[] },
): Promise<InquiryRecord[]> {
  const ids = [...new Set(q.ids.filter(isUuid))];
  if (ids.length === 0 || (q.locations !== 'all' && q.locations.length === 0)) return [];
  let query = selectInquiries(tx).where('i.id', 'in', ids).orderBy('i.id');
  if (q.locations !== 'all') query = query.where('i.location_id', 'in', q.locations);
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/**
 * Every Inquiry id in this viewer's own Location scope, held ones left out per the SAME per-Location
 * `retention_hold.view` check `heldVisibleTo` applies elsewhere (the Contact's own Location, not the
 * Inquiry's) -- the exact check still runs afterward too, in `seeable()`, on whatever this id set is used to
 * fetch; this function exists only to bound a CANDIDATE set before it meets a shared cap, never to be the
 * final word on visibility by itself.
 *
 * Why this exists: a global cap applied before Location/hold narrowing (as `queryFieldIndex`'s own `limit`
 * is) makes which of a restricted viewer's OWN records survive the cap depend on how many records outside
 * their scope happen to sort ahead of them -- a cross-scope side channel, not just an incomplete page. Pass
 * this id set as `queryFieldIndex`'s `recordIds` so the cap applies only within the viewer's own scope.
 *
 * `seen`, when given, receives how many of the returned ids belong to a held Contact (a holder's count, for the audit row
 * of a read that counts them without opening any record).
 */
export async function visibleInquiryIds(
  tx: TenantTx,
  q: { locations: 'all' | string[]; created?: { from: Date; before: Date } },
  grants: Grants,
  seen?: { held: number },
): Promise<string[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  let query = tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.tenant_id', '=', 'i.tenant_id').onRef('c.id', '=', 'i.contact_id'),
    )
    .select(['i.id', 'i.contact_id', 'c.location_id as contact_location_id']);
  if (q.locations !== 'all') query = query.where('i.location_id', 'in', q.locations);
  if (q.created)
    query = query.where('i.created_at', '>=', q.created.from).where('i.created_at', '<', q.created.before);
  const rows = await query.execute();
  const held = await heldAmong(tx, 'contact', [...new Set(rows.map((r) => r.contact_id))]);
  const out = rows.filter(
    (r) => !held.has(r.contact_id) || grants.has('retention_hold.view', r.contact_location_id ?? undefined),
  );
  if (seen) seen.held = out.filter((r) => held.has(r.contact_id)).length;
  return out.map((r) => r.id);
}

/** A bulk change asked to skip a record already in the target stage (thrown under the row lock, before any write). */
export class InquiryAlreadyInStage extends Error {
  constructor() {
    super('the Inquiry is already in that stage');
  }
}

/**
 * The stage a move goes to and its lost reason, checked the one way every move checks them: an unknown stage is 400,
 * a retired one 409 inquiry_stage_retired; a lost stage needs a known active lost reason (422 lost_reason_required,
 * 400 for an unknown one) and any other stage refuses one (422 lost_reason_not_allowed).
 */
export async function resolveStageTarget(
  tx: TenantTx,
  input: { stageId: string; lostReasonId?: string | null },
): Promise<{ id: string; category: Outcome; lostReasonId: string | null }> {
  const stage = isUuid(input.stageId)
    ? await tx.db
        .selectFrom('inquiry.stage')
        .select(['id', 'category', 'retired_at'])
        .where('id', '=', input.stageId)
        .executeTakeFirst()
    : undefined;
  if (!stage) return bad('stage_id', 'unknown');
  if (stage.retired_at !== null) throw new ProblemError('inquiry_stage_retired');
  const lostReasonId = input.lostReasonId ?? null;
  if (stage.category === 'lost') {
    if (lostReasonId === null) throw new ProblemError('lost_reason_required');
    const reason = isUuid(lostReasonId)
      ? await tx.db
          .selectFrom('inquiry.lost_reason')
          .select(['id', 'retired_at'])
          .where('id', '=', lostReasonId)
          .executeTakeFirst()
      : undefined;
    if (!reason || reason.retired_at !== null) bad('lost_reason_id', 'unknown');
  } else if (lostReasonId !== null) throw new ProblemError('lost_reason_not_allowed');
  return { id: stage.id, category: stage.category, lostReasonId };
}

/**
 * The candidates of a bulk change, by id: Location, stage, and whether the Contact is under a hold (with the
 * Contact's own Location, where `retention_hold.view` is checked), exactly as `visibleInquiryIds` decides. Unknown
 * ids (and another tenant's: RLS) are simply absent.
 */
export async function bulkCandidates(
  tx: TenantTx,
  ids: string[],
): Promise<
  Map<string, { locationId: string; stageId: string; held: boolean; contactLocationId: string | null }>
> {
  const wanted = [...new Set(ids.filter(isUuid))];
  if (wanted.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.tenant_id', '=', 'i.tenant_id').onRef('c.id', '=', 'i.contact_id'),
    )
    .select(['i.id', 'i.location_id', 'i.stage_id', 'i.contact_id', 'c.location_id as contact_location_id'])
    .where('i.id', 'in', wanted)
    .execute();
  const held = await heldAmong(tx, 'contact', [...new Set(rows.map((r) => r.contact_id))]);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        locationId: r.location_id,
        stageId: r.stage_id,
        held: held.has(r.contact_id),
        contactLocationId: r.contact_location_id ?? null,
      },
    ]),
  );
}

export async function moveStage(
  c: InquiryCtx,
  id: string,
  input: {
    stageId: string;
    lostReasonId?: string | null;
    expectedVersion?: number;
    /** bulk: a record already in the target stage throws InquiryAlreadyInStage (under the lock, nothing written) */
    skipIfAlready?: boolean;
    /**
     * M16-08c: the move is a step of this automation version: a closing stage records the reason `automation` with both
     * ids (the lost and outcome reports read them), never `explicit` as staff work. Staff and bulk moves leave it out.
     */
    automation?: { workflowId: string; workflowVersion: number };
  },
): Promise<InquiryRecord> {
  const cur = await lockInquiryAndContact(c, id, input.expectedVersion);
  if (input.skipIfAlready && cur.stage_id === input.stageId) throw new InquiryAlreadyInStage();
  const stage = await resolveStageTarget(c.tx, input);
  const lostReasonId = stage.lostReasonId;
  const now = c.clock.now();
  const open = stage.category === 'open';
  const reason: OutcomeReason = input.automation ? 'automation' : 'explicit';
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({
      stage_id: stage.id,
      outcome: stage.category,
      closed_at: open ? null : now,
      outcome_reason: open ? null : reason,
      lost_reason_id: lostReasonId,
      outcome_rule_version: null,
      outcome_rule_value: null,
      outcome_workflow_id: open ? null : (input.automation?.workflowId ?? null),
      outcome_workflow_version: open ? null : (input.automation?.workflowVersion ?? null),
      // a reopen (a closed lead to an open stage) is activity whoever made it, or the inactivity rule would close the
      // lead again the next day, and an automation would reopen it, for ever (M16-08c review)
      last_activity_at: isAutomation(c) && !(cur.outcome !== 'open' && open) ? cur.last_activity_at : now,
      version,
      updated_at: now,
    })
    .where('id', '=', cur.id)
    .execute();
  await c.tx.db
    .insertInto('inquiry.stage_change')
    .values({
      inquiry_id: cur.id,
      from_stage_id: cur.stage_id,
      to_stage_id: stage.id,
      outcome: stage.category,
      outcome_reason: open ? null : reason,
      lost_reason_id: lostReasonId,
      origin: c.origin,
      membership_id: membershipOf(c),
      changed_at: now,
    })
    .execute();
  await log(c, 'inquiry.stage_changed', cur.id, version, 'updated');
  await emit(c, 'inquiry.stage_changed', cur.id, version);
  return (await getInquiry(c.tx, cur.id)) as InquiryRecord;
}

export async function setReferrer(
  c: InquiryCtx,
  id: string,
  input: { referrerId: string | null; expectedVersion?: number },
): Promise<InquiryRecord> {
  // the Referrer's Contact is locked with the Inquiry's (Contact first, as erasure and merge lock): a concurrent
  // merge or erasure of either cannot create a self-credit or a credit to an erased person
  const peek =
    input.referrerId === null || !isUuid(input.referrerId)
      ? undefined
      : await c.tx.db
          .selectFrom('inquiry.referrer')
          .select(['contact_id'])
          .where('id', '=', input.referrerId)
          .executeTakeFirst();
  if (input.referrerId !== null && !peek) {
    // still refuse an unknown Inquiry first, like every other route
    await lockInquiry(c, id);
    throw new ProblemError('not_found');
  }
  const cur = await lockInquiryAndContact(
    c,
    id,
    input.expectedVersion,
    peek?.contact_id ? [peek.contact_id] : [],
  );
  // nothing to change: no Referrer lock is taken (a merge may be holding it)
  if (cur.referrer_id === input.referrerId) return (await getInquiry(c.tx, cur.id)) as InquiryRecord;
  if (input.referrerId !== null) {
    // FOR SHARE: a merge that retires this Referrer waits for us (and moves the credit), or we wait and see it retired
    const ref = await c.tx.db
      .selectFrom('inquiry.referrer')
      .select(['id', 'contact_id', 'status'])
      .where('id', '=', input.referrerId)
      .forShare()
      .executeTakeFirst();
    if (!ref) throw new ProblemError('not_found');
    // repointed by a merge between the read and the lock: its Contact was not the one locked
    if (ref.contact_id !== (peek?.contact_id ?? null)) throw new ProblemError('record_merged');
    if (ref.status !== 'active') throw new ProblemError('referrer_retired');
    if (ref.contact_id !== null && ref.contact_id === cur.contact_id)
      throw new ProblemError('referrer_is_self');
  }
  const now = c.clock.now();
  const version = cur.version + 1;
  // the old keys first: once the row changes, the source no longer shows them
  await markKeys(c, 'inquiry.referrer_changed', cur.id);
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ referrer_id: input.referrerId, last_activity_at: now, version, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await c.tx.db
    .insertInto('inquiry.referrer_change')
    .values({
      inquiry_id: cur.id,
      from_referrer_id: cur.referrer_id,
      to_referrer_id: input.referrerId,
      origin: c.origin,
      membership_id: membershipOf(c),
      changed_at: now,
    })
    .execute();
  await markKeys(c, 'inquiry.referrer_changed', cur.id);
  await log(c, 'inquiry.referrer_changed', cur.id, version, 'updated');
  await emit(c, 'inquiry.referrer_changed', cur.id, version);
  return (await getInquiry(c.tx, cur.id)) as InquiryRecord;
}

/**
 * Make a Contact or a Company a Referrer (exactly one). Making one that already is a Referrer returns its row. The
 * Contact or Company is locked first so an erasure, a merge or an archive cannot pass in between.
 */
export async function createReferrer(
  c: InquiryCtx,
  input: { contactId?: string; companyId?: string },
): Promise<{ id: string }> {
  const hasContact = input.contactId !== undefined && input.contactId !== null;
  const hasCompany = input.companyId !== undefined && input.companyId !== null;
  if (hasContact === hasCompany) bad('referrer', 'exactly_one_of_contact_or_company');
  if (hasContact) await lockContactShared(c, input.contactId as string);
  else await lockCompanyShared(c, input.companyId as string);
  const now = c.clock.now();
  const ins = hasContact
    ? await c.tx.db
        .insertInto('inquiry.referrer')
        .values({ contact_id: input.contactId as string, created_at: now })
        .onConflict((oc) => oc.columns(['tenant_id', 'contact_id']).doNothing())
        .returning('id')
        .executeTakeFirst()
    : await c.tx.db
        .insertInto('inquiry.referrer')
        .values({ company_id: input.companyId as string, created_at: now })
        .onConflict((oc) => oc.columns(['tenant_id', 'company_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
  if (ins) {
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'referrer',
      entityId: ins.id,
      entityVersion: 1,
      op: 'created',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
    await audit(c.tx, { ...c.actor, action: 'referrer.created', entityType: 'referrer', entityId: ins.id });
    return { id: ins.id };
  }
  const existing = await c.tx.db
    .selectFrom('inquiry.referrer')
    .select('id')
    .where(hasContact ? 'contact_id' : 'company_id', '=', (input.contactId ?? input.companyId) as string)
    .executeTakeFirstOrThrow();
  return { id: existing.id };
}

/** Link a Booking Attendee (a visit of the Inquiry's own Contact) to the Inquiry. Linking again is a no-op. */
export async function linkAttendee(
  c: InquiryCtx,
  id: string,
  input: { bookingAttendeeId: string; method: AttendeeLinkMethod },
): Promise<{ changed: boolean }> {
  if (!LINK_METHODS.includes(input.method)) bad('method', 'invalid');
  // Lock order as erasure and merge take it: the Contact first (it must still be active), then the Inquiry
  const cur = await lockInquiryAndContact(c, id);
  const att = isUuid(input.bookingAttendeeId)
    ? await c.tx.db
        .selectFrom('platform.booking_attendee')
        .select(['id', 'contact_id'])
        .where('id', '=', input.bookingAttendeeId)
        .executeTakeFirst()
    : undefined;
  if (!att) throw new ProblemError('not_found');
  if (att.contact_id !== cur.contact_id) throw new ProblemError('attendee_contact_mismatch');
  const linkedTo = async () =>
    (
      await sql<{ inquiry_id: string }>`
        select inquiry_id from platform.rv_inquiry_attendee where booking_attendee_id = ${att.id}`.execute(
        c.tx.db,
      )
    ).rows[0]?.inquiry_id;
  const before = await linkedTo();
  if (before !== undefined) {
    if (before === cur.id) return { changed: false };
    throw new ProblemError('attendee_already_linked');
  }
  const now = c.clock.now();
  const ins = await c.tx.db
    .insertInto('inquiry.attendee_link')
    .values({ inquiry_id: cur.id, booking_attendee_id: att.id, method: input.method, linked_at: now })
    .onConflict((oc) => oc.columns(['tenant_id', 'booking_attendee_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!ins) {
    // a concurrent link won the unique key; it is committed and visible to this new statement
    if ((await linkedTo()) === cur.id) return { changed: false };
    throw new ProblemError('attendee_already_linked');
  }
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ last_activity_at: now, version, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'inquiry',
    entityId: cur.id,
    entityVersion: version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry.attendee_linked',
    entityType: 'inquiry',
    entityId: cur.id,
    data: { version, booking_attendee_id: att.id, method: input.method },
  });
  await emit(c, 'inquiry.linked', cur.id, version);
  return { changed: true };
}

/** For later modules (a message, a note): the Inquiry was active. Moves last activity only, never anything else. */
export async function touchInquiry(c: InquiryCtx, id: string): Promise<void> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const done = await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ last_activity_at: c.clock.now() })
    .where('id', '=', id)
    .returning('id')
    .executeTakeFirst();
  if (!done) throw new ProblemError('not_found');
}

export interface UpdateInquiryInput {
  locationId?: string;
  assigneeMembershipId?: string | null;
  custom?: InquiryCustomWrite;
  /** refuse the change when the stored version is different (a lost update) */
  expectedVersion?: number;
}

/** Only the Location, the assignee and custom fields can change; attribution and patient kind never. */
export async function updateInquiry(
  c: InquiryCtx,
  id: string,
  input: UpdateInquiryInput,
): Promise<InquiryRecord> {
  const cur = await lockInquiryAndContact(c, id, input.expectedVersion);
  if (input.locationId !== undefined) await assertLocation(c, input.locationId);
  if (input.assigneeMembershipId !== undefined) await assertMembership(c, input.assigneeMembershipId);
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'inquiry',
        recordId: cur.id,
        current: cur.custom_values as Record<string, unknown>,
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: false,
      })
    : (cur.custom_values as Record<string, unknown>);
  const moves = input.locationId !== undefined && input.locationId !== cur.location_id;
  // a new Location moves the Inquiry between rollup keys: the old keys first, the new ones after
  if (moves) await markKeys(c, 'inquiry.created', cur.id);
  const now = c.clock.now();
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({
      location_id: input.locationId ?? cur.location_id,
      assignee_membership_id:
        input.assigneeMembershipId === undefined ? cur.assignee_membership_id : input.assigneeMembershipId,
      custom_values: JSON.stringify(custom) as never,
      // an automation's field or Location change is no activity; an assignment is, whoever made it (M16-08c)
      last_activity_at:
        isAutomation(c) && input.assigneeMembershipId === undefined ? cur.last_activity_at : now,
      version,
      updated_at: now,
    })
    .where('id', '=', cur.id)
    .execute();
  if (moves) await markKeys(c, 'inquiry.created', cur.id);
  // the search row carries the Location and the Contact's current name (M8-09)
  await indexInquiry(c.tx, c.clock, cur.id);
  await log(c, 'inquiry.updated', cur.id, version, 'updated');
  // the trigger "a custom field changed" (M6-04f): only when a value really changed. One event per update, naming the
  // changed fields by catalogue id (M9-02, for a trigger filtered on one field); never a value or a field key
  const changed = changedCustomFields(cur.custom_values as Record<string, unknown>, custom);
  if (changed.length > 0)
    await emit(c, 'inquiry.field_changed', cur.id, version, {
      changedFields: changed.map((f) => catalogueId({ entityType: 'inquiry', id: f })),
    });
  return (await getInquiry(c.tx, cur.id)) as InquiryRecord;
}

/**
 * M16-03b: fills EMPTY custom fields of one Lead with the options its stored visit maps to (the fill of older leads). Only for
 * origin `parameter_change`: a change-feed entry and an audit row (ids and a count), no business event, no rollup mark, so no
 * automation, message or webhook reacts; the version rises, the inactivity clock (`last_activity_at`) stays.
 *  * Locked as every change locks (the Contact FOR SHARE, then the Lead); a merged, erased, unknown or held person's Lead is
 *    left alone, and after the lock a field is looked at again: a value set meanwhile is never overwritten.
 *  * Written as the intake writes a mapping (`mapWritable`, no rights of a person), one field at a time; a field that cannot
 *    be written any more is skipped before any statement of the write.
 * Answers the field ids filled (empty: nothing done).
 */
export async function fillEmptyFields(
  c: InquiryCtx,
  id: string,
  fields: readonly { fieldId: string; optionId: string }[],
  catalogue: FieldCatalogue,
): Promise<string[]> {
  if (c.origin !== 'parameter_change') throw new Error('fillEmptyFields runs only as a parameter_change');
  let cur: Awaited<ReturnType<typeof lockInquiry>>;
  try {
    cur = await lockInquiryAndContact(c, id);
  } catch (e) {
    if (!(e instanceof ProblemError)) throw e;
    if (e.code !== 'record_erased' && e.code !== 'record_merged' && e.code !== 'not_found') throw e;
    // the answer is about the person the lead had when it was read. A merge that committed between that read and the lock moved
    // the lead to the surviving person, and the loser then answers record_merged (or not_found when the lead moved meanwhile).
    // So the lead is looked at again: when its present person is active, the batch fails and is tried again (the next read finds
    // the lead with its new person), never a silent skip. A lead that is gone, or whose present person is erased or merged, is
    // skipped.
    const now = await c.tx.db
      .selectFrom('inquiry.inquiry as i')
      .innerJoin('contact.contact as p', (j) =>
        j.onRef('p.tenant_id', '=', 'i.tenant_id').onRef('p.id', '=', 'i.contact_id'),
      )
      .select('p.status')
      .where('i.id', '=', id)
      .executeTakeFirst();
    if (now?.status === 'active')
      throw Object.assign(new Error('fill_lead_moved'), { code: 'fill_lead_moved' });
    return [];
  }
  if ((await heldAmong(c.tx, 'contact', [cur.contact_id])).size > 0) return [];
  let custom = { ...((cur.custom_values ?? {}) as Record<string, unknown>) };
  const filled: string[] = [];
  const none = new Grants([]);
  // looked at again under the lock, before any statement of the write: a field archived or an option retired since the read is
  // skipped here; a refusal of the write itself (a change committed between this read and the write) fails the batch, which is
  // tried again and then skips it
  const defs = new Map((await listFieldDefinitions(c.tx, 'inquiry')).map((d) => [d.id, d]));
  for (const f of fields) {
    if (custom[f.fieldId] !== undefined && custom[f.fieldId] !== null) continue;
    if (!mapWritable(defs.get(f.fieldId), f.optionId)) continue;
    custom = await applyFieldValues(c.tx, c.clock, {
      entityType: 'inquiry',
      recordId: cur.id,
      current: custom,
      changes: { [f.fieldId]: f.optionId },
      grants: none,
      catalogue,
      isCreate: false,
    });
    filled.push(f.fieldId);
  }
  if (filled.length === 0) return [];
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ custom_values: JSON.stringify(custom) as never, version, updated_at: c.clock.now() })
    .where('id', '=', cur.id)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'inquiry',
    entityId: cur.id,
    entityVersion: version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry.fields_filled',
    entityType: 'inquiry',
    entityId: cur.id,
    data: { version, origin: 'parameter_change', fields: filled.length },
  });
  return filled;
}

/** Move one Inquiry's credit (or clear it) inside a merge: old keys first, history row, new keys, feed, event. */
async function moveCredit(
  c: InquiryCtx,
  i: { id: string; version: number },
  from: string | null,
  to: string | null,
  now: Date,
): Promise<void> {
  if (!c.reporting)
    throw new Error('inquiryMergeMover moves Referrer credit without reporting: use makeInquiryMergeMover');
  await markKeys(c, 'inquiry.referrer_changed', i.id);
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ referrer_id: to, version: i.version + 1, updated_at: now })
    .where('id', '=', i.id)
    .execute();
  await c.tx.db
    .insertInto('inquiry.referrer_change')
    .values({
      inquiry_id: i.id,
      from_referrer_id: from,
      to_referrer_id: to,
      origin: c.origin,
      membership_id: membershipOf(c),
      changed_at: now,
    })
    .execute();
  await markKeys(c, 'inquiry.referrer_changed', i.id);
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'inquiry',
    entityId: i.id,
    entityVersion: i.version + 1,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await emit(c, 'inquiry.referrer_changed', i.id, i.version + 1);
}

/**
 * The Inquiry module's part of a Contact merge: the loser's Inquiries move to the survivor (attribution and patient
 * kind stay). The loser's Referrer row is repointed to the survivor; when the survivor already is a Referrer, the
 * loser's credits move to the survivor's Referrer and the loser's Referrer is retired. Afterwards no Inquiry may be
 * credited to its own Contact: such a credit is cleared (origin `system`). Every credit move marks the old reporting
 * keys first and the new ones after, so the referral report follows the merge.
 */
async function mergeInquiries(c: InquiryCtx, m: { loserId: string; survivorId: string }) {
  const now = c.clock.now();
  // the rows are locked in id order before the multi-row update, the order the field-index backfill reads them in
  // (M7-12b), so the two cannot deadlock on each other
  await c.tx.db
    .selectFrom('inquiry.inquiry')
    .select('id')
    .where('contact_id', '=', m.loserId)
    .orderBy('id')
    .forUpdate()
    .execute();
  const moved = await c.tx.db
    .updateTable('inquiry.inquiry')
    .set((eb) => ({ contact_id: m.survivorId, version: eb('version', '+', 1), updated_at: now }))
    .where('contact_id', '=', m.loserId)
    .returning(['id', 'version'])
    .execute();
  for (const r of moved) {
    // the Lead is now found by the survivor's name, in the merge's transaction (M8-09)
    await indexInquiry(c.tx, c.clock, r.id);
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'inquiry',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  }
  let credits = 0;
  // FOR UPDATE: a Referrer change racing this merge either finished (its credit is moved below) or waits and then
  // sees the Referrer retired
  const loserRef = await c.tx.db
    .selectFrom('inquiry.referrer')
    .select(['id', 'version'])
    .where('contact_id', '=', m.loserId)
    .forUpdate()
    .executeTakeFirst();
  if (loserRef) {
    const survivorRef = await c.tx.db
      .selectFrom('inquiry.referrer')
      .select(['id'])
      .where('contact_id', '=', m.survivorId)
      // FOR SHARE: kept from being retired underneath the move, without blocking a Referrer change that credits it
      .forShare()
      .executeTakeFirst();
    if (!survivorRef) {
      await c.tx.db
        .updateTable('inquiry.referrer')
        .set({ contact_id: m.survivorId, version: loserRef.version + 1 })
        .where('id', '=', loserRef.id)
        .execute();
    } else {
      const credited = await c.tx.db
        .selectFrom('inquiry.inquiry')
        .select(['id', 'version'])
        .where('referrer_id', '=', loserRef.id)
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const i of credited) {
        await moveCredit(c, i, loserRef.id, survivorRef.id, now);
        credits++;
      }
      await c.tx.db
        .updateTable('inquiry.referrer')
        .set({ status: 'retired', version: loserRef.version + 1 })
        .where('id', '=', loserRef.id)
        .execute();
    }
  }
  // no Inquiry is credited to its own Contact: the survivor's Inquiries credited to the survivor's Referrer
  const self = await c.tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('inquiry.referrer as r', (j) =>
      j.onRef('r.tenant_id', '=', 'i.tenant_id').onRef('r.id', '=', 'i.referrer_id'),
    )
    .select(['i.id', 'i.version', 'i.referrer_id'])
    .where('i.contact_id', '=', m.survivorId)
    .where('r.contact_id', '=', m.survivorId)
    .orderBy('i.id')
    .forUpdate()
    .execute();
  const sys: InquiryCtx = { ...c, origin: 'system' };
  for (const i of self) await moveCredit(sys, i, i.referrer_id, null, now);
  return { inquiries: moved.length, referrer_credits: credits, self_credits_cleared: self.length };
}

/**
 * The merge mover built with the services it needs (the runtime's reporting and bus), for the composition root: a
 * merge through the API then refreshes the referral report keys of the Referrers whose credit it moves.
 */
export function makeInquiryMergeMover(deps: { reporting: Reporting; bus?: EventBus }): MergeMover {
  return (ctx, m) =>
    mergeInquiries(
      { ...(ctx as InquiryCtx), reporting: deps.reporting, ...(deps.bus ? { bus: deps.bus } : {}) },
      m,
    );
}

/**
 * The merge mover using whatever the context carries (tests and callers that build an InquiryCtx). When a credit has
 * to move and there is no reporting it fails loudly: the referral report would silently stay stale.
 */
export const inquiryMergeMover: MergeMover = (ctx, m) => mergeInquiries(ctx as InquiryCtx, m);

/**
 * The Inquiry module's part of an erasure (runs inside eraseContact, which holds the Contacts locked): the erased
 * Contacts' Inquiries lose their identifiers (click ids, lead ids, raw values, the result seed), their visit (touches and
 * URL values), the other platforms' click ids (M16-03a) and every custom value that is not "keep for counts". Source, campaign, ad, stage, outcome and dates stay
 * for the numbers.
 */
/**
 * M15-S7: the website visitor ids the leads of these Contacts came with (read before an erasure deletes the identifier rows, so
 * the unused website visits of those ids can go too). Empty on schema 107. Never logged.
 */
export async function siteVisitorIdsOfLeads(tx: TenantTx, contactIds: readonly string[]): Promise<string[]> {
  if (contactIds.length === 0 || !(await websiteWhatsappReady(tx))) return [];
  const rows = await tx.db
    .selectFrom('inquiry.first_touch_identifier as f')
    .innerJoin('inquiry.inquiry as q', 'q.id', 'f.inquiry_id')
    .select('f.site_visitor_id')
    .where('q.contact_id', 'in', [...contactIds])
    .where('f.site_visitor_id', 'is not', null)
    .execute();
  return rows.map((r) => r.site_visitor_id).filter((v): v is string => v !== null);
}

export const inquiryErasureHook: ErasureHook = async (ctx, e) => {
  const c = ctx as InquiryCtx;
  const none = {
    inquiries: 0,
    inquiry_identifiers: 0,
    inquiry_touches: 0,
    inquiry_touch_values: 0,
    inquiry_other_click_ids: 0,
    lead_log_links: 0,
  };
  if (e.erasedIds.length === 0) return { ...none, referrers_retired: 0 };
  // an erased person refers nobody any more: their Referrer row is retired (past credit stays as a count)
  const retired = await c.tx.db
    .updateTable('inquiry.referrer')
    .set((eb) => ({ status: 'retired', version: eb('version', '+', 1) }))
    .where('contact_id', 'in', e.erasedIds)
    .where('status', '=', 'active')
    .returning('id')
    .execute();
  const rows = await c.tx.db
    .selectFrom('inquiry.inquiry')
    .select(['id', 'custom_values', 'version'])
    .where('contact_id', 'in', e.erasedIds)
    .orderBy('id')
    .forUpdate()
    .execute();
  if (rows.length === 0) return { ...none, referrers_retired: retired.length };
  const ids = rows.map((r) => r.id);
  // M16-02: the visit first (a value names its touch), then the identifiers with the click ids and the result seed
  const values = await c.tx.db
    .deleteFrom('inquiry.touch_value')
    .where('inquiry_id', 'in', ids)
    .returning('inquiry_id')
    .execute();
  const touches = await c.tx.db
    .deleteFrom('inquiry.touch')
    .where('inquiry_id', 'in', ids)
    .returning('inquiry_id')
    .execute();
  const gone = await c.tx.db
    .deleteFrom('inquiry.first_touch_identifier')
    .where('inquiry_id', 'in', ids)
    .returning('inquiry_id')
    .execute();
  // M15-S7 (PADR-105): another lead's "same website visitor as lead ..." no longer names an erased lead (schema 108; the
  // label itself stays, it says nothing about the erased person)
  if (await whatsappTrackingReady(c.tx))
    await c.tx.db
      .updateTable('inquiry.first_touch_identifier')
      .set({ same_visitor_lead_id: null })
      .where('same_visitor_lead_id', 'in', ids)
      .execute();
  // M16-03a: after the identifier rows, in the order the 90-day deletion takes them (so neither waits for the other in a circle)
  const others = await c.tx.db
    .deleteFrom('inquiry.touch_click_id')
    .where('inquiry_id', 'in', ids)
    .returning('inquiry_id')
    .execute();
  // M15-L5a (PADR-106): the lead log no longer links these leads (same transaction; the log then shows no lead and nothing of
  // the person)
  const logLinks = await clearLeadLogLinks(c.tx, ids);
  const keep = new Set(
    (await listFieldDefinitions(c.tx, 'inquiry'))
      .filter((d) => d.erasureClass === 'keep_for_counts')
      .map((d) => d.id),
  );
  const now = c.clock.now();
  for (const r of rows) {
    const values = (r.custom_values ?? {}) as Record<string, unknown>;
    const kept = Object.fromEntries(Object.entries(values).filter(([k]) => keep.has(k)));
    await c.tx.db
      .updateTable('inquiry.inquiry')
      .set({ custom_values: JSON.stringify(kept) as never, version: r.version + 1, updated_at: now })
      .where('id', '=', r.id)
      .execute();
    await deleteFieldIndexRows(c.tx, 'inquiry', r.id);
    await exitRunsOfRecord(c.tx, c.clock, 'inquiry', r.id, 'record_erased'); // 05d 117
    // the search row held the erased person's name (M8-09): it goes in the erasure's transaction
    await deleteSearchRows(c.tx, INQUIRY_ENTITY, r.id);
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'inquiry',
      entityId: r.id,
      entityVersion: r.version + 1,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  }
  return {
    inquiries: rows.length,
    inquiry_identifiers: gone.length,
    inquiry_touches: touches.length,
    inquiry_touch_values: values.length,
    inquiry_other_click_ids: others.length,
    lead_log_links: logLinks,
    referrers_retired: retired.length,
  };
};

/**
 * Stored custom values for the field-index backfill (M7-12b): the Leads, except those of an erased Contact (erasure
 * removed their rows), holding a value for one custom field, ids after `after` ascending, locked FOR SHARE (a write in
 * flight is waited for and its new value read). The platform's backfill reads stored values only through this; it never
 * reads this module's table.
 */
export async function inquiryFieldValues(
  tx: TenantTx,
  q: { fieldId: string; after: string | null; limit: number },
): Promise<{ id: string; values: unknown }[]> {
  // the Contact is locked too: an erasure (which holds its Contacts FOR UPDATE) committing mid-batch is waited for, and
  // the row is then re-checked against the erased status, so a value the erasure removed is never written back
  let query = tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.tenant_id', '=', 'i.tenant_id').onRef('c.id', '=', 'i.contact_id'),
    )
    .select(['i.id', 'i.custom_values as values'])
    .where(sql<boolean>`i.custom_values ? ${q.fieldId}`)
    .where('c.status', '!=', 'erased');
  if (q.after !== null) query = query.where('i.id', '>', q.after);
  return query.orderBy('i.id').limit(q.limit).forShare(['i', 'c']).execute();
}
