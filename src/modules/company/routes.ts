// Company API (M1-10; PADR-013, 014, 036, 040): list, get, create, update, and the Contacts of a Company. snake_case
// names, problem+json errors, Idempotency-Key on every create and change, field visibility through the one field
// catalogue. Another tenant's id, an unknown id and a malformed id answer the same 404. Linking a Contact needs
// companies.manage and the Contact visible to the caller (a merged Contact answers 409, an erased one 410, and a held
// one 404 like any other hidden record).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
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
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactCtx,
  erasedProblem,
  getContact,
  heldVisibleTo,
  projectCustomValues,
} from '../contact/index.ts';
import {
  type CompanyRecord,
  createCompany,
  getCompany,
  linkContact,
  listCompanies,
  listCompaniesOfContact,
  listCompanyLinks,
  StaleCompanyVersion,
  unlinkContact,
  updateCompany,
} from './commands.ts';

const DEFAULT_LIMIT = 50;

const companySchema = {
  type: 'object',
  required: ['id', 'name', 'status', 'custom_fields', 'version'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    status: { type: 'string' },
    custom_fields: { type: 'object', additionalProperties: true },
    version: { type: 'integer' },
  },
} as const;

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const linkSchema = {
  type: 'object',
  required: ['company_id', 'contact_id', 'role'],
  properties: {
    company_id: { type: 'string' },
    contact_id: { type: 'string' },
    role: { type: ['string', 'null'] },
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

export interface CompanyRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
}

export function registerCompanyRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: CompanyRouteDeps,
): void {
  const { clock, registry, permissions } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): ContactCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: req.id,
    },
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
  });

  async function present(p: PipelineContext, defs: FieldDefinition[], rows: CompanyRecord[]) {
    const grants = await p.access.grants();
    const catalogue = await catalogueFor(p.tx, permissions, 'company');
    const byId = new Map(defs.map((d) => [d.id, d.key]));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      custom_fields: Object.fromEntries(
        Object.entries(projectCustomValues(defs, { grants, catalogue }, r.customValues)).map(([id, v]) => [
          byId.get(id) ?? id,
          v,
        ]),
      ),
      version: r.version,
    }));
  }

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

  const mapField = (e: unknown): never => {
    if (e instanceof FieldRejected) return bad('custom_fields', e.code);
    throw e;
  };

  /** A Company the caller may see; anything else answers like an unknown one. */
  async function visible(p: PipelineContext, id: string): Promise<CompanyRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('companies.view')) throw new ProblemError('forbidden');
    const rec = await getCompany(p.tx, id);
    if (!rec) throw new ProblemError('not_found');
    return rec;
  }

  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: req.id,
  });

  /**
   * A Contact the caller may see, for a single-Contact route: outside their Location scope or held for them it is
   * 404 like an unknown one (a holder's read is audited); a merged Contact answers 409, an erased one 410 during the
   * erasure lag and 404 after it.
   */
  async function seen(
    p: PipelineContext,
    req: FastifyRequest,
    id: string,
    opts: { mergedMayRedirect?: boolean } = {},
  ) {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !grants.has('contacts.view', rec.locationId ?? undefined))
      throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, rec, actorOf(req, p));
    if (rec.status === 'merged' && !opts.mergedMayRedirect) throw new ProblemError('record_merged');
    if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
    return rec;
  }

  app.get<{ Querystring: { limit?: number; cursor?: string; include_archived?: boolean } }>(
    '/v1/companies',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
            include_archived: { type: 'boolean' },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: companySchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      return pipeline.run(req, async (p) => {
        if (!(await p.access.grants()).hasAny('companies.view')) throw new ProblemError('forbidden');
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listCompanies(p.tx, {
          ...(after ? { after } : {}),
          limit: limit + 1,
          includeArchived: req.query.include_archived === true,
        });
        const page = rows.slice(0, limit);
        const defs = await listFieldDefinitions(p.tx, 'company');
        const last = page.at(-1);
        return {
          data: await present(p, defs, page),
          next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
        };
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/companies/:id',
    { schema: { response: { 200: companySchema } } },
    async (req, reply) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req.params.id);
        const defs = await listFieldDefinitions(p.tx, 'company');
        reply.header('etag', `"${rec.version}"`);
        return (await present(p, defs, [rec]))[0];
      }),
  );

  app.post<{ Body: { name: string; custom_fields?: Record<string, unknown> } }>(
    '/v1/companies',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('companies.manage');
        const defs = await listFieldDefinitions(p.tx, 'company');
        const grants = await p.access.grants();
        const catalogue = await catalogueFor(p.tx, permissions, 'company');
        const changes = customByDefinition(defs, req.body.custom_fields);
        try {
          const rec = await createCompany(ctxOf(req, p), {
            name: req.body.name,
            ...(Object.keys(changes).length > 0 ? { custom: { changes, grants, catalogue } } : {}),
          });
          return { status: 201, body: { id: rec.id, version: rec.version } };
        } catch (e) {
          return mapField(e);
        }
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/companies/${r.body.id}`).send(r.body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; custom_fields?: Record<string, unknown>; archived?: boolean };
  }>(
    '/v1/companies/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
            archived: { type: 'boolean' },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) => {
      let r: Awaited<ReturnType<typeof pipeline.runWrite<{ id: string; version: number }>>>;
      try {
        r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req.params.id);
          await p.access.require('companies.manage');
          // PADR-013: the version is a strong ETag and If-Match is required (428 when missing, 412 when stale)
          const match = /^"(\d{1,9})"$/.exec(String(req.headers['if-match'] ?? ''));
          if (!req.headers['if-match']) throw new ProblemError('precondition_required');
          if (!match) return bad('if-match', 'invalid');
          const b = req.body;
          const defs = await listFieldDefinitions(p.tx, 'company');
          const grants = await p.access.grants();
          const catalogue = await catalogueFor(p.tx, permissions, 'company');
          const changes = customByDefinition(defs, b.custom_fields);
          try {
            const rec = await updateCompany(ctxOf(req, p), cur.id, {
              ...(b.name !== undefined ? { name: b.name } : {}),
              ...(b.archived !== undefined ? { archived: b.archived } : {}),
              ...(b.custom_fields ? { custom: { changes, grants, catalogue } } : {}),
              expectedVersion: Number(match[1]),
            });
            return { status: 200, body: { id: rec.id, version: rec.version } };
          } catch (e) {
            return mapField(e);
          }
        });
      } catch (e) {
        if (e instanceof StaleCompanyVersion) {
          return reply
            .code(412)
            .header('etag', `"${e.current}"`)
            .header('cache-control', 'no-store')
            .type(PROBLEM_CONTENT_TYPE)
            .send(problemBody('precondition_failed'));
        }
        throw e;
      }
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  // The Contacts of a Company, cut down to the ones the caller may see (Location scope, holds, status).
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    '/v1/companies/:id/contacts',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: linkSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const co = await visible(p, req.params.id);
        const grants = await p.access.grants();
        const out: { company_id: string; contact_id: string; role: string | null }[] = [];
        if (!grants.hasAny('contacts.view')) return { data: out, next_cursor: null };
        // a page of links, then cut down to the Contacts the caller may see (a page can be shorter than the limit)
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const links = await listCompanyLinks(p.tx, co.id, { ...(after ? { after } : {}), limit: limit + 1 });
        const pageLinks = links.slice(0, limit);
        for (const l of pageLinks) {
          const rec = await getContact(p.tx, l.contactId);
          if (
            rec?.status === 'active' &&
            grants.has('contacts.view', rec.locationId ?? undefined) &&
            (await heldVisibleTo(p.tx, grants, rec))
          )
            out.push({ company_id: l.companyId, contact_id: l.contactId, role: l.role });
        }
        const last = pageLinks.at(-1);
        return {
          data: out,
          next_cursor:
            links.length > limit && last ? Buffer.from(last.contactId).toString('base64url') : null,
        };
      }),
  );

  app.post<{ Params: { id: string }; Body: { contact_id: string; role?: string | null } }>(
    '/v1/companies/:id/contacts',
    {
      schema: {
        body: {
          type: 'object',
          required: ['contact_id'],
          additionalProperties: false,
          properties: {
            contact_id: { type: 'string', maxLength: 200 },
            role: { type: ['string', 'null'], maxLength: 64 },
          },
        },
        response: { 201: linkSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const co = await visible(p, req.params.id);
        await p.access.require('companies.manage');
        const contact = await seen(p, req, req.body.contact_id);
        const l = await linkContact(ctxOf(req, p), co.id, contact.id, req.body.role ?? null);
        return { status: 201, body: { company_id: l.companyId, contact_id: l.contactId, role: l.role } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.delete<{ Params: { id: string; contactId: string } }>(
    '/v1/companies/:id/contacts/:contactId',
    { schema: { response: { 200: linkSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const co = await visible(p, req.params.id);
        await p.access.require('companies.manage');
        // the Contact must be visible to the caller, so a link is never confirmed to someone who cannot see it
        const rec = await seen(p, req, req.params.contactId);
        if (!(await unlinkContact(ctxOf(req, p), co.id, rec.id))) throw new ProblemError('not_found');
        return { status: 200, body: { company_id: co.id, contact_id: rec.id, role: null } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  // The Companies a Contact belongs to (the Contact must be visible to the caller).
  app.get<{ Params: { id: string } }>(
    '/v1/contacts/:id/companies',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: companySchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('companies.view')) throw new ProblemError('forbidden');
        const rec = await seen(p, req, req.params.id, { mergedMayRedirect: true });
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
        const defs = await listFieldDefinitions(p.tx, 'company');
        return { body: { data: await present(p, defs, await listCompaniesOfContact(p.tx, rec.id)) } };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/companies`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );
}
