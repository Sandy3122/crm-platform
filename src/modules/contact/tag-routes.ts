// The Contact tag API (M6-10 slice 3; PADR-086, accepted 2026-12-03). Two halves:
//
//  * The tenant's CLOSED LIST of tags (`/v1/contact-tags`): configuration, managed tenant-wide with `contacts.manage`.
//    A tag is created once and then only its label changes or it is retired; nothing deletes one, because a deleted
//    tag would silently change what every saved view and every published workflow means.
//  * The tags ON a Contact (`/v1/contacts/{id}/tags`): the person's own labels, written with `contacts.manage` at the
//    Contact's Location, read with `contacts.view`. PUT and DELETE are idempotent: a tag the Contact already carries
//    (or removing one it does not) answers 200 and changes nothing (`05d` 87).
//
// Ids only, never a label, in a path or a query (`api-and-privacy`): a tag can be named after a person's state, so a
// label in a URL would put that state in a log. A tag of another tenant answers like one that does not exist (404).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { type ContactRecord, erasedProblem, getContact, inactiveProblem } from './commands.ts';
import { assertHeldVisible } from './retention.ts';
import {
  addContactTag,
  type ContactTagRecord,
  createTagDefinition,
  listTagDefinitions,
  MAX_TAG_LABEL,
  removeContactTag,
  type TagCtx,
  type TagDefinitionRecord,
  tagContactCounts,
  tagsOfContact,
  updateTagDefinition,
} from './tags.ts';

const definitionSchema = {
  type: 'object',
  required: ['id', 'code', 'label', 'retired'],
  properties: {
    id: { type: 'string' },
    code: { type: 'string' },
    label: { type: 'string' },
    retired: { type: 'boolean' },
    // the tags screen (PADR-107 point 8): how many Contacts carry it, only when asked for with `include_counts`
    contact_count: { type: 'integer' },
  },
} as const;

const definitionsSchema = {
  type: 'object',
  required: ['data'],
  properties: { data: { type: 'array', items: definitionSchema } },
} as const;

const contactTagSchema = {
  type: 'object',
  required: ['tag_id', 'code', 'label', 'retired', 'added_at', 'added_by_origin'],
  properties: {
    tag_id: { type: 'string' },
    code: { type: 'string' },
    label: { type: 'string' },
    retired: { type: 'boolean' },
    added_at: { type: 'string' },
    added_by_origin: { type: 'string' },
  },
} as const;

const contactTagsSchema = {
  type: 'object',
  required: ['data'],
  properties: { data: { type: 'array', items: contactTagSchema } },
} as const;

export interface TagRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** a real tag change publishes `contact.tags_changed` here, in the write's own transaction */
  bus: EventBus;
}

const presentDefinition = (d: TagDefinitionRecord) => ({
  id: d.id,
  code: d.code,
  label: d.label,
  retired: d.retired,
});

const presentContactTag = (t: ContactTagRecord) => ({
  tag_id: t.tagId,
  code: t.code,
  label: t.label,
  retired: t.retired,
  added_at: t.addedAt.toISOString(),
  added_by_origin: t.addedByOrigin,
});

export function registerContactTagRoutes(app: FastifyInstance, pipeline: Pipeline, deps: TagRouteDeps): void {
  const { clock, registry, bus } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): TagCtx => {
    const origin = p.principal.kind === 'membership' ? ('user' as const) : ('integration' as const);
    return {
      tx: p.tx,
      clock,
      registry,
      actor: {
        actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
        actorId: p.principal.id,
        correlationId: req.id,
      },
      origin,
      emit: (tx, e) => bus.emit(tx, { ...e, origin, correlationId: req.id }),
    };
  };

  /** A Contact the caller may see; anything else answers like an unknown one (another tenant's id included). */
  async function visible(p: PipelineContext, id: string, correlationId: string): Promise<ContactRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !grants.has('contacts.view', rec.locationId ?? undefined))
      throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, rec, {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId,
    });
    return rec;
  }

  // The tenant's list of tags -------------------------------------------------------------------------------------

  app.get<{ Querystring: { include_retired?: boolean; include_counts?: boolean } }>(
    '/v1/contact-tags',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            include_retired: { type: 'boolean', default: false },
            include_counts: { type: 'boolean', default: false },
          },
        },
        response: { 200: definitionsSchema },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
        const defs = await listTagDefinitions(p.tx, {
          includeRetired: req.query.include_retired === true,
        });
        if (req.query.include_counts !== true) return { data: defs.map(presentDefinition) };
        // the counts are tenant-wide (the tags screen of whoever manages the tags), never for a reader
        await p.access.require('contacts.manage');
        const counts = await tagContactCounts(p.tx);
        return { data: defs.map((d) => ({ ...presentDefinition(d), contact_count: counts.get(d.id) ?? 0 })) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Body: { code: string; label: string } }>(
    '/v1/contact-tags',
    {
      schema: {
        body: {
          type: 'object',
          required: ['code', 'label'],
          additionalProperties: false,
          properties: {
            code: { type: 'string', minLength: 2, maxLength: 63 },
            label: { type: 'string', minLength: 1, maxLength: MAX_TAG_LABEL },
          },
        },
        response: { 201: definitionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        // configuration is tenant-wide: a tag belongs to the tenant, not to one Location
        await p.access.require('contacts.manage');
        const def = await createTagDefinition(ctxOf(req, p), req.body);
        return { status: 201, body: presentDefinition(def) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.put<{ Params: { id: string }; Body: { label?: string; retired?: boolean } }>(
    '/v1/contact-tags/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', minLength: 1, maxLength: MAX_TAG_LABEL },
            retired: { type: 'boolean' },
          },
        },
        response: { 200: definitionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('contacts.manage');
        const def = await updateTagDefinition(ctxOf(req, p), req.params.id, req.body);
        return { status: 200, body: presentDefinition(def) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  // The tags on one Contact --------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/v1/contacts/:id/tags',
    { schema: { response: { 200: contactTagsSchema } } },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req.params.id, req.id);
        if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        // a merged Contact redirects to the survivor's tags, as the Contact itself does; 404 when it is not visible
        if (rec.status === 'merged') {
          const survivor = rec.mergedInto ? await getContact(p.tx, rec.mergedInto) : undefined;
          const grants = await p.access.grants();
          if (!survivor || !grants.has('contacts.view', survivor.locationId ?? undefined))
            throw new ProblemError('not_found');
          return { mergedInto: survivor.id };
        }
        return { body: { data: (await tagsOfContact(p.tx, rec.id)).map(presentContactTag) } };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/tags`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return reply.header('cache-control', 'no-store').send(result.body);
    },
  );

  /** PUT adds, DELETE removes; both answer the Contact's whole list, and both are idempotent. */
  type TagParams = { Params: { id: string; tag_id: string } };
  const change =
    (op: 'add' | 'remove') => async (req: FastifyRequest<TagParams>, reply: FastifyReply<TagParams>) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const rec = await visible(p, req.params.id, req.id);
        const problem = await inactiveProblem(p.tx, clock, rec);
        if (problem) throw problem;
        await p.access.require('contacts.manage', rec.locationId ?? undefined);
        const c = ctxOf(req, p);
        if (op === 'add') await addContactTag(c, rec.id, req.params.tag_id);
        else await removeContactTag(c, rec.id, req.params.tag_id);
        return {
          status: 200,
          body: { data: (await tagsOfContact(p.tx, rec.id)).map(presentContactTag) },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    };

  app.put<{ Params: { id: string; tag_id: string } }>(
    '/v1/contacts/:id/tags/:tag_id',
    { schema: { response: { 200: contactTagsSchema } } },
    change('add'),
  );

  app.delete<{ Params: { id: string; tag_id: string } }>(
    '/v1/contacts/:id/tags/:tag_id',
    { schema: { response: { 200: contactTagsSchema } } },
    change('remove'),
  );
}
