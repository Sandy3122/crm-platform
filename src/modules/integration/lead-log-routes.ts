// The lead log API (M15-L3, L4; PADR-106, owner 2026-12-31). The reads and the commands are in src/platform/inbound/lead-log.ts;
// this file checks who asks and shapes the answer for that viewer.
//
//   GET    /v1/lead-log                    one page, newest first             200 { data, next_cursor, as_of }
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
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import {
  dismissLeadLogEntry,
  type LeadLogActor,
  type LeadLogEntry,
  readLeadLog,
  readLeadLogEntry,
  sendLeadLogEntryAgain,
} from '../../platform/inbound/lead-log.ts';
import type { Grants } from '../../platform/policy/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { bulkCandidates, leadAttributionOf } from '../inquiry/index.ts';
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
});
const detailSchema = obj({
  row: rowSchema,
  timeline: { type: 'array', items: obj({ at: S, step: S, code: NS }) },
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
  }),
});
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', maxLength: 300 } },
} as const;

export interface LeadLogRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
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

/** The leads of a page this viewer may see (the rule of visibleInquiryIds, as the ad-results log). */
async function visibleLeads(
  p: PipelineContext,
  grants: Grants,
  entries: readonly LeadLogEntry[],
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

const present = (e: LeadLogEntry, visible: ReadonlySet<string>, manage: boolean) => ({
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
});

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

  app.get<{ Querystring: Query }>(
    BASE,
    {
      schema: {
        response: {
          200: obj({ data: { type: 'array', items: rowSchema }, next_cursor: NS, as_of: S }),
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const q = req.query;
        let limit: number | undefined;
        if (q.limit !== undefined) {
          if (!/^\d{1,4}$/.test(q.limit))
            throw new ProblemError('bad_request', { errors: [{ field: 'limit', code: 'invalid' }] });
          limit = Number(q.limit);
        }
        const now = clock.now();
        const page = await readLeadLog(
          p.tx,
          {
            sourceKind: q.source_kind,
            sourceId: q.source_id,
            result: q.result,
            from: q.from,
            to: q.to,
            cursor: q.cursor,
            limit,
          },
          now,
        );
        const grants = await p.access.grants();
        const visible = await visibleLeads(p, grants, page.entries);
        const manage = await p.access.can(MANAGE);
        return {
          data: page.entries.map((e) => present(e, visible, manage)),
          next_cursor: page.nextCursor,
          as_of: now.toISOString(),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { params: idParams, response: { 200: detailSchema } } },
    async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const d = (await readLeadLogEntry(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound();
        const grants = await p.access.grants();
        const visible = await visibleLeads(p, grants, [d.entry]);
        const manage = await p.access.can(MANAGE);
        // a made lead's attribution comes from the lead itself, only for a viewer who may see it
        let attribution = d.attribution;
        if (d.entry.inquiryId !== null && visible.has(d.entry.inquiryId)) {
          const a = await leadAttributionOf(p.tx, d.entry.inquiryId);
          if (a) attribution = { ...attribution, ...a.utm, click_ids: a.clickIds, ...a.ads };
        }
        return {
          row: present(d.entry, visible, manage),
          timeline: d.timeline.map((t) => ({ at: t.at.toISOString(), step: t.step, code: t.code })),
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
