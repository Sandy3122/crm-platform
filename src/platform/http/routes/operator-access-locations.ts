// The tenant's "allowed operator access locations" settings (M10-03, PADR-023): GET and POST
// /v1/operator-access-locations and DELETE /v1/operator-access-locations/{id}, all behind `operator_access.manage`
// (the permission of the thing it restricts), checked BEFORE any lookup, so a caller without it gets the same 403 for a
// real, foreign or unknown id. The model is `src/platform/security/operator-access-location.ts`; the check itself runs
// in `requestOperatorAccess` (identity), which has no HTTP route.
// A label is what an operator SELF-DECLARES when asking for access: an unverified policy label, not a network control.
// There is no lock-out rule (unlike the IP allow-list): the list never applies to the caller of these routes.
// Another tenant's entry answers like an unknown one (404). Responses, errors and audit rows carry field codes and ids
// only; a refused label is never echoed.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import { isUuid } from '../../ids.ts';
import {
  insertOperatorAccessLocation,
  listOperatorAccessLocationRows,
  MAX_OPERATOR_ACCESS_LOCATIONS,
  type OperatorAccessLocationEntry,
  type OperatorAccessLocationRow,
  OperatorAccessLocationValidationError,
  removeOperatorAccessLocation,
  validateOperatorAccessLocation,
} from '../../security/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const MANAGE = 'operator_access.manage';
const BASE = '/v1/operator-access-locations';

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;

const entrySchema = {
  type: 'object',
  required: ['id', 'label', 'created_at'],
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    created_at: { type: 'string' },
  },
} as const;

const toApi = (r: OperatorAccessLocationRow) => ({
  id: r.id,
  label: r.label,
  created_at: r.created_at.toISOString(),
});

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

/** The field codes of a refused entry; the message and the codes never carry the label. */
function validated(body: unknown): OperatorAccessLocationEntry {
  try {
    return validateOperatorAccessLocation(body);
  } catch (e) {
    if (e instanceof OperatorAccessLocationValidationError)
      throw new ProblemError('bad_request', { errors: e.errors });
    throw e;
  }
}

const auditChange = (p: PipelineContext, req: FastifyRequest, action: string, id: string, size: number) =>
  audit(p.tx, {
    actorType: p.principal.kind,
    actorId: p.principal.id,
    action,
    entityType: 'operator_access_location',
    entityId: id,
    correlationId: String(req.id),
    data: { entries_after: size },
  });

export function registerOperatorAccessLocationRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock },
): void {
  const { pipeline, clock } = deps;

  app.get(
    BASE,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: entrySchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(MANAGE);
        return { data: (await listOperatorAccessLocationRows(p.tx.db)).map(toApi) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Body: { label: string } }>(
    BASE,
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['label'],
          additionalProperties: NOTHING,
          // label: any string; the security module gives the field code
          properties: { label: { type: 'string' } },
        },
        response: { 201: entrySchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        const entry = validated({ label: req.body.label });
        const rows = await listOperatorAccessLocationRows(p.tx.db);
        if (rows.some((x) => x.label === entry.label)) bad('label', 'duplicate');
        if (rows.length >= MAX_OPERATOR_ACCESS_LOCATIONS) bad('label', 'too_many_entries');
        const row = await insertOperatorAccessLocation(p.tx.db, entry, clock);
        if (!row) return bad('label', 'duplicate'); // a concurrent add of the same label won
        await auditChange(p, req, 'operator_access.location_added', row.id, rows.length + 1);
        return { status: 201, body: toApi(row) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        // row level security hides another tenant's entry: it answers exactly like an unknown or malformed id
        const rows = isUuid(req.params.id) ? await listOperatorAccessLocationRows(p.tx.db) : [];
        if (!rows.some((x) => x.id === req.params.id)) throw new ProblemError('not_found');
        if (!(await removeOperatorAccessLocation(p.tx.db, req.params.id)))
          throw new ProblemError('not_found');
        await auditChange(p, req, 'operator_access.location_removed', req.params.id, rows.length - 1);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
