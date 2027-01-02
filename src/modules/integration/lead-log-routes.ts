// The lead log API (M15-L3, L4; PADR-106, owner 2026-12-31). The reads and the commands are in src/platform/inbound/lead-log.ts;
// this file checks who asks and shapes the answer for that viewer.
//
//   GET    /v1/lead-log                    one page, newest first             200 { data, next_cursor, as_of, total }
//   POST   /v1/lead-log/search             the same, with a search text       200 (the text is in the body, never the address)
//   GET    /v1/lead-log/{id}               one attempt: timeline, fields      200 { row, timeline, ... }
//   POST   /v1/lead-log/{id}/send-again    process it once more               200 { result }
//   POST   /v1/lead-log/{id}/dismiss       close it, make no lead             200 { result }
//
// Rules:
//   * Reading needs `integrations.view`, the two actions `integrations.manage`, tenant-wide; 403 first. `can_send_again` and
//     `can_dismiss` are false for a caller without `integrations.manage`.
//   * `lead_id` only when the viewer may see that lead (its Location, and a held person only with `retention_hold.view` in
//     theirs: the rule of visibleInquiryIds, as the ad-results log); the row is shown either way. A made lead's attribution the
//     same way.
//   * A field's value is shown to every reader of the log (owner, 2026-12-31), never for a restricted Inquiry field or a click id.
//   * Another tenant's entry, an unknown id and a malformed id answer the same 404 (RLS hides the rows). A count row has no detail
//     (404) and no action (`not_allowed`).
//   * The answers of the two actions carry nothing a right shapes (the idempotency store replays them). Nothing here logs.
//   * M15-L6. A row's `tracking` (source, medium, campaign, ad campaign) comes from the kept body of a lead not made yet (what
//     the detail already showed every reader), or from the made lead only for a viewer who may see that lead. The search text
//     is sent in a POST body (never in the address or a log). A phone or a name finds leads only through the one search layer
//     with the lead search's own rules (`inquirySearchEntity`: `inquiries.view` and `contacts.view`, never a held person); a
//     campaign finds made leads only among those the viewer may see. What arrived (`payload`): a WhatsApp message only for a
//     viewer who may read message bodies at every Location (MESSAGE_BODY_PERMISSIONS).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import {
  checkLeadLogQuery,
  dismissLeadLogEntry,
  LEAD_LOG_DAYS,
  type LeadLogActor,
  type LeadLogEntry,
  readLeadLog,
  readLeadLogEntry,
  sendLeadLogEntryAgain,
} from '../../platform/inbound/lead-log.ts';
import { type Grants, messageBodiesEverywhere } from '../../platform/policy/index.ts';
import { findCandidates, SearchQueryRejected, viewerFor } from '../../platform/search/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { runSearch } from '../contact/index.ts';
import {
  bulkCandidates,
  inquirySearchEntity,
  type LeadTrackingBrief,
  leadAttributionOf,
  leadIdsByTracking,
  leadIdsOfContacts,
  leadTrackingOf,
} from '../inquiry/index.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/lead-log';

const S = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;
const INT = { type: 'integer' } as const;
const BOOL = { type: 'boolean' } as const;
const NB = { type: ['boolean', 'null'] } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;

const rowSchema = obj({
  id: S,
  kind: S,
  at: S,
  source: obj({ kind: S, id: NS, name: NS }),
  result: S,
  reason: NS,
  step: NS,
  count: INT,
  lead_id: NS,
  customer_new: NB,
  can_send_again: BOOL,
  can_dismiss: BOOL,
  tracking: {
    type: ['object', 'null'],
    required: ['utm_source', 'utm_medium', 'utm_campaign', 'ad_campaign'],
    properties: { utm_source: NS, utm_medium: NS, utm_campaign: NS, ad_campaign: NS },
  },
  summary: obj({
    landing_page: NS,
    page_name: NS,
    form_id: NS,
    lead_ref: NS,
    job_id: NS,
    event: NS,
    notice_status: NS,
    field_names: { type: ['array', 'null'], items: S },
    http_status: { type: ['integer', 'null'] },
  }),
});
const detailSchema = obj({
  row: rowSchema,
  timeline: {
    type: 'array',
    items: obj({ at: S, step: S, code: NS, job_id: NS, tries: { type: ['integer', 'null'] } }),
  },
  next_try_at: NS,
  body_kept_until: NS,
  fields: { type: 'array', items: obj({ name: S, placed_as: NS, reason: NS, value: NS }) },
  hidden_fields: INT,
  values_shown: BOOL,
  attribution: obj({
    utm_source: NS,
    utm_medium: NS,
    utm_campaign: NS,
    utm_term: NS,
    utm_content: NS,
    click_ids: { type: 'array', items: S },
    campaign_name: NS,
    ad_set_name: NS,
    ad_name: NS,
    campaign_id: NS,
    ad_set_id: NS,
    ad_id: NS,
    landing_page: NS,
    referrer: NS,
  }),
  payload: obj({ state: S, data: {}, masked: INT }),
});
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', maxLength: 300 } },
} as const;

export interface LeadLogRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** M15-L6: the server's one rate limiter: the search spends from the search bucket and takes a concurrent-search slot */
  limiter?: RateLimiter | undefined;
}

const DAY = 86_400_000;
const badField = (field: string, code = 'invalid'): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/**
 * The period a search reads, checked BEFORE any person is looked up (M1 of the M15-L6 isolation audit): the same rules as the
 * list (at most 90 days), and never further back than 90 days from now. A cursor carries its own period: then the last 90 days.
 */
function searchSince(
  q: { from?: string | undefined; to?: string | undefined; cursor?: string | undefined },
  now: Date,
): Date {
  const floor = new Date(now.getTime() - LEAD_LOG_DAYS * DAY);
  if (q.cursor !== undefined) return floor;
  const to = q.to !== undefined ? new Date(q.to) : now;
  if (Number.isNaN(to.getTime())) badField('to');
  const from = q.from !== undefined ? new Date(q.from) : new Date(to.getTime() - LEAD_LOG_DAYS * DAY);
  if (Number.isNaN(from.getTime())) badField('from');
  if (from.getTime() > to.getTime()) badField('from', 'after_to');
  if (to.getTime() - from.getTime() > LEAD_LOG_DAYS * DAY) badField('from', 'too_long');
  // a lead made a day before the period may still have its entry in it
  return new Date(Math.max(floor.getTime(), from.getTime() - DAY));
}

type Query = {
  source_kind?: string;
  source_id?: string;
  result?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: string;
};
type IdReq = FastifyRequest<{ Params: { id: string } }>;
type SearchBody = Omit<Query, 'limit'> & { q: string; limit?: number };

/** The leads of a page this viewer may see (the rule of visibleInquiryIds, as the ad-results log). */
async function visibleLeads(
  p: PipelineContext,
  grants: Grants,
  entries: readonly { inquiryId: string | null }[],
): Promise<Set<string>> {
  const ids = [...new Set(entries.flatMap((e) => (e.inquiryId ? [e.inquiryId] : [])))];
  if (ids.length === 0) return new Set();
  const leads = await bulkCandidates(p.tx, ids);
  const out = new Set<string>();
  for (const [id, lead] of leads)
    if (
      grants.has('inquiries.view', lead.locationId) &&
      (!lead.held || grants.has('retention_hold.view', lead.contactLocationId ?? undefined))
    )
      out.add(id);
  return out;
}

/** The short "where it came from" of a row: the kept body's, else the visible lead's. */
function trackingOf(
  e: LeadLogEntry,
  leads: ReadonlyMap<string, LeadTrackingBrief>,
  visible: ReadonlySet<string>,
) {
  if (e.tracking) {
    const t = e.tracking;
    const ad = t.campaign_name ?? t.campaign_id;
    if (t.utm_source || t.utm_medium || t.utm_campaign || ad)
      return {
        utm_source: t.utm_source,
        utm_medium: t.utm_medium,
        utm_campaign: t.utm_campaign,
        ad_campaign: ad,
      };
    return null;
  }
  const b = e.inquiryId !== null && visible.has(e.inquiryId) ? leads.get(e.inquiryId) : undefined;
  if (!b || !(b.utm_source || b.utm_medium || b.utm_campaign || b.ad_campaign)) return null;
  return {
    utm_source: b.utm_source,
    utm_medium: b.utm_medium,
    utm_campaign: b.utm_campaign,
    ad_campaign: b.ad_campaign,
  };
}

const present = (
  e: LeadLogEntry,
  visible: ReadonlySet<string>,
  manage: boolean,
  leads: ReadonlyMap<string, LeadTrackingBrief> = new Map(),
) => ({
  id: e.id,
  kind: e.kind,
  at: e.at.toISOString(),
  source: { kind: e.source.kind, id: e.source.id, name: e.source.name },
  result: e.result,
  reason: e.reason,
  step: e.step,
  count: e.count,
  lead_id: e.inquiryId !== null && visible.has(e.inquiryId) ? e.inquiryId : null,
  customer_new: e.customerNew,
  can_send_again: manage && e.sendable,
  can_dismiss: manage && e.dismissable,
  tracking: trackingOf(e, leads, visible),
  summary: {
    landing_page:
      e.brief.landingPage ??
      (e.inquiryId !== null && visible.has(e.inquiryId)
        ? (leads.get(e.inquiryId)?.landing_page ?? null)
        : null),
    page_name: e.brief.metaPage,
    form_id: e.brief.metaFormId,
    lead_ref: e.brief.externalRef,
    job_id: e.workId,
    event: e.brief.event,
    notice_status: e.brief.noticeStatus,
    field_names: e.brief.fieldNames ? [...e.brief.fieldNames] : null,
    http_status: e.brief.httpStatus,
  },
});

/**
 * The leads a search text finds for this viewer (M15-L6). A phone (6 digits or more) or a name goes through the one search layer
 * with the lead search's rules (`inquirySearchEntity`: `inquiries.view` at the lead, `contacts.view` at the person, never a held
 * person), re-checked on the records; a campaign, ad set or ad (name or id) or a URL value finds made leads among those the
 * viewer may see (the rule of visibleInquiryIds). Nothing here logs the text.
 */
async function leadsFound(p: PipelineContext, grants: Grants, text: string, since: Date): Promise<string[]> {
  const found = new Set<string>();
  const digits = text.replace(/\D/g, '');
  const people: string[] = [];
  try {
    if (/^[+\d\s().-]+$/.test(text) && digits.length >= 6) {
      const contacts = await findCandidates(p.tx, viewerFor(grants, 'contacts.view'), {
        entityType: 'contact',
        phoneSuffix: digits,
        limit: 50,
      });
      people.push(
        ...(await leadIdsOfContacts(
          p.tx,
          contacts.map((c) => c.recordId),
        )),
      );
    } else if (grants.hasAny('inquiries.view')) {
      const leads = await findCandidates(p.tx, inquirySearchEntity.viewer(grants), {
        entityType: inquirySearchEntity.entityType,
        name: text,
        limit: 50,
        ...(inquirySearchEntity.alsoContactIn
          ? { alsoContactIn: inquirySearchEntity.alsoContactIn(grants) }
          : {}),
      });
      people.push(...leads.map((c) => c.recordId));
    }
  } catch (e) {
    // a text the search layer does not take (too short, no name word) finds no person; the other matches still count
    if (!(e instanceof SearchQueryRejected)) throw e;
  }
  if (people.length > 0)
    for (const hit of await inquirySearchEntity.present(p.tx, grants, people)) found.add(hit.id);
  const byTracking = await leadIdsByTracking(p.tx, text, since);
  const tracked = byTracking.map((id) => ({ inquiryId: id }));
  for (const id of await visibleLeads(p, grants, tracked)) found.add(id);
  return [...found].slice(0, 1000);
}

export function registerLeadLogRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: LeadLogRouteDeps,
): void {
  const { clock, registry } = deps;
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext): LeadLogActor => ({
    kind: p.principal.kind === 'membership' ? 'membership' : 'service_client',
    id: p.principal.id,
    correlationId: String(req.id),
  });

  const pageSchema = obj({
    data: { type: 'array', items: rowSchema },
    next_cursor: NS,
    as_of: S,
    total: { type: ['integer', 'null'] },
  });

  /** One page for this viewer: the shared body of the GET and the search. */
  const page = async (p: PipelineContext, q: Query, text: string | undefined) => {
    await p.access.require(VIEW);
    let limit: number | undefined;
    if (q.limit !== undefined) {
      if (!/^\d{1,4}$/.test(q.limit))
        throw new ProblemError('bad_request', { errors: [{ field: 'limit', code: 'invalid' }] });
      limit = Number(q.limit);
    }
    const now = clock.now();
    const grants = await p.access.grants();
    let search: { text: string; leadIds: string[] } | undefined;
    if (text !== undefined) {
      const t = text.trim();
      if (t.length < 2 || t.length > 100)
        throw new ProblemError('bad_request', { errors: [{ field: 'q', code: 'invalid' }] });
      // every filter is checked before any person is looked for (a bad filter spends no person search)
      checkLeadLogQuery({
        sourceKind: q.source_kind,
        sourceId: q.source_id,
        result: q.result,
        cursor: q.cursor,
        limit,
      });
      const since = searchSince(q, now);
      search = { text: t, leadIds: await leadsFound(p, grants, t, since) };
    }
    const result = await readLeadLog(
      p.tx,
      {
        sourceKind: q.source_kind,
        sourceId: q.source_id,
        result: q.result,
        from: q.from,
        to: q.to,
        cursor: q.cursor,
        limit,
        ...(search ? { search } : {}),
      },
      now,
    );
    const visible = await visibleLeads(p, grants, result.entries);
    const leads = await leadTrackingOf(p.tx, [...visible]);
    const manage = await p.access.can(MANAGE);
    return {
      data: result.entries.map((e) => present(e, visible, manage, leads)),
      next_cursor: result.nextCursor,
      as_of: now.toISOString(),
      total: result.total,
    };
  };

  app.get<{ Querystring: Query }>(BASE, { schema: { response: { 200: pageSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, (p) => page(p, req.query, undefined));
    return reply.header('cache-control', 'no-store').send(body);
  });

  // M15-L6: the search text is personal (a phone, a name): it comes in the body, never in the address, and is never logged
  app.post<{ Body: SearchBody }>(
    `${BASE}/search`,
    {
      schema: {
        body: {
          type: 'object',
          required: ['q'],
          additionalProperties: false,
          properties: {
            q: { type: 'string', minLength: 2, maxLength: 100 },
            source_kind: { type: 'string', maxLength: 40 },
            source_id: { type: 'string', maxLength: 64 },
            result: { type: 'string', maxLength: 40 },
            from: { type: 'string', maxLength: 40 },
            to: { type: 'string', maxLength: 40 },
            cursor: { type: 'string', maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
        response: { 200: pageSchema },
      },
    },
    async (req, reply) => {
      const { q, limit, ...rest } = req.body;
      // runSearch spends from the search bucket and takes one of the business's concurrent-search slots, like every search
      const body = await runSearch(pipeline, deps.limiter, req, (p) =>
        page(p, { ...rest, ...(limit !== undefined ? { limit: String(limit) } : {}) }, q),
      );
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { params: idParams, response: { 200: detailSchema } } },
    async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const grants = await p.access.grants();
        const d =
          (await readLeadLogEntry(p.tx, req.params.id.toLowerCase(), clock.now(), {
            messageBodies: messageBodiesEverywhere(grants),
            // a WhatsApp message has no Location: its people only for a business-wide contacts.view (like messageBodiesEverywhere)
            contacts: grants.has('contacts.view'),
          })) ?? notFound();
        const visible = await visibleLeads(p, grants, [d.entry]);
        const manage = await p.access.can(MANAGE);
        // a made lead's attribution comes from the lead itself, only for a viewer who may see it
        let attribution = d.attribution;
        if (d.entry.inquiryId !== null && visible.has(d.entry.inquiryId)) {
          const a = await leadAttributionOf(p.tx, d.entry.inquiryId);
          if (a) attribution = { ...attribution, ...a.utm, click_ids: a.clickIds, ...a.ads, ...a.pages };
        }
        const leads = await leadTrackingOf(p.tx, [...visible]);
        return {
          row: present(d.entry, visible, manage, leads),
          timeline: d.timeline.map((t) => ({
            at: t.at.toISOString(),
            step: t.step,
            code: t.code,
            job_id: t.jobId ?? null,
            tries: t.tries ?? null,
          })),
          next_try_at: d.nextTryAt ? d.nextTryAt.toISOString() : null,
          body_kept_until: d.bodyKeptUntil ? d.bodyKeptUntil.toISOString() : null,
          fields: d.fields.map((f) => ({
            name: f.name,
            placed_as: f.placedAs,
            reason: f.reason,
            value: f.value,
          })),
          hidden_fields: d.hiddenFields,
          values_shown: d.valuesShown,
          attribution,
          payload: { state: d.payload.state, data: d.payload.data, masked: d.payload.masked },
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/send-again`,
    { schema: { params: idParams, response: { 200: obj({ result: S }) } } },
    async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const result =
          (await sendLeadLogEntryAgain(
            p.tx,
            { clock, registry },
            actorOf(req, p),
            req.params.id.toLowerCase(),
          )) ?? notFound();
        return { status: 200, body: { result } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/dismiss`,
    { schema: { params: idParams, response: { 200: obj({ result: S }) } } },
    async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const result =
          (await dismissLeadLogEntry(p.tx, { clock }, actorOf(req, p), req.params.id.toLowerCase())) ??
          notFound();
        return { status: 200, body: { result } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
