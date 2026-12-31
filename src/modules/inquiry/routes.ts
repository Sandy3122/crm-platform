// Inquiry API (M1-11a; PADR-013, 018, 036, 040): Inquiries, their stage moves, Referrer credit and visit links, the
// Inquiries of a Contact, and the settings lists (stages, lost reasons, sources, Referrers). snake_case names,
// problem+json errors, Idempotency-Key on every create and action, If-Match on every PATCH, field visibility through
// the one field catalogue.
//
// Visibility: an Inquiry is seen with `inquiries.view` in its Location AND its Contact visible (a held Contact's
// Inquiry is unknown without `retention_hold.view`; a holder's read is audited `inquiry.held_read`). Another tenant's
// id, an unknown id, a malformed id and an Inquiry outside the caller's scope answer the same 404. Attribution and
// patient kind are never writable; click ids, lead ids and raw source values are never returned or filtered on.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import {
  assertIndexReady,
  breakdownFieldIndex,
  catalogueFor,
  catalogueId,
  type FieldDefinition,
  FieldRejected,
  getFieldDefinition,
  listFieldDefinitions,
  queryFieldIndex,
} from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { parseMonthRange } from '../../platform/http/routes/reports.ts';
import { isUuid } from '../../platform/ids.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import { drillDownFunnel, type Reporting, STEPS } from '../../platform/reporting/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import { assertFilterShape, assertListFilterable, parseFilterValue } from '../../platform/views/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactRecord,
  erasedProblem,
  getContact,
  heldVisibleTo,
  projectCustomValues,
} from '../contact/index.ts';
import { bothLocations, createdWindow } from './breakdown.ts';
import { getBulkJob, listBulkItems, parseBulkStage, previewBulkStage, startBulkStage } from './bulk.ts';
import { registerCampaignReportRoutes } from './campaign-routes.ts';
import { CLICK_IDS_KEPT_HEADER, clickIdsKept, clickIdsKeptHeader } from './click-kept.ts';
import {
  createInquiry,
  createReferrer,
  ensureInquirySetup,
  type InquiryCtx,
  type InquiryRecord,
  linkAttendee,
  listInquiries,
  listInquiriesByIds,
  moveStage,
  type Outcome,
  StaleInquiryVersion,
  setReferrer,
  updateInquiry,
  visibleInquiryIds,
} from './commands.ts';
import {
  applyInactivity,
  getInactivityChange,
  getInactivitySetting,
  type InactivityConfig,
  inactivityConfig,
  previewInactivity,
} from './inactivity.ts';
import { leadForViewer } from './lead-access.ts';
import { liveAnswer, liveReadTimeout, NOT_MODIFIED, startLiveRead, stoppedAs503 } from './live-read.ts';
import { leadMarksFor } from './returning.ts';
import {
  createLostReason,
  createSource,
  createStage,
  getReferrer,
  listLostReasons,
  listReferrers,
  listSources,
  listStageHistory,
  listStages,
  setReferrerStatus,
  updateLostReason,
  updateSource,
  updateStage,
} from './settings.ts';
import { readVisit, type VisitTouch, visitShownTo } from './visit-read.ts';

const DEFAULT_LIMIT = 50;
const SOURCE_ENUM = [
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
] as const;
const AD_CODE = { type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9_.:-]+$' } as const;
const KEY = { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' } as const;
const LABEL = { type: 'string', minLength: 1, maxLength: 100 } as const;
const ID = { type: 'string', maxLength: 200 } as const;
const NULL_ID = { type: ['string', 'null'], maxLength: 200 } as const;
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;

const inquirySchema = {
  type: 'object',
  required: [
    'id',
    'contact_id',
    'location_id',
    'stage_id',
    'outcome',
    'patient_kind',
    'version',
    'first_touch',
  ],
  properties: {
    id: { type: 'string' },
    contact_id: { type: 'string' },
    location_id: { type: 'string' },
    stage_id: { type: 'string' },
    outcome: { type: 'string' },
    closed_at: { type: ['string', 'null'] },
    outcome_reason: { type: ['string', 'null'] },
    lost_reason_id: { type: ['string', 'null'] },
    assignee_membership_id: { type: ['string', 'null'] },
    patient_kind: { type: 'string' },
    referrer_id: { type: ['string', 'null'] },
    last_activity_at: { type: 'string' },
    custom_fields: { type: 'object', additionalProperties: true },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    first_touch: {
      type: 'object',
      properties: {
        provenance: { type: 'string' },
        source_category: { type: 'string' },
        source_id: { type: ['string', 'null'] },
        campaign_id: { type: ['string', 'null'] },
        adset_id: { type: ['string', 'null'] },
        ad_id: { type: ['string', 'null'] },
        form_id: { type: ['string', 'null'] },
        organic: { type: 'boolean' },
        wa_source_type: { type: ['string', 'null'] },
        first_touch_at: { type: ['string', 'null'] },
      },
    },
    // M15-S7 (PADR-105): left out on schema 107
    website_match: {
      type: ['object', 'null'],
      properties: {
        site_visitor_id: { type: ['string', 'null'] },
        whatsapp_ref: { type: ['string', 'null'] },
      },
    },
    returning: {
      type: ['object', 'null'],
      properties: {
        kind: { type: 'string' },
        same_visitor_lead_id: { type: ['string', 'null'] },
      },
    },
  },
} as const;

const pageOf = (items: object) =>
  ({
    type: 'object',
    required: ['data', 'next_cursor'],
    properties: { data: { type: 'array', items }, next_cursor: { type: ['string', 'null'] } },
  }) as const;

const listOf = (items: object) =>
  ({ type: 'object', required: ['data'], properties: { data: { type: 'array', items } } }) as const;

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const stageSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    key: { type: 'string' },
    label: { type: 'string' },
    category: { type: 'string' },
    position: { type: 'integer' },
    is_initial: { type: 'boolean' },
    is_inactivity_target: { type: 'boolean' },
    retired_at: { type: ['string', 'null'] },
    version: { type: 'integer' },
  },
} as const;
const lostReasonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    key: { type: 'string' },
    label: { type: 'string' },
    retired_at: { type: ['string', 'null'] },
    version: { type: 'integer' },
  },
} as const;
const sourceSchema = {
  type: 'object',
  properties: { ...lostReasonSchema.properties, category: { type: 'string' } },
} as const;
const referrerSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    contact_id: { type: ['string', 'null'] },
    company_id: { type: ['string', 'null'] },
    status: { type: 'string' },
    version: { type: 'integer' },
  },
} as const;
const stageChangeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    from_stage_id: { type: ['string', 'null'] },
    to_stage_id: { type: ['string', 'null'] },
    // PADR-107: a deleted stage's or lost reason's name, only on a row whose reference is empty
    from_stage_label: { type: 'string' },
    to_stage_label: { type: 'string' },
    lost_reason_label: { type: 'string' },
    // M15-DEL3: true where the reference is empty because the item was deleted (show the label as "<label> (deleted)")
    from_stage_deleted: { type: 'boolean' },
    to_stage_deleted: { type: 'boolean' },
    lost_reason_deleted: { type: 'boolean' },
    outcome: { type: 'string' },
    outcome_reason: { type: ['string', 'null'] },
    lost_reason_id: { type: ['string', 'null'] },
    origin: { type: 'string' },
    changed_at: { type: 'string' },
  },
} as const;
/** a history reference emptied by a settings delete: no id, the name kept (undefined on an older database: not deleted) */
const deletedRef = (id: string | null, label: string | null | undefined) =>
  id === null && typeof label === 'string';
const linkSchema = {
  type: 'object',
  required: ['inquiry_id', 'booking_attendee_id', 'method', 'changed'],
  properties: {
    inquiry_id: { type: 'string' },
    booking_attendee_id: { type: 'string' },
    method: { type: 'string' },
    changed: { type: 'boolean' },
  },
} as const;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');

/** PADR-013: the version is a strong ETag and If-Match is required (428 when missing). Also the tracking routes'. */
export function ifMatch(req: FastifyRequest): number {
  if (!req.headers['if-match']) throw new ProblemError('precondition_required');
  const m = /^"(\d{1,9})"$/.exec(String(req.headers['if-match']));
  if (!m) return bad('if-match', 'invalid');
  return Number(m[1]);
}

/** A stale write: 412 with the current version as the ETag. */
async function staleAs412<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StaleInquiryVersion)
      return reply
        .code(412)
        .header('etag', `"${e.current}"`)
        .header('cache-control', 'no-store')
        .type(PROBLEM_CONTENT_TYPE)
        .send(problemBody('precondition_failed'));
    throw e;
  }
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

const touchSchema = {
  type: ['object', 'null'],
  required: ['at', 'page', 'referrer', 'values'],
  properties: {
    at: { type: 'string' },
    page: { type: ['string', 'null'] },
    referrer: { type: ['string', 'null'] },
    values: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'label', 'value'],
        properties: {
          name: { type: 'string' },
          label: { type: ['string', 'null'] },
          value: { type: 'string' },
        },
      },
    },
  },
} as const;
const visitSchema = {
  type: 'object',
  required: ['first', 'latest'],
  properties: { first: touchSchema, latest: touchSchema },
} as const;
const presentTouch = (t: VisitTouch | null) =>
  t && { at: t.at.toISOString(), page: t.page, referrer: t.referrer, values: t.values };

export interface InquiryRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
  /** business events for reporting and automations (the runtime's bus) */
  bus?: EventBus;
  /** marks the old rollup keys of a moved Inquiry (the runtime's reporting) */
  reporting?: Reporting;
  /** the inactivity parameter's catalogue and the vertical template (default: the dental template) */
  inactivity?: InactivityConfig;
  /** the custom-field breakdown's limit per statement, in ms (default 10 000, PADR-085); a test lowers it */
  breakdownTimeoutMs?: number;
}

export function registerInquiryRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: InquiryRouteDeps,
): void {
  const { clock, registry, permissions } = deps;
  // checked now: a template range outside the platform bounds stops the start
  const inactivity = deps.inactivity ?? inactivityConfig();
  // capped at 10 s: the option can only ever lower the limit, never raise or remove it
  const breakdownTimeout = liveReadTimeout(deps.breakdownTimeoutMs);

  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: req.id,
  });

  const ctxOf = (req: FastifyRequest, p: PipelineContext): InquiryCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: actorOf(req, p),
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
    ...(deps.bus ? { bus: deps.bus } : {}),
    ...(deps.reporting ? { reporting: deps.reporting } : {}),
    inactivity,
  });

  /** The tenant's lists exist before anyone reads or uses them (seeded once from the template). */
  async function ensureSetup(req: FastifyRequest, p: PipelineContext): Promise<void> {
    if ((await listStages(p.tx)).length === 0) await ensureInquirySetup(ctxOf(req, p), undefined, inactivity);
  }

  /**
   * `withMarks` (M15-S7, review M5): the website marks and the New / Returning label, only for the read of ONE Lead by a person
   * (never a list, a stored answer or an API client); a reader of the Lead sees its first-touch details, these with them.
   */
  async function present(
    p: PipelineContext,
    defs: FieldDefinition[],
    rows: InquiryRecord[],
    withMarks = false,
  ) {
    const grants = await p.access.grants();
    const catalogue = await catalogueFor(p.tx, permissions, 'inquiry');
    const byId = new Map(defs.map((d) => [d.id, d.key]));
    // M15-S7: the website marks and the New / Returning label (the earlier lead's id only when this reader may see it)
    const marks =
      withMarks && p.principal.kind === 'membership'
        ? await leadMarksFor(
            p.tx,
            grants,
            rows.map((r) => r.id),
          )
        : undefined;
    return rows.map((r) => ({
      id: r.id,
      contact_id: r.contactId,
      location_id: r.locationId,
      stage_id: r.stageId,
      outcome: r.outcome,
      closed_at: iso(r.closedAt),
      outcome_reason: r.outcomeReason,
      lost_reason_id: r.lostReasonId,
      assignee_membership_id: r.assigneeMembershipId,
      patient_kind: r.patientKind,
      referrer_id: r.referrerId,
      last_activity_at: iso(r.lastActivityAt),
      custom_fields: Object.fromEntries(
        Object.entries(projectCustomValues(defs, { grants, catalogue }, r.customValues)).map(([id, v]) => [
          byId.get(id) ?? id,
          v,
        ]),
      ),
      version: r.version,
      created_at: iso(r.createdAt),
      first_touch: {
        provenance: r.firstTouch.provenance,
        source_category: r.firstTouch.sourceCategory,
        source_id: r.firstTouch.sourceId,
        campaign_id: r.firstTouch.campaignId,
        adset_id: r.firstTouch.adsetId,
        ad_id: r.firstTouch.adId,
        form_id: r.firstTouch.formId,
        organic: r.firstTouch.organic,
        wa_source_type: r.firstTouch.waSourceType,
        first_touch_at: iso(r.firstTouch.firstTouchAt),
      },
      ...(marks
        ? {
            website_match: marks.get(r.id)?.website_match ?? null,
            returning: marks.get(r.id)?.returning ?? null,
          }
        : {}),
    }));
  }
  /** the read of one Lead (`GET /v1/inquiries/{id}`): the only answer with the website marks and the label */
  const presentOne = async (p: PipelineContext, rec: InquiryRecord) =>
    (await present(p, await listFieldDefinitions(p.tx, 'inquiry'), [rec], true))[0];

  /** The caller's custom values by field key -> by definition id; an unknown key is refused without echoing it. */
  function customByDefinition(defs: FieldDefinition[], given: Record<string, unknown> | undefined) {
    const byKey = new Map(defs.map((d) => [d.key, d.id]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given ?? {})) {
      const id = byKey.get(k);
      if (!id) return bad('custom_fields', 'unknown_key');
      out[id] = v;
    }
    return out;
  }
  async function customWrite(p: PipelineContext, given: Record<string, unknown> | undefined) {
    if (!given) return undefined;
    const defs = await listFieldDefinitions(p.tx, 'inquiry');
    return {
      changes: customByDefinition(defs, given),
      grants: await p.access.grants(),
      catalogue: await catalogueFor(p.tx, permissions, 'inquiry'),
    };
  }
  const mapField = (e: unknown): never => {
    if (e instanceof FieldRejected) return bad('custom_fields', e.code);
    throw e;
  };

  /** An Inquiry the caller may see; anything else answers like an unknown one. A holder's read is audited. */
  async function visible(p: PipelineContext, req: FastifyRequest, id: string): Promise<InquiryRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('inquiries.view')) throw new ProblemError('forbidden');
    // the one rule for who sees a Lead (lead-access.ts, shared with "try it")
    const seen = await leadForViewer(p.tx, grants, id);
    if (!seen) throw new ProblemError('not_found');
    const { rec } = seen;
    if (seen.held) {
      const contact = await getContact(p.tx, rec.contactId);
      if (!grants.has('retention_hold.view', contact?.locationId ?? undefined))
        throw new ProblemError('not_found');
      await audit(p.tx, {
        ...actorOf(req, p),
        action: 'inquiry.held_read',
        entityType: 'inquiry',
        entityId: rec.id,
      });
    }
    return rec;
  }

  /** For a list: the Inquiries whose Contact the caller may see (held ones are left out). */
  async function seeable(
    p: PipelineContext,
    req: FastifyRequest,
    rows: InquiryRecord[],
  ): Promise<InquiryRecord[]> {
    const grants = await p.access.grants();
    const out: InquiryRecord[] = [];
    const contacts = new Map<string, ContactRecord | undefined>();
    const held = new Map<string, number>();
    for (const r of rows) {
      if (!contacts.has(r.contactId)) contacts.set(r.contactId, await getContact(p.tx, r.contactId));
      const c = contacts.get(r.contactId);
      if (!c || !(await heldVisibleTo(p.tx, grants, c))) continue;
      if (await activeHold(p.tx, 'contact', c.id)) held.set(c.id, (held.get(c.id) ?? 0) + 1);
      out.push(r);
    }
    for (const [contactId, n] of held) await auditHeldList(p, req, n, contactId);
    return out;
  }

  /** A list that showed a held Contact's Inquiries to a holder: one audit row per held Contact, ids and count only. */
  async function auditHeldList(p: PipelineContext, req: FastifyRequest, held: number, contactId: string) {
    if (held === 0) return;
    await audit(p.tx, {
      ...actorOf(req, p),
      action: 'inquiry.held_read',
      entityType: 'contact',
      entityId: contactId,
      data: { count: held },
    });
  }

  /**
   * A Referrer the caller may see: a Company Referrer for any Inquiry reader; a Contact Referrer only when the
   * Contact is in the caller's Location scope and not held from them.
   */
  async function referrerVisible(p: PipelineContext, contactId: string | null): Promise<boolean> {
    if (contactId === null) return true;
    const grants = await p.access.grants();
    const c = await getContact(p.tx, contactId);
    // a merged or erased person's Referrer row is not shown (it was repointed, or retired)
    return (
      c !== undefined &&
      c.status === 'active' &&
      grants.has('contacts.view', c.locationId ?? undefined) &&
      (await heldVisibleTo(p.tx, grants, c))
    );
  }

  const locationsOf = async (p: PipelineContext): Promise<'all' | string[]> => {
    const f = (await p.access.grants()).locations('inquiries.view');
    return f === 'all' ? 'all' : f === 'none' ? [] : f.locationIds;
  };

  /**
   * A Contact the caller may see: outside their Location scope or held for them it is 404 like an unknown one (a
   * holder's read is audited); merged and erased are reported to the caller to decide.
   */
  async function contactSeen(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !grants.has('contacts.view', rec.locationId ?? undefined))
      throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, rec, actorOf(req, p));
    return rec;
  }
  /** For a write: an active Contact (merged 409, erased 410 during the lag, then 404). */
  async function activeContact(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const rec = await contactSeen(p, req, id);
    if (rec.status === 'merged') throw new ProblemError('record_merged');
    if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
    return rec;
  }

  const settingsReader = async (p: PipelineContext) => {
    const g = await p.access.grants();
    if (!g.hasAny('inquiries.view') && !g.hasAny('inquiry_settings.manage'))
      throw new ProblemError('forbidden');
  };

  // ---- Inquiries -------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      limit?: number;
      cursor?: string;
      contact_id?: string;
      stage_id?: string;
      outcome?: Outcome;
      source_category?: string;
      referrer_id?: string;
      field_id?: string;
      eq?: string;
      gte?: string;
      lte?: string;
    };
  }>(
    '/v1/inquiries',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...PAGING,
            contact_id: ID,
            stage_id: ID,
            outcome: { type: 'string', enum: ['open', 'won', 'lost'] },
            source_category: { type: 'string', enum: SOURCE_ENUM },
            referrer_id: ID,
            // one custom-field filter (M1-15): the field catalogue gates it, same as a write or a sort
            // (PADR-036). It replaces id-cursor paging for this call; see the note below.
            field_id: ID,
            eq: { type: 'string', maxLength: 200 },
            gte: { type: 'string', maxLength: 200 },
            lte: { type: 'string', maxLength: 200 },
          },
        },
        response: { 200: pageOf(inquirySchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        if (!(await p.access.grants()).hasAny('inquiries.view')) throw new ProblemError('forbidden');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const qy = req.query;
        const defs = await listFieldDefinitions(p.tx, 'inquiry');
        // eq/gte/lte mean nothing without field_id to apply them to
        if (
          qy.field_id === undefined &&
          (qy.eq !== undefined || qy.gte !== undefined || qy.lte !== undefined)
        )
          throw new ProblemError('bad_request');
        if (qy.field_id) {
          // a candidate set from the typed index, not id order: it does not combine with cursor paging or
          // with the filters below. The 200-row cap is spent inside this viewer's OWN scope (see
          // visibleInquiryIds below), never on the tenant's whole match count, so hitting it only ever means
          // THIS viewer's own matches may be more than 200 -- never a silently short or empty page while more
          // of what they themselves could see exists, and never a side channel onto what they can't see.
          if (
            qy.cursor !== undefined ||
            qy.contact_id !== undefined ||
            qy.stage_id !== undefined ||
            qy.outcome !== undefined ||
            qy.source_category !== undefined ||
            qy.referrer_id !== undefined
          )
            throw new ProblemError('bad_request');
          const ops = (['eq', 'gte', 'lte'] as const).filter((k) => qy[k] !== undefined);
          if (ops.length === 0) throw new ProblemError('bad_request');
          const grants = await p.access.grants();
          const catalogue = await catalogueFor(p.tx, permissions, 'inquiry');
          const def = await getFieldDefinition(p.tx, qy.field_id);
          if (def?.entityType !== 'inquiry') throw new ProblemError('not_found');
          catalogue.assertFilterable(grants, [catalogueId(def)]); // 403 filter_not_permitted first (PADR-036)
          assertListFilterable(def); // then: is this field's type even a list filter at all (PADR-053:297)
          assertIndexReady(def); // then: its index rows still being rebuilt is a refusal, never a short list (M7-12b)
          // boolean and choice have no ordering: gte/lte on either is a shape error, not a query the index can run
          if ((def.type === 'boolean' || def.type === 'choice') && ops.some((op) => op !== 'eq'))
            throw new ProblemError('bad_request');
          let eq: string | number | boolean | undefined;
          let gte: string | number | undefined;
          let lte: string | number | undefined;
          try {
            if (qy.eq !== undefined) {
              eq = parseFilterValue(def.type, qy.eq);
              assertFilterShape(def, eq);
            }
            if (qy.gte !== undefined) {
              const v = parseFilterValue(def.type, qy.gte);
              assertFilterShape(def, v);
              gte = v as string | number;
            }
            if (qy.lte !== undefined) {
              const v = parseFilterValue(def.type, qy.lte);
              assertFilterShape(def, v);
              lte = v as string | number;
            }
          } catch {
            throw new ProblemError('bad_request');
          }
          // the FIELD permission check has no Location context, so the typed index's own `limit` must never
          // apply to the whole tenant's matches: this viewer's OWN candidate id set is computed FIRST and
          // passed as `recordIds`, so the shared 200-row cap is spent only within this viewer's own scope.
          // Intersecting Location/holds AFTER a tenant-wide top-200 (the earlier, wrong shape of this fix)
          // would make which of the viewer's own, truly-visible records survive the cap depend on how many
          // records OUTSIDE their scope happen to sort ahead of them -- a cross-scope side channel, not just
          // an incomplete page.
          const locations = await locationsOf(p);
          const candidateIds = await visibleInquiryIds(p.tx, { locations }, grants);
          const matches =
            candidateIds.length === 0
              ? []
              : await queryFieldIndex(p.tx, {
                  entityType: 'inquiry',
                  fieldId: qy.field_id,
                  grants,
                  catalogue,
                  recordIds: candidateIds,
                  ...(eq !== undefined ? { eq } : {}),
                  ...(gte !== undefined ? { gte } : {}),
                  ...(lte !== undefined ? { lte } : {}),
                  limit: 201, // one past the cap: tells "more than 200" apart from "exactly 200"
                });
          // matches already contains only this viewer's own candidates (recordIds above), so its length is
          // the true answer about THEIR OWN completeness -- deciding on it here is no longer a cross-scope
          // side channel, and unlike deciding on seeable()'s count, it cannot go stale if a hold changes
          // between this query and that one, and it cannot false-positive a viewer whose own matches are
          // exactly 200.
          if (matches.length > 200) throw new ProblemError('bad_request');
          const rows = await listInquiriesByIds(p.tx, { ids: matches.map((m) => m.recordId), locations });
          // seeable() is still the exact, authoritative held-Contact check per row (visibleInquiryIds above
          // narrows by the same per-Location retention_hold.view rule, but as a candidate-set approximation,
          // not the final word) -- it can only ever further narrow `rows`, never add to it.
          return { data: await present(p, defs, await seeable(p, req, rows)), next_cursor: null };
        }
        const after = qy.cursor === undefined ? undefined : decodeCursor(qy.cursor);
        const rows = await listInquiries(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          ...(after ? { after } : {}),
          ...(qy.contact_id ? { contactId: qy.contact_id } : {}),
          ...(qy.stage_id ? { stageId: qy.stage_id } : {}),
          ...(qy.outcome ? { outcome: qy.outcome } : {}),
          ...(qy.source_category ? { sourceCategory: qy.source_category } : {}),
          ...(qy.referrer_id ? { referrerId: qy.referrer_id } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: await present(p, defs, await seeable(p, req, page)),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  // The records behind one cell of the funnel report (M7-03; PADR-052, 036; A6 gap a). The candidate ids come from the
  // published funnel view for the cell; what the viewer is shown goes through the same record-level steps as the plain
  // list: the Inquiry's Location scope (`inquiries.view`), the held-Contact check (`seeable`) and the field projection
  // (`present`). A viewer with `reports.view` but no `inquiries.view` gets an empty page, never the ids. Revenue is
  // not part of this answer.
  app.get<{
    Querystring: { location_id: string; period: string; step: string; limit?: number; cursor?: string };
  }>(
    '/v1/reports/funnel/cells',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['location_id', 'period', 'step'],
          additionalProperties: false,
          properties: {
            ...PAGING,
            location_id: ID,
            period: { type: 'string', minLength: 10, maxLength: 10 },
            step: { type: 'string', enum: [...STEPS] },
          },
        },
        response: { 200: pageOf(inquirySchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const qy = req.query;
        if (!(await p.access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(qy.period) || Number.isNaN(Date.parse(qy.period)))
          return bad('period', 'invalid');
        if (!isUuid(qy.location_id)) return bad('location_id', 'invalid');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        // this route never carries invoices: the revenue switch is false here whatever the platform switch says
        const cell = await drillDownFunnel(
          p.tx,
          p.access,
          { locationId: qy.location_id, period: qy.period, step: qy.step as (typeof STEPS)[number] },
          { revenueVisible: false },
        );
        const locations = await locationsOf(p);
        if (locations !== 'all' && locations.length === 0) return { data: [], next_cursor: null };
        const after = qy.cursor === undefined ? undefined : decodeCursor(qy.cursor);
        // Only candidates the viewer may see are ever paged: the cell's Location is the first booking's Location, which
        // can differ from the Inquiry's own, and a held Contact's Inquiry is a candidate too. Paging the raw list would
        // put a hidden record's id in the cursor and let a short page show that it exists.
        const grants = await p.access.grants();
        const mayList = new Set(await visibleInquiryIds(p.tx, { locations }, grants));
        const candidates = cell.inquiries
          .map((i) => i.id)
          .filter((id) => mayList.has(id) && (after === undefined || id > after));
        // fill the page from the candidates in id order; seeable() stays the exact, final check on every record
        const out: InquiryRecord[] = [];
        let used = 0;
        while (out.length < limit && used < candidates.length) {
          const chunk = candidates.slice(used, used + (limit - out.length));
          used += chunk.length;
          out.push(...(await seeable(p, req, await listInquiriesByIds(p.tx, { ids: chunk, locations }))));
        }
        const defs = await listFieldDefinitions(p.tx, 'inquiry');
        const last = out.at(-1);
        return {
          data: await present(p, defs, out),
          // the cursor is the last record SHOWN, never a candidate that was left out
          next_cursor: used < candidates.length && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  // A custom field's values, counted over the leads created in the months asked for (M7-12; PADR-052 05d 211-216): one choice
  // or yes/no field at a time, only a field marked filterable. Counted over the leads the viewer may open (Location scope of
  // `reports.view` AND `inquiries.view`, a held Contact's leads left out without `retention_hold.view`). A field the viewer
  // cannot read is `omitted`, the same answer as a field that does not exist. Read live under a 10 s limit. A count that took
  // in held leads writes one `inquiry.held_breakdown_read` audit row (field and count only).
  app.get<{ Querystring: { field_id: string; from: string; to: string } }>(
    '/v1/reports/breakdown/inquiries',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['field_id', 'from', 'to'],
          additionalProperties: false,
          properties: {
            field_id: ID,
            from: { type: 'string', minLength: 10, maxLength: 10 },
            to: { type: 'string', minLength: 10, maxLength: 10 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'omitted', 'field', 'total', 'with_value', 'not_set', 'data'],
            properties: {
              data_as_of: { type: 'string' },
              omitted: { type: 'boolean' },
              field: {
                type: ['object', 'null'],
                properties: { id: { type: 'string' }, label: { type: 'string' }, type: { type: 'string' } },
              },
              total: { type: 'integer' },
              with_value: { type: 'integer' },
              not_set: { type: 'integer' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['value', 'label', 'retired', 'count'],
                  properties: {
                    value: { type: ['string', 'boolean'] },
                    label: { type: ['string', 'null'] },
                    retired: { type: 'boolean' },
                    count: { type: 'integer' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      const out = await stoppedAs503(() =>
        pipeline.run(req, async (p) => {
          const grants = await p.access.grants();
          if (!grants.hasAny('reports.view')) throw new ProblemError('forbidden');
          const range = parseMonthRange(req.query);
          const asOf = clock.now().toISOString();
          // the validator: the field and the months, with the shared live-read watermark (live-read.ts)
          const answer = <B extends { data_as_of: string }>(body: B) =>
            liveAnswer(
              req,
              reply,
              p,
              grants,
              'reporting.breakdown',
              {
                field: req.query.field_id,
                from: range.from,
                to: range.to,
              },
              body,
            );
          const none = {
            data_as_of: asOf,
            omitted: true,
            field: null,
            total: 0,
            with_value: 0,
            not_set: 0,
            data: [],
          };
          // one live report per user at a time (05e 277), 10 s per statement, the candidate query included (live-read.ts)
          await startLiveRead(p, breakdownTimeout);
          // the leads the viewer may open, created in the months asked for
          const reportScope = grants.locations('reports.view');
          const scope = bothLocations(
            reportScope === 'all' ? 'all' : reportScope === 'none' ? [] : reportScope.locationIds,
            await locationsOf(p),
          );
          const seen = { held: 0 };
          const ids =
            scope !== 'all' && scope.length === 0
              ? []
              : await visibleInquiryIds(
                  p.tx,
                  { locations: scope, created: createdWindow(range) },
                  grants,
                  seen,
                );
          const b = await breakdownFieldIndex(p.tx, {
            entityType: 'inquiry',
            fieldId: req.query.field_id,
            grants,
            recordIds: ids,
          });
          if (b.kind === 'omitted') return answer(none);
          if (b.kind === 'not_filterable' || b.kind === 'unsupported_type' || b.kind === 'index_building')
            return bad('field_id', b.kind === 'unsupported_type' ? 'unsupported_type' : b.kind);
          // a holder's count took in held Contacts' leads: one audit row, the field and the count only (no lead or Contact id,
          // so not the per-record `inquiry.held_read` shape). Same transaction as the read. A viewer without
          // `retention_hold.view` never counts a held lead, so writes nothing.
          if (seen.held > 0)
            await audit(p.tx, {
              ...actorOf(req, p),
              action: 'inquiry.held_breakdown_read',
              entityType: 'inquiry',
              data: { field_id: b.def.id, held_count: seen.held },
            });
          const labels = new Map(b.def.options.map((o) => [o.id, o]));
          return answer({
            data_as_of: asOf,
            omitted: false,
            field: { id: b.def.id, label: b.def.label, type: b.def.type },
            total: ids.length,
            with_value: b.withValue,
            not_set: ids.length - b.withValue,
            data: b.counts.map((c) => {
              const o = typeof c.value === 'string' ? labels.get(c.value) : undefined;
              return {
                value: c.value,
                label: o?.label ?? null,
                retired: o?.retired ?? false,
                count: c.count,
              };
            }),
          });
        }),
      );
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );

  // M16-09: the campaign report and the fields it can group by (campaign-routes.ts), under the same live-read guards
  registerCampaignReportRoutes(app, pipeline, { clock, timeout: breakdownTimeout, settingsReader });

  interface CreateBody {
    contact_id: string;
    location_id: string;
    source_category?: string;
    source_id?: string;
    campaign_id?: string;
    adset_id?: string;
    ad_id?: string;
    form_id?: string;
    organic?: boolean;
    wa_source_type?: string;
    provenance?: string;
    first_touch_at?: string;
    patient_kind?: 'new' | 'existing';
    assignee_membership_id?: string;
    custom_fields?: Record<string, unknown>;
  }
  app.post<{ Body: CreateBody }>(
    '/v1/inquiries',
    {
      schema: {
        body: {
          type: 'object',
          required: ['contact_id', 'location_id'],
          additionalProperties: false,
          properties: {
            contact_id: ID,
            location_id: ID,
            source_category: { type: 'string', enum: SOURCE_ENUM },
            source_id: ID,
            campaign_id: AD_CODE,
            adset_id: AD_CODE,
            ad_id: AD_CODE,
            form_id: AD_CODE,
            organic: { type: 'boolean' },
            wa_source_type: AD_CODE,
            provenance: { type: 'string', pattern: '^(captured|imported:[a-z][a-z0-9_]{0,31})$' },
            first_touch_at: { type: 'string', format: 'date-time' },
            patient_kind: { type: 'string', enum: ['new', 'existing'] },
            assignee_membership_id: ID,
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const b = req.body;
        await p.access.require('inquiries.manage', b.location_id);
        const contact = await activeContact(p, req, b.contact_id);
        try {
          const custom = await customWrite(p, b.custom_fields);
          const rec = await createInquiry(ctxOf(req, p), {
            contactId: contact.id,
            locationId: b.location_id,
            ...(b.source_category !== undefined ? { sourceCategory: b.source_category } : {}),
            ...(b.source_id !== undefined ? { sourceId: b.source_id } : {}),
            ...(b.campaign_id !== undefined ? { campaignId: b.campaign_id } : {}),
            ...(b.adset_id !== undefined ? { adsetId: b.adset_id } : {}),
            ...(b.ad_id !== undefined ? { adId: b.ad_id } : {}),
            ...(b.form_id !== undefined ? { formId: b.form_id } : {}),
            ...(b.organic !== undefined ? { organic: b.organic } : {}),
            ...(b.wa_source_type !== undefined ? { waSourceType: b.wa_source_type } : {}),
            ...(b.provenance !== undefined ? { provenance: b.provenance } : {}),
            ...(b.first_touch_at !== undefined ? { firstTouchAt: new Date(b.first_touch_at) } : {}),
            ...(b.patient_kind !== undefined ? { patientKind: b.patient_kind } : {}),
            ...(b.assignee_membership_id !== undefined
              ? { assigneeMembershipId: b.assignee_membership_id }
              : {}),
            ...(custom ? { custom } : {}),
          });
          return { status: 201, body: { id: rec.id, version: rec.version } };
        } catch (e) {
          return mapField(e);
        }
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/inquiries/${r.body.id}`).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/inquiries/:id',
    { schema: { response: { 200: inquirySchema } } },
    async (req, reply) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        reply.header('etag', `"${rec.version}"`);
        return presentOne(p, rec);
      }),
  );

  // M16-03b: the website visit of one Inquiry, a route of its own so lists and stored answers never carry it
  app.get<{ Params: { id: string } }>(
    '/v1/inquiries/:id/visit',
    { schema: { response: { 200: visitSchema } } },
    async (req, reply) => {
      const { body, kept } = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        // the values behind a field the reader may not read are left out (visitShownTo, the one rule)
        const v = await visitShownTo(p.tx, await readVisit(p.tx, rec.id), {
          grants: await p.access.grants(),
          permissions,
          locationId: rec.locationId,
        });
        return {
          body: { first: presentTouch(v.first), latest: presentTouch(v.latest) },
          kept: await clickIdsKept(p.tx, rec.id),
        };
      });
      // M16-08b part 2: which click ids are kept and until which day, never an id (a header: the answer's schema is closed)
      if (kept.length > 0) reply.header(CLICK_IDS_KEPT_HEADER, clickIdsKeptHeader(kept));
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      location_id?: string;
      assignee_membership_id?: string | null;
      custom_fields?: Record<string, unknown>;
    };
  }>(
    '/v1/inquiries/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            location_id: ID,
            assignee_membership_id: NULL_ID,
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('inquiries.manage', cur.locationId);
          const expectedVersion = ifMatch(req);
          const b = req.body;
          // the validator strips fields this route does not know (attribution, patient kind, stage, Referrer):
          // a body left with nothing writable is refused, so such a field is never silently "accepted"
          if (Object.keys(b).length === 0) bad('body', 'no_writable_field');
          // moving it to another Location needs the right there too
          if (b.location_id !== undefined && b.location_id !== cur.locationId)
            await p.access.require('inquiries.manage', b.location_id);
          try {
            const custom = await customWrite(p, b.custom_fields);
            const rec = await updateInquiry(ctxOf(req, p), cur.id, {
              ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
              ...(b.assignee_membership_id !== undefined
                ? { assigneeMembershipId: b.assignee_membership_id }
                : {}),
              ...(custom ? { custom } : {}),
              expectedVersion,
            });
            return { status: 200, body: { id: rec.id, version: rec.version } };
          } catch (e) {
            return mapField(e);
          }
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  app.post<{
    Params: { id: string };
    Body: { stage_id: string; lost_reason_id?: string | null; expected_version?: number };
  }>(
    '/v1/inquiries/:id/stage',
    {
      schema: {
        body: {
          type: 'object',
          required: ['stage_id'],
          additionalProperties: false,
          properties: {
            stage_id: ID,
            lost_reason_id: NULL_ID,
            expected_version: { type: 'integer', minimum: 1 },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('inquiries.manage', cur.locationId);
          const rec = await moveStage(ctxOf(req, p), cur.id, {
            stageId: req.body.stage_id,
            ...(req.body.lost_reason_id !== undefined ? { lostReasonId: req.body.lost_reason_id } : {}),
            ...(req.body.expected_version !== undefined
              ? { expectedVersion: req.body.expected_version }
              : {}),
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  app.post<{ Params: { id: string }; Body: { referrer_id: string | null; expected_version?: number } }>(
    '/v1/inquiries/:id/referrer',
    {
      schema: {
        body: {
          type: 'object',
          required: ['referrer_id'],
          additionalProperties: false,
          properties: { referrer_id: NULL_ID, expected_version: { type: 'integer', minimum: 1 } },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('inquiries.manage', cur.locationId);
          if (req.body.referrer_id !== null) {
            const ref = await getReferrer(p.tx, req.body.referrer_id);
            if (!ref || !(await referrerVisible(p, ref.contactId))) throw new ProblemError('not_found');
          }
          const rec = await setReferrer(ctxOf(req, p), cur.id, {
            referrerId: req.body.referrer_id,
            ...(req.body.expected_version !== undefined
              ? { expectedVersion: req.body.expected_version }
              : {}),
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  app.post<{
    Params: { id: string };
    Body: { booking_attendee_id: string; method: 'exact' | 'auto_matched' | 'staff_confirmed' };
  }>(
    '/v1/inquiries/:id/attendee-links',
    {
      schema: {
        body: {
          type: 'object',
          required: ['booking_attendee_id', 'method'],
          additionalProperties: false,
          properties: {
            booking_attendee_id: ID,
            method: { type: 'string', enum: ['exact', 'auto_matched', 'staff_confirmed'] },
          },
        },
        response: { 200: linkSchema, 201: linkSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await visible(p, req, req.params.id);
        await p.access.require('inquiries.manage', cur.locationId);
        const done = await linkAttendee(ctxOf(req, p), cur.id, {
          bookingAttendeeId: req.body.booking_attendee_id,
          method: req.body.method,
        });
        return {
          status: done.changed ? 201 : 200,
          body: {
            inquiry_id: cur.id,
            booking_attendee_id: req.body.booking_attendee_id,
            method: req.body.method,
            changed: done.changed,
          },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/inquiries/:id/stage-history',
    { schema: { response: { 200: listOf(stageChangeSchema) } } },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        const rows = await listStageHistory(p.tx, rec.id);
        return {
          data: rows.map((h) => ({
            id: h.id,
            from_stage_id: h.fromStageId,
            to_stage_id: h.toStageId,
            ...(h.fromStageLabel !== null ? { from_stage_label: h.fromStageLabel } : {}),
            ...(h.toStageLabel !== null ? { to_stage_label: h.toStageLabel } : {}),
            ...(h.lostReasonLabel !== null ? { lost_reason_label: h.lostReasonLabel } : {}),
            ...(deletedRef(h.fromStageId, h.fromStageLabel) ? { from_stage_deleted: true } : {}),
            ...(deletedRef(h.toStageId, h.toStageLabel) ? { to_stage_deleted: true } : {}),
            ...(deletedRef(h.lostReasonId, h.lostReasonLabel) ? { lost_reason_deleted: true } : {}),
            outcome: h.outcome,
            outcome_reason: h.outcomeReason,
            lost_reason_id: h.lostReasonId,
            origin: h.origin,
            changed_at: iso(h.changedAt),
          })),
        };
      }),
  );

  // The Inquiries of a Contact: merged answers 301 to the survivor's list, erased 410 during the lag, then 404.
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    '/v1/contacts/:id/inquiries',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: pageOf(inquirySchema) },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('inquiries.view')) throw new ProblemError('forbidden');
        const rec = await contactSeen(p, req, req.params.id);
        if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        if (rec.status === 'merged') {
          const survivor = rec.mergedInto ? await getContact(p.tx, rec.mergedInto) : undefined;
          // a survivor the caller cannot see is not shown: the record answers like one outside their scope
          if (
            !survivor ||
            !grants.has('contacts.view', survivor.locationId ?? undefined) ||
            !(await heldVisibleTo(p.tx, grants, survivor))
          )
            throw new ProblemError('not_found');
          return { mergedInto: survivor.id };
        }
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listInquiries(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          contactId: rec.id,
          ...(after ? { after } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const defs = await listFieldDefinitions(p.tx, 'inquiry');
        // contactSeen already refused a held Contact to anyone without retention_hold.view
        if (await activeHold(p.tx, 'contact', rec.id)) await auditHeldList(p, req, page.length, rec.id);
        return {
          body: {
            data: await present(p, defs, page),
            next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
          },
        };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/inquiries`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );

  // ---- settings: stages, lost reasons, sources -------------------------------------------------------------------

  app.get('/v1/inquiry-stages', { schema: { response: { 200: listOf(stageSchema) } } }, async (req) =>
    pipeline.run(req, async (p) => {
      await settingsReader(p);
      await ensureSetup(req, p);
      return {
        data: (await listStages(p.tx)).map((s) => ({
          id: s.id,
          key: s.key,
          label: s.label,
          category: s.category,
          position: s.position,
          is_initial: s.isInitial,
          is_inactivity_target: s.isInactivityTarget,
          retired_at: iso(s.retiredAt),
          version: s.version,
        })),
      };
    }),
  );

  app.post<{
    Body: {
      key: string;
      label: string;
      category: Outcome;
      position?: number;
      is_initial?: boolean;
      is_inactivity_target?: boolean;
      counts_as_qualified?: boolean;
    };
  }>(
    '/v1/inquiry-stages',
    {
      schema: {
        body: {
          type: 'object',
          required: ['key', 'label', 'category'],
          additionalProperties: false,
          properties: {
            key: KEY,
            label: LABEL,
            category: { type: 'string', enum: ['open', 'won', 'lost'] },
            position: { type: 'integer', minimum: 0, maximum: 10000 },
            is_initial: { type: 'boolean' },
            is_inactivity_target: { type: 'boolean' },
            counts_as_qualified: { type: 'boolean' },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        await ensureSetup(req, p);
        const b = req.body;
        const made = await createStage(ctxOf(req, p), {
          key: b.key,
          label: b.label,
          category: b.category,
          ...(b.position !== undefined ? { position: b.position } : {}),
          ...(b.is_initial !== undefined ? { isInitial: b.is_initial } : {}),
          ...(b.is_inactivity_target !== undefined ? { isInactivityTarget: b.is_inactivity_target } : {}),
          ...(b.counts_as_qualified !== undefined ? { countsAsQualified: b.counts_as_qualified } : {}),
        });
        return { status: 201, body: made };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      label?: string;
      position?: number;
      is_initial?: boolean;
      is_inactivity_target?: boolean;
      counts_as_qualified?: boolean;
      retired?: boolean;
      category?: string;
    };
  }>(
    '/v1/inquiry-stages/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            label: LABEL,
            position: { type: 'integer', minimum: 0, maximum: 10000 },
            is_initial: { type: 'boolean' },
            is_inactivity_target: { type: 'boolean' },
            counts_as_qualified: { type: 'boolean' },
            retired: { type: 'boolean' },
            // accepted only to answer 422 stage_category_immutable (never changed)
            category: { type: 'string', maxLength: 20 },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          await settingsReader(p);
          const stage = (await listStages(p.tx)).find((s) => isUuid(req.params.id) && s.id === req.params.id);
          if (!stage) throw new ProblemError('not_found');
          await p.access.require('inquiry_settings.manage');
          const expectedVersion = ifMatch(req);
          const b = req.body;
          const done = await updateStage(ctxOf(req, p), stage.id, {
            ...(b.label !== undefined ? { label: b.label } : {}),
            ...(b.position !== undefined ? { position: b.position } : {}),
            ...(b.is_initial !== undefined ? { isInitial: b.is_initial } : {}),
            ...(b.is_inactivity_target !== undefined ? { isInactivityTarget: b.is_inactivity_target } : {}),
            ...(b.counts_as_qualified !== undefined ? { countsAsQualified: b.counts_as_qualified } : {}),
            ...(b.retired !== undefined ? { retired: b.retired } : {}),
            ...(b.category !== undefined ? { category: b.category } : {}),
            expectedVersion,
          });
          return { status: 200, body: done };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  app.get(
    '/v1/inquiry-lost-reasons',
    { schema: { response: { 200: listOf(lostReasonSchema) } } },
    async (req) =>
      pipeline.run(req, async (p) => {
        await settingsReader(p);
        await ensureSetup(req, p);
        return {
          data: (await listLostReasons(p.tx)).map((x) => ({
            id: x.id,
            key: x.key,
            label: x.label,
            retired_at: iso(x.retiredAt),
            version: x.version,
          })),
        };
      }),
  );

  app.post<{ Body: { key: string; label: string } }>(
    '/v1/inquiry-lost-reasons',
    {
      schema: {
        body: {
          type: 'object',
          required: ['key', 'label'],
          additionalProperties: false,
          properties: { key: KEY, label: LABEL },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        return { status: 201, body: await createLostReason(ctxOf(req, p), req.body) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  const labelRetirePatch = {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: { label: LABEL, retired: { type: 'boolean' } },
  } as const;

  app.patch<{ Params: { id: string }; Body: { label?: string; retired?: boolean } }>(
    '/v1/inquiry-lost-reasons/:id',
    { schema: { body: labelRetirePatch, response: { 200: writtenSchema } } },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          await settingsReader(p);
          const found = (await listLostReasons(p.tx)).find(
            (x) => isUuid(req.params.id) && x.id === req.params.id,
          );
          if (!found) throw new ProblemError('not_found');
          await p.access.require('inquiry_settings.manage');
          const expectedVersion = ifMatch(req);
          const done = await updateLostReason(ctxOf(req, p), found.id, {
            ...(req.body.label !== undefined ? { label: req.body.label } : {}),
            ...(req.body.retired !== undefined ? { retired: req.body.retired } : {}),
            expectedVersion,
          });
          return { status: 200, body: done };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  app.get('/v1/inquiry-sources', { schema: { response: { 200: listOf(sourceSchema) } } }, async (req) =>
    pipeline.run(req, async (p) => {
      await settingsReader(p);
      await ensureSetup(req, p);
      return {
        data: (await listSources(p.tx)).map((x) => ({
          id: x.id,
          key: x.key,
          label: x.label,
          category: x.category,
          retired_at: iso(x.retiredAt),
          version: x.version,
        })),
      };
    }),
  );

  app.post<{ Body: { key: string; label: string; category: string } }>(
    '/v1/inquiry-sources',
    {
      schema: {
        body: {
          type: 'object',
          required: ['key', 'label', 'category'],
          additionalProperties: false,
          properties: { key: KEY, label: LABEL, category: { type: 'string', enum: SOURCE_ENUM } },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        return { status: 201, body: await createSource(ctxOf(req, p), req.body) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.patch<{ Params: { id: string }; Body: { label?: string; retired?: boolean } }>(
    '/v1/inquiry-sources/:id',
    { schema: { body: labelRetirePatch, response: { 200: writtenSchema } } },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          await settingsReader(p);
          const found = (await listSources(p.tx)).find(
            (x) => isUuid(req.params.id) && x.id === req.params.id,
          );
          if (!found) throw new ProblemError('not_found');
          await p.access.require('inquiry_settings.manage');
          const expectedVersion = ifMatch(req);
          const done = await updateSource(ctxOf(req, p), found.id, {
            ...(req.body.label !== undefined ? { label: req.body.label } : {}),
            ...(req.body.retired !== undefined ? { retired: req.body.retired } : {}),
            expectedVersion,
          });
          return { status: 200, body: done };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  // ---- Referrers -------------------------------------------------------------------------------------------------

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    '/v1/referrers',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: pageOf(referrerSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        await settingsReader(p);
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listReferrers(p.tx, { limit: limit + 1, ...(after ? { after } : {}) });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const shown = [];
        for (const x of page) if (await referrerVisible(p, x.contactId)) shown.push(x);
        return {
          data: shown.map((x) => ({
            id: x.id,
            contact_id: x.contactId,
            company_id: x.companyId,
            status: x.status,
            version: x.version,
          })),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  app.post<{ Body: { contact_id?: string; company_id?: string } }>(
    '/v1/referrers',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { contact_id: ID, company_id: ID },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        const b = req.body;
        if ((b.contact_id === undefined) === (b.company_id === undefined))
          bad('referrer', 'exactly_one_of_contact_or_company');
        // a Contact must be visible to the caller (merged 409, erased 410); a Company is tenant-wide
        const contact = b.contact_id !== undefined ? await activeContact(p, req, b.contact_id) : undefined;
        const made = await createReferrer(
          ctxOf(req, p),
          contact ? { contactId: contact.id } : { companyId: b.company_id as string },
        );
        const rec = await getReferrer(p.tx, made.id);
        return { status: 201, body: { id: made.id, version: rec?.version ?? 1 } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.patch<{ Params: { id: string }; Body: { status: 'active' | 'retired' } }>(
    '/v1/referrers/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['status'],
          additionalProperties: false,
          properties: { status: { type: 'string', enum: ['active', 'retired'] } },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          await settingsReader(p);
          const found = await getReferrer(p.tx, req.params.id);
          if (!found || !(await referrerVisible(p, found.contactId))) throw new ProblemError('not_found');
          await p.access.require('inquiry_settings.manage');
          const expectedVersion = ifMatch(req);
          const done = await setReferrerStatus(ctxOf(req, p), found.id, {
            status: req.body.status,
            expectedVersion,
          });
          return { status: 200, body: done };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      }),
  );

  // ---- settings: the inactivity rule (tenant-wide, inquiry_settings.manage) ---------------------------------------

  const settingSchema = {
    type: 'object',
    required: ['days', 'min', 'max', 'platform_min', 'platform_max', 'version', 'mode', 'effective_from'],
    properties: {
      days: { type: 'integer' },
      min: { type: 'integer' },
      max: { type: 'integer' },
      platform_min: { type: 'integer' },
      platform_max: { type: 'integer' },
      version: { type: 'integer' },
      mode: { type: 'string' },
      effective_from: { type: 'string' },
    },
  } as const;

  app.get('/v1/inquiry-settings/inactivity', { schema: { response: { 200: settingSchema } } }, async (req) =>
    pipeline.run(req, async (p) => {
      await p.access.require('inquiry_settings.manage');
      const s = await getInactivitySetting(p.tx, clock, inactivity);
      return {
        days: s.value,
        min: s.min,
        max: s.max,
        platform_min: s.platformMin,
        platform_max: s.platformMax,
        version: s.version,
        mode: s.mode,
        effective_from: iso(s.effectiveFrom),
      };
    }),
  );

  app.post<{ Body: { days: number } }>(
    '/v1/inquiry-settings/inactivity/preview',
    {
      schema: {
        body: {
          type: 'object',
          required: ['days'],
          additionalProperties: false,
          // the bounds are checked by the command (422 parameter_out_of_bounds), not here
          properties: { days: { type: 'integer', minimum: -100000, maximum: 100000 } },
        },
        response: {
          201: {
            type: 'object',
            required: ['preview_id', 'would_close', 'as_of'],
            properties: {
              preview_id: { type: 'string' },
              would_close: { type: 'integer' },
              as_of: { type: 'string' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        await ensureSetup(req, p);
        const v = await previewInactivity(ctxOf(req, p), inactivity, req.body.days);
        return {
          status: 201,
          body: { preview_id: v.previewId, would_close: v.wouldClose, as_of: iso(v.asOf) },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.post<{ Body: { preview_id: string; mode: 'forward' | 'backlog' } }>(
    '/v1/inquiry-settings/inactivity',
    {
      schema: {
        body: {
          type: 'object',
          required: ['preview_id', 'mode'],
          additionalProperties: false,
          properties: { preview_id: ID, mode: { type: 'string', enum: ['forward', 'backlog'] } },
        },
        response: { 202: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        await ensureSetup(req, p);
        const done = await applyInactivity(ctxOf(req, p), inactivity, {
          previewId: req.body.preview_id,
          mode: req.body.mode,
        });
        return { status: 202, body: { id: done.id, version: done.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/inquiry-settings/inactivity/changes/:id',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['id', 'state', 'mode', 'version', 'planned', 'closed', 'skipped'],
            properties: {
              id: { type: 'string' },
              state: { type: 'string' },
              mode: { type: 'string' },
              version: { type: 'integer' },
              planned: { type: 'integer' },
              closed: { type: 'integer' },
              skipped: { type: 'integer' },
              started_at: { type: 'string' },
              finished_at: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        await p.access.require('inquiry_settings.manage');
        const c = await getInactivityChange(p.tx, req.params.id);
        if (!c) throw new ProblemError('not_found');
        return {
          id: c.id,
          state: c.state,
          mode: c.mode,
          version: c.version,
          planned: c.planned,
          closed: c.closed,
          skipped: c.skipped,
          started_at: iso(c.startedAt),
          finished_at: iso(c.finishedAt),
        };
      }),
  );

  // ---- bulk change-stage (UI1-10): inquiries.bulk to start, preview or read; per record see bulk.ts ------------------

  /** inquiries.bulk in any scope, checked before the body is read or any record is looked up (403, same for all) */
  async function requireBulk(p: PipelineContext): Promise<void> {
    if (!(await p.access.grants()).hasAny('inquiries.bulk')) throw new ProblemError('forbidden');
  }

  /** a job is read only by the Membership that started it; any other principal (a service client) reads none */
  const starterOf = (p: PipelineContext): string | null =>
    p.principal.kind === 'membership' ? p.principal.id : null;

  // the body is checked by hand (parseBulkStage): the validator would strip unknown fields and coerce types
  app.post(
    '/v1/inquiries/bulk/preview',
    {
      schema: {
        response: {
          201: {
            type: 'object',
            required: ['would_change', 'would_skip', 'reasons'],
            properties: {
              would_change: { type: 'integer' },
              would_skip: { type: 'integer' },
              reasons: {
                type: 'object',
                required: ['skipped_already', 'not_found', 'not_permitted', 'invalid'],
                properties: {
                  skipped_already: { type: 'integer' },
                  not_found: { type: 'integer' },
                  not_permitted: { type: 'integer' },
                  invalid: { type: 'integer' },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await requireBulk(p);
        const input = parseBulkStage(req.body);
        await ensureSetup(req, p);
        const v = await previewBulkStage(p.tx, await p.access.grants(), input);
        return { would_change: v.wouldChange, would_skip: v.wouldSkip, reasons: v.reasons };
      });
      return reply.code(201).send(body);
    },
  );

  app.post(
    '/v1/inquiries/bulk',
    {
      schema: {
        response: { 202: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await requireBulk(p);
        const input = parseBulkStage(req.body);
        await ensureSetup(req, p);
        const job = await startBulkStage(ctxOf(req, p), input);
        return { status: 202, body: { id: job.id } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status as 202).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/inquiries/bulk-jobs/:id',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['id', 'state', 'planned', 'changed', 'skipped', 'failed', 'started_at', 'finished_at'],
            properties: {
              id: { type: 'string' },
              state: { type: 'string' },
              planned: { type: 'integer' },
              changed: { type: 'integer' },
              skipped: { type: 'integer' },
              failed: { type: 'integer' },
              started_at: { type: 'string' },
              finished_at: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        await requireBulk(p);
        const j = await getBulkJob(p.tx, req.params.id, starterOf(p));
        if (!j) throw new ProblemError('not_found');
        return {
          id: j.id,
          state: j.state,
          planned: j.planned,
          changed: j.changed,
          skipped: j.skipped,
          failed: j.failed,
          started_at: iso(j.startedAt),
          finished_at: iso(j.finishedAt),
        };
      }),
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    '/v1/inquiries/bulk-jobs/:id/items',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['inquiry_id', 'outcome', 'code'],
                  properties: {
                    inquiry_id: { type: 'string' },
                    outcome: { type: 'string' },
                    code: { type: ['string', 'null'] },
                  },
                },
              },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        await requireBulk(p);
        const j = await getBulkJob(p.tx, req.params.id, starterOf(p));
        if (!j) throw new ProblemError('not_found');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listBulkItems(p.tx, j.id, { limit: limit + 1, ...(after ? { after } : {}) });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: page.map((r) => ({ inquiry_id: r.inquiryId, outcome: r.outcome, code: r.code })),
          next_cursor: rows.length > limit && last ? encodeCursor(last.inquiryId) : null,
        };
      }),
  );
}
