// Deal API (M1-14; PADR-013, 014, 040): Deals, their close/reopen actions, parties, subject links and the Deals of a
// Contact. snake_case names, problem+json errors, Idempotency-Key on every create and action, If-Match on PATCH.
// Writes answer {id, version} only (the GET and list routes return the full shape), so the idempotency store never
// holds a party or subject body.
//
// Visibility: a Deal is seen with `deals.view` in its Location AND its primary Contact visible as far as holds go (a
// held Contact's Deal is unknown without `retention_hold.view`; a holder's read is audited `deal.held_read`). Another
// tenant's id, an unknown id, a malformed id and a Deal outside the caller's scope answer the same 404. A party list
// leaves out any Contact party the caller may not see (outside their Locations, held, not active), as the Company
// contact list does. Parties and subject links need `deals.manage` (R-004 follow-up note, Q3).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { DealOutcome, DealPartyVisibility } from '../../platform/db/schema.ts';
import {
  catalogueFor,
  type FieldDefinition,
  FieldRejected,
  listFieldDefinitions,
} from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactRecord,
  erasedProblem,
  getContact,
  heldVisibleTo,
  projectCustomValues,
} from '../contact/index.ts';
import {
  closeDeal,
  createDeal,
  type DealCtx,
  type DealRecord,
  getDeal,
  listDeals,
  reopenDeal,
  StaleDealVersion,
  updateDeal,
} from './commands.ts';
import { addDealParty, type DealPartyRecord, listDealParties, removeDealParty } from './parties.ts';
import { addSubjectLink, listSubjectLinks, removeSubjectLink, type SubjectLinkRecord } from './subjects.ts';

const DEFAULT_LIMIT = 50;
const ID = { type: 'string', maxLength: 200 } as const;
/** a body id: never empty (a JSON null coerced to '' is refused with 400, not looked up) */
const BODY_ID = { type: 'string', minLength: 1, maxLength: 200 } as const;
/** M9-11: a Deal's optional product; null means none (and clears it on PATCH) */
const PRODUCT_ID = { type: ['string', 'null'], minLength: 1, maxLength: 200 } as const;
const CODE = { type: 'string', pattern: '^[a-z][a-z0-9_.:-]{0,63}$' } as const;
const AMOUNT = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const CURRENCY = { type: 'string', pattern: '^[A-Z]{3}$' } as const;
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const OUTCOMES = ['open', 'won', 'lost'] as const;

const dealSchema = {
  type: 'object',
  required: [
    'id',
    'inquiry_id',
    'primary_contact_id',
    'location_id',
    'amount_minor',
    'currency',
    'outcome',
    'closed_at',
    'outcome_reason',
    'lost_reason',
    'assignee_membership_id',
    'product_id',
    'custom_fields',
    'version',
    'created_at',
    'updated_at',
  ],
  properties: {
    id: { type: 'string' },
    inquiry_id: { type: 'string' },
    primary_contact_id: { type: 'string' },
    location_id: { type: 'string' },
    amount_minor: { type: 'integer' },
    currency: { type: 'string' },
    outcome: { type: 'string' },
    closed_at: { type: ['string', 'null'] },
    outcome_reason: { type: ['string', 'null'] },
    lost_reason: { type: ['string', 'null'] },
    assignee_membership_id: { type: ['string', 'null'] },
    product_id: { type: ['string', 'null'] },
    // M15-DEL3 (PADR-107): the name a won Deal keeps once its product was deleted (product_id is then null)
    product_name: { type: ['string', 'null'] },
    custom_fields: { type: 'object', additionalProperties: true },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
} as const;

const partySchema = {
  type: 'object',
  required: ['id', 'deal_id', 'contact_id', 'company_id', 'role', 'visibility', 'created_at'],
  properties: {
    id: { type: 'string' },
    deal_id: { type: 'string' },
    contact_id: { type: ['string', 'null'] },
    company_id: { type: ['string', 'null'] },
    role: { type: 'string' },
    visibility: { type: 'string' },
    created_at: { type: 'string' },
  },
} as const;

const linkSchema = {
  type: 'object',
  required: ['id', 'deal_id', 'subject_type', 'subject_id', 'role', 'created_at'],
  properties: {
    id: { type: 'string' },
    deal_id: { type: 'string' },
    subject_type: { type: 'string' },
    subject_id: { type: 'string' },
    role: { type: 'string' },
    created_at: { type: 'string' },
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

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');

/** PADR-013: the version is a strong ETag and If-Match is required (428 when missing). */
export function ifMatch(req: FastifyRequest): number {
  if (!req.headers['if-match']) throw new ProblemError('precondition_required');
  const m = /^"(\d{1,9})"$/.exec(String(req.headers['if-match']));
  if (!m) return bad('if-match', 'invalid');
  return Number(m[1]);
}

/** A stale write: 412 with the current version as the ETag. */
export async function staleAs412<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StaleDealVersion)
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

const presentParty = (r: DealPartyRecord) => ({
  id: r.id,
  deal_id: r.dealId,
  contact_id: r.contactId,
  company_id: r.companyId,
  role: r.role,
  visibility: r.visibility,
  created_at: iso(r.createdAt),
});

const presentLink = (r: SubjectLinkRecord) => ({
  id: r.id,
  deal_id: r.dealId,
  subject_type: r.subjectType,
  subject_id: r.subjectId,
  role: r.role,
  created_at: iso(r.createdAt),
});

export interface DealRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
}

export function registerDealRoutes(app: FastifyInstance, pipeline: Pipeline, deps: DealRouteDeps): void {
  const { clock, registry, permissions } = deps;

  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: req.id,
  });

  const ctxOf = (req: FastifyRequest, p: PipelineContext): DealCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: actorOf(req, p),
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
  });

  async function present(p: PipelineContext, defs: FieldDefinition[], rows: DealRecord[]) {
    const grants = await p.access.grants();
    const catalogue = await catalogueFor(p.tx, permissions, 'deal');
    const byId = new Map(defs.map((d) => [d.id, d.key]));
    return rows.map((r) => ({
      id: r.id,
      inquiry_id: r.inquiryId,
      primary_contact_id: r.primaryContactId,
      location_id: r.locationId,
      amount_minor: r.amountMinor,
      currency: r.currency,
      outcome: r.outcome,
      closed_at: iso(r.closedAt),
      outcome_reason: r.outcomeReason,
      lost_reason: r.lostReason,
      assignee_membership_id: r.assigneeMembershipId,
      product_id: r.productId,
      product_name: r.productName,
      custom_fields: Object.fromEntries(
        Object.entries(projectCustomValues(defs, { grants, catalogue }, r.customValues)).map(([id, v]) => [
          byId.get(id) ?? id,
          v,
        ]),
      ),
      version: r.version,
      created_at: iso(r.createdAt),
      updated_at: iso(r.updatedAt),
    }));
  }
  const presentAll = async (p: PipelineContext, rows: DealRecord[]) =>
    present(p, await listFieldDefinitions(p.tx, 'deal'), rows);

  /** The caller's custom values by field key -> by definition id; an unknown key is refused without echoing it. */
  async function customWrite(p: PipelineContext, given: Record<string, unknown> | undefined) {
    if (!given) return undefined;
    const defs = await listFieldDefinitions(p.tx, 'deal');
    const byKey = new Map(defs.map((d) => [d.key, d.id]));
    const changes: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given)) {
      const id = byKey.get(k);
      if (!id) return bad('custom_fields', 'unknown_key');
      changes[id] = v;
    }
    return {
      changes,
      grants: await p.access.grants(),
      catalogue: await catalogueFor(p.tx, permissions, 'deal'),
    };
  }
  const mapField = (e: unknown): never => {
    if (e instanceof FieldRejected) return bad('custom_fields', e.code);
    throw e;
  };

  /** A Deal the caller may see; anything else answers like an unknown one. A holder's read is audited. */
  async function visible(p: PipelineContext, req: FastifyRequest, id: string): Promise<DealRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('deals.view')) throw new ProblemError('forbidden');
    const rec = await getDeal(p.tx, id);
    if (!rec || !grants.has('deals.view', rec.locationId)) throw new ProblemError('not_found');
    if (await activeHold(p.tx, 'contact', rec.primaryContactId)) {
      const contact = await getContact(p.tx, rec.primaryContactId);
      if (!grants.has('retention_hold.view', contact?.locationId ?? undefined))
        throw new ProblemError('not_found');
      await audit(p.tx, {
        ...actorOf(req, p),
        action: 'deal.held_read',
        entityType: 'deal',
        entityId: rec.id,
      });
    }
    return rec;
  }

  /** A Deal the caller may change: visible, and deals.manage in its Location. */
  async function manageable(p: PipelineContext, req: FastifyRequest, id: string): Promise<DealRecord> {
    const rec = await visible(p, req, id);
    await p.access.require('deals.manage', rec.locationId);
    return rec;
  }

  async function auditHeldList(p: PipelineContext, req: FastifyRequest, n: number, contactId: string) {
    if (n === 0) return;
    await audit(p.tx, {
      ...actorOf(req, p),
      action: 'deal.held_read',
      entityType: 'contact',
      entityId: contactId,
      data: { count: n },
    });
  }

  /** For a list: the Deals whose primary Contact the caller may see (held ones left out without retention_hold.view). */
  async function seeable(p: PipelineContext, req: FastifyRequest, rows: DealRecord[]): Promise<DealRecord[]> {
    const grants = await p.access.grants();
    const out: DealRecord[] = [];
    const contacts = new Map<string, ContactRecord | undefined>();
    const held = new Map<string, number>();
    for (const r of rows) {
      if (!contacts.has(r.primaryContactId))
        contacts.set(r.primaryContactId, await getContact(p.tx, r.primaryContactId));
      const c = contacts.get(r.primaryContactId);
      if (!c || !(await heldVisibleTo(p.tx, grants, c))) continue;
      if (await activeHold(p.tx, 'contact', c.id)) held.set(c.id, (held.get(c.id) ?? 0) + 1);
      out.push(r);
    }
    for (const [contactId, n] of held) await auditHeldList(p, req, n, contactId);
    return out;
  }

  const locationsOf = async (p: PipelineContext): Promise<'all' | string[]> => {
    const f = (await p.access.grants()).locations('deals.view');
    return f === 'all' ? 'all' : f === 'none' ? [] : f.locationIds;
  };

  /** A Contact the caller may see (Location scope, holds); merged and erased are left to the caller. */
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

  /** An Inquiry the caller may see (inquiries.view in its Location, its Contact visible as far as holds go). */
  async function inquirySeen(
    p: PipelineContext,
    req: FastifyRequest,
    id: string,
  ): Promise<{ locationId: string }> {
    const grants = await p.access.grants();
    const r = isUuid(id)
      ? await p.tx.db
          .selectFrom('inquiry.inquiry')
          .select(['location_id', 'contact_id'])
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!r || !grants.has('inquiries.view', r.location_id)) throw new ProblemError('not_found');
    const contact = await getContact(p.tx, r.contact_id);
    if (!contact) throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, contact, actorOf(req, p));
    return { locationId: r.location_id };
  }

  const reply200 = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).send(r.body);
  };

  // ---- deals --------------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      limit?: number;
      cursor?: string;
      inquiry_id?: string;
      contact_id?: string;
      outcome?: DealOutcome;
    };
  }>(
    '/v1/deals',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...PAGING,
            inquiry_id: ID,
            contact_id: ID,
            outcome: { type: 'string', enum: OUTCOMES },
          },
        },
        response: { 200: pageOf(dealSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        if (!(await p.access.grants()).hasAny('deals.view')) throw new ProblemError('forbidden');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const qy = req.query;
        const rows = await listDeals(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          ...(after ? { after } : {}),
          ...(qy.inquiry_id ? { inquiryId: qy.inquiry_id } : {}),
          ...(qy.contact_id ? { contactId: qy.contact_id } : {}),
          ...(qy.outcome ? { outcome: qy.outcome } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: await presentAll(p, await seeable(p, req, page)),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  interface CreateBody {
    inquiry_id: string;
    location_id?: string;
    amount_minor: number;
    currency: string;
    assignee_membership_id?: string;
    product_id?: string | null;
    custom_fields?: Record<string, unknown>;
  }
  app.post<{ Body: CreateBody }>(
    '/v1/deals',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['inquiry_id', 'amount_minor', 'currency'],
          properties: {
            inquiry_id: BODY_ID,
            location_id: BODY_ID,
            amount_minor: AMOUNT,
            currency: CURRENCY,
            assignee_membership_id: BODY_ID,
            product_id: PRODUCT_ID,
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const b = req.body;
        if (!(await p.access.grants()).hasAny('deals.manage')) throw new ProblemError('forbidden');
        const inq = await inquirySeen(p, req, b.inquiry_id);
        const locationId = b.location_id ?? inq.locationId;
        await p.access.require('deals.manage', locationId);
        const custom = await customWrite(p, b.custom_fields);
        const rec = await createDeal(ctxOf(req, p), {
          inquiryId: b.inquiry_id,
          locationId,
          amountMinor: b.amount_minor,
          currency: b.currency,
          ...(b.assignee_membership_id !== undefined
            ? { assigneeMembershipId: b.assignee_membership_id }
            : {}),
          ...(b.product_id !== undefined ? { productId: b.product_id } : {}),
          ...(custom ? { custom } : {}),
        }).catch(mapField);
        return { status: 201, body: { id: rec.id, version: rec.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/deals/${r.body.id}`).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/deals/:id',
    { schema: { response: { 200: dealSchema } } },
    async (req, reply) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        reply.header('etag', `"${rec.version}"`);
        return (await presentAll(p, [rec]))[0];
      }),
  );

  app.patch<{
    Params: { id: string };
    Body: {
      location_id?: string;
      amount_minor?: number;
      currency?: string;
      assignee_membership_id?: string | null;
      product_id?: string | null;
      custom_fields?: Record<string, unknown>;
    };
  }>(
    '/v1/deals/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            location_id: BODY_ID,
            amount_minor: AMOUNT,
            currency: CURRENCY,
            assignee_membership_id: { type: ['string', 'null'], minLength: 1, maxLength: 200 },
            product_id: PRODUCT_ID,
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await manageable(p, req, req.params.id);
          const expectedVersion = ifMatch(req);
          const b = req.body;
          if (Object.keys(b).length === 0) bad('body', 'no_writable_field');
          // moving it to another Location needs the right there too
          if (b.location_id !== undefined && b.location_id !== cur.locationId)
            await p.access.require('deals.manage', b.location_id);
          const custom = await customWrite(p, b.custom_fields);
          const rec = await updateDeal(ctxOf(req, p), cur.id, {
            ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
            ...(b.amount_minor !== undefined ? { amountMinor: b.amount_minor } : {}),
            ...(b.currency !== undefined ? { currency: b.currency } : {}),
            ...(b.assignee_membership_id !== undefined
              ? { assigneeMembershipId: b.assignee_membership_id }
              : {}),
            ...(b.product_id !== undefined ? { productId: b.product_id } : {}),
            ...(custom ? { custom } : {}),
            expectedVersion,
          }).catch(mapField);
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        return reply200(reply, r);
      }),
  );

  app.post<{ Params: { id: string }; Body: { outcome: 'won' | 'lost'; lost_reason?: string } }>(
    '/v1/deals/:id/close',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['outcome'],
          properties: { outcome: { type: 'string', enum: ['won', 'lost'] }, lost_reason: CODE },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        const rec = await closeDeal(ctxOf(req, p), cur.id, {
          outcome: req.body.outcome,
          ...(req.body.lost_reason !== undefined ? { lostReason: req.body.lost_reason } : {}),
        });
        return { status: 200, body: { id: rec.id, version: rec.version } };
      });
      return reply200(reply, r);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/deals/:id/reopen',
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        const rec = await reopenDeal(ctxOf(req, p), cur.id);
        return { status: 200, body: { id: rec.id, version: rec.version } };
      });
      return reply200(reply, r);
    },
  );

  // ---- parties ------------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/v1/deals/:id/parties',
    { schema: { response: { 200: listOf(partySchema) } } },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        const grants = await p.access.grants();
        const out: DealPartyRecord[] = [];
        for (const party of await listDealParties(p.tx, rec.id)) {
          if (party.contactId === null) {
            if (grants.hasAny('companies.view')) out.push(party);
            continue;
          }
          // a party never reveals a Contact the caller may not see (outside their Locations, held, not active)
          const c = await getContact(p.tx, party.contactId);
          if (
            c?.status === 'active' &&
            grants.has('contacts.view', c.locationId ?? undefined) &&
            (await heldVisibleTo(p.tx, grants, c))
          )
            out.push(party);
        }
        return { data: out.map(presentParty) };
      }),
  );

  app.post<{
    Params: { id: string };
    Body: { contact_id?: string; company_id?: string; role: string; visibility?: DealPartyVisibility };
  }>(
    '/v1/deals/:id/parties',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['role'],
          properties: {
            contact_id: BODY_ID,
            company_id: BODY_ID,
            role: CODE,
            visibility: { type: 'string', enum: ['none', 'own_data_only'] },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        const b = req.body;
        if ((b.contact_id === undefined) === (b.company_id === undefined))
          bad('party', 'exactly_one_of_contact_or_company');
        if (b.contact_id !== undefined) await activeContact(p, req, b.contact_id);
        else if (!(await p.access.grants()).hasAny('companies.view')) throw new ProblemError('not_found');
        const party = await addDealParty(ctxOf(req, p), cur.id, {
          ...(b.contact_id !== undefined ? { contactId: b.contact_id } : {}),
          ...(b.company_id !== undefined ? { companyId: b.company_id } : {}),
          role: b.role,
          ...(b.visibility !== undefined ? { visibility: b.visibility } : {}),
        });
        const now = (await getDeal(p.tx, cur.id)) as DealRecord;
        return { status: 201, body: { id: party.id, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  app.delete<{ Params: { id: string; partyId: string } }>(
    '/v1/deals/:id/parties/:partyId',
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        // the party must be one the caller may SEE (the same filter the list route applies) before it may be
        // deleted: deals.manage alone must not let a caller remove a party whose Contact is held, outside their
        // Locations or not active - that party answers like an unknown one, same as every other hidden record
        const grants = await p.access.grants();
        const party = (await listDealParties(p.tx, cur.id)).find((x) => x.id === req.params.partyId);
        if (!party) throw new ProblemError('not_found');
        if (party.contactId !== null) {
          const partyContact = await getContact(p.tx, party.contactId);
          if (
            partyContact?.status !== 'active' ||
            !grants.has('contacts.view', partyContact.locationId ?? undefined) ||
            !(await heldVisibleTo(p.tx, grants, partyContact))
          )
            throw new ProblemError('not_found');
        } else if (!grants.hasAny('companies.view')) throw new ProblemError('not_found');
        if (!(await removeDealParty(ctxOf(req, p), cur.id, req.params.partyId)))
          throw new ProblemError('not_found');
        const now = (await getDeal(p.tx, cur.id)) as DealRecord;
        return { status: 200, body: { id: req.params.partyId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  // ---- subject links ------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/v1/deals/:id/subjects',
    { schema: { response: { 200: listOf(linkSchema) } } },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        return { data: (await listSubjectLinks(p.tx, rec.id)).map(presentLink) };
      }),
  );

  app.post<{ Params: { id: string }; Body: { subject_type: string; subject_id: string; role: string } }>(
    '/v1/deals/:id/subjects',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['subject_type', 'subject_id', 'role'],
          properties: { subject_type: CODE, subject_id: BODY_ID, role: CODE },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        const link = await addSubjectLink(ctxOf(req, p), cur.id, {
          subjectType: req.body.subject_type,
          subjectId: req.body.subject_id,
          role: req.body.role,
        });
        const now = (await getDeal(p.tx, cur.id)) as DealRecord;
        return { status: 201, body: { id: link.id, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  app.delete<{ Params: { id: string; linkId: string } }>(
    '/v1/deals/:id/subjects/:linkId',
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        if (!(await removeSubjectLink(ctxOf(req, p), cur.id, req.params.linkId)))
          throw new ProblemError('not_found');
        const now = (await getDeal(p.tx, cur.id)) as DealRecord;
        return { status: 200, body: { id: req.params.linkId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  // The Deals of a Contact (as primary): merged answers 301 to the survivor's list, erased 410 during the lag, then 404.
  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string; outcome?: DealOutcome };
  }>(
    '/v1/contacts/:id/deals',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { ...PAGING, outcome: { type: 'string', enum: OUTCOMES } },
        },
        response: { 200: pageOf(dealSchema) },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('deals.view')) throw new ProblemError('forbidden');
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
        const rows = await listDeals(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          contactId: rec.id,
          ...(req.query.outcome ? { outcome: req.query.outcome } : {}),
          ...(after ? { after } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        // contactSeen already refused a held Contact to anyone without retention_hold.view
        if (await activeHold(p.tx, 'contact', rec.id)) await auditHeldList(p, req, page.length, rec.id);
        return {
          body: {
            data: await presentAll(p, page),
            next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
          },
        };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/deals`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );
}
