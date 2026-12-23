// Contact merge API (M1-07; PADR-013, 029): propose, read, confirm, cancel. Both Contacts must be visible to the
// caller and in their `contacts.manage` scope; otherwise the merge answers like an unknown one (404). A merged
// Contact answers 409 `record_merged`, an erased one 410 `record_erased`. Writes return ids and versions only.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  type ContactCtx,
  type ContactRecord,
  erasedProblem,
  getContact,
  inactiveProblem,
} from './commands.ts';
import {
  cancelMerge,
  confirmMerge,
  getMergeRequest,
  type MergeMover,
  type MergeRequest,
  MergeTargetInactive,
  proposeMerge,
} from './merge.ts';
import { assertHeldVisible } from './retention.ts';

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const mergeSchema = {
  type: 'object',
  required: ['id', 'loser_id', 'survivor_id', 'status', 'proposed_at', 'decided_at', 'moved', 'version'],
  properties: {
    id: { type: 'string' },
    loser_id: { type: 'string' },
    survivor_id: { type: 'string' },
    status: { type: 'string' },
    proposed_at: { type: 'string' },
    decided_at: { type: ['string', 'null'] },
    moved: { type: ['object', 'null'], additionalProperties: { type: 'integer' } },
    version: { type: 'integer' },
  },
} as const;

export interface MergeRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** the other modules' parts of a merge (Inquiries, notes ...), joined at the composition root */
  mergeMovers?: MergeMover[];
}

export function registerMergeRoutes(app: FastifyInstance, pipeline: Pipeline, deps: MergeRouteDeps): void {
  const { clock, registry } = deps;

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

  /** A Contact the caller may see; anything else answers like an unknown one. */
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

  /**
   * The merge request, when the caller may see both of its Contacts; `manage` also needs `contacts.manage` on both.
   * Visibility of both is checked before any permission, so a 403 never tells that a hidden request exists.
   */
  async function request(
    p: PipelineContext,
    id: string,
    manage: boolean,
    correlationId: string,
  ): Promise<{ m: MergeRequest; canManage: boolean }> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const m = await getMergeRequest(p.tx, id);
    if (!m) throw new ProblemError('not_found');
    const recs = [await visible(p, m.loserId, correlationId), await visible(p, m.survivorId, correlationId)];
    // once the ledger has let go of an erased side, the request that names it answers like an unknown one too
    for (const rec of recs)
      if (rec.status === 'erased') {
        const problem = await erasedProblem(p.tx, clock, rec.id);
        if (problem.code === 'not_found') throw problem;
      }
    if (manage)
      for (const rec of recs) await p.access.require('contacts.manage', rec.locationId ?? undefined);
    const canManage = recs.every((rec) => grants.has('contacts.manage', rec.locationId ?? undefined));
    return { m, canManage };
  }

  /** the counts of what moved (relationships, consent) are shown only to those who may manage both Contacts */
  const present = (m: MergeRequest, canManage: boolean) => ({
    id: m.id,
    loser_id: m.loserId,
    survivor_id: m.survivorId,
    status: m.status,
    proposed_at: m.proposedAt.toISOString(),
    decided_at: m.decidedAt ? m.decidedAt.toISOString() : null,
    moved: canManage ? m.moved : null,
    version: m.version,
  });

  app.post<{ Body: { loser_id: string; survivor_id: string } }>(
    '/v1/contact-merges',
    {
      schema: {
        body: {
          type: 'object',
          required: ['loser_id', 'survivor_id'],
          additionalProperties: false,
          properties: {
            loser_id: { type: 'string', maxLength: 200 },
            survivor_id: { type: 'string', maxLength: 200 },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const loser = await visible(p, req.body.loser_id, req.id);
        const survivor = await visible(p, req.body.survivor_id, req.id);
        // before the permission: a 403 for an erased Contact would tell that the id was once a real person
        for (const rec of [loser, survivor])
          if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        for (const rec of [loser, survivor])
          await p.access.require('contacts.manage', rec.locationId ?? undefined);
        for (const rec of [loser, survivor]) {
          const problem = await inactiveProblem(p.tx, clock, rec);
          if (problem) throw problem;
        }
        const m = await proposeMerge(ctxOf(req, p), { loserId: loser.id, survivorId: survivor.id });
        return { status: 201, body: { id: m.id, version: m.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/contact-merges/${r.body.id}`).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/contact-merges/:id',
    { schema: { response: { 200: mergeSchema } } },
    async (req) =>
      pipeline.run(req, async (p) => {
        const { m, canManage } = await request(p, req.params.id, false, req.id);
        return present(m, canManage);
      }),
  );

  for (const action of ['confirm', 'cancel'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/contact-merges/:id/${action}`,
      { schema: { response: { 200: writtenSchema } } },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          const { m } = await request(p, req.params.id, true, req.id);
          const c = ctxOf(req, p);
          try {
            const done =
              action === 'confirm'
                ? await confirmMerge(c, m.id, deps.mergeMovers ? { movers: deps.mergeMovers } : {})
                : await cancelMerge(c, m.id);
            return { status: 200, body: { id: done.id, version: done.version } };
          } catch (e) {
            if (e instanceof MergeTargetInactive) throw (await inactiveProblem(p.tx, clock, e.contact)) ?? e;
            throw e;
          }
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).send(r.body);
      },
    );
  }
}
