// The tenant's IP allow-list settings (M9-09; PADR-017, owner decision 5): GET and POST /v1/security/ip-allowlist and
// DELETE /v1/security/ip-allowlist/{id}, all behind `security.manage`, checked BEFORE any lookup, so a caller without
// it gets the same 403 for a real, foreign or unknown id. The model is `src/platform/security` (M9-07's table, no
// migration); enforcement is the pipeline (M9-08, auth.ts).
// Lock-out guard: a change that would leave the caller's own address (req.ip, the one address the pipeline also
// checks, made trustworthy by trustProxyHops) outside a NON-EMPTY list is refused 409 `ip_lockout`, unless the request
// carries the literal boolean `acknowledge_lockout: true` (DELETE: the query `acknowledge_lockout=true`). An empty
// list is unrestricted, so emptying it never needs the acknowledgement. The list read is the caller's own tenant's
// only (row level security), so another tenant's entries never count.
// Another tenant's entry answers like an unknown one (404). No response, error or audit row carries an address: field
// codes and ids only. The caller's own address is returned to the caller only (`caller_ip`), so the screen can warn.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import { isUuid } from '../../ids.ts';
import type { BoundLogger } from '../../log/index.ts';
import {
  type IpAllowlistEntry,
  type IpAllowlistRow,
  IpAllowlistValidationError,
  insertIpAllowlistEntry,
  ipAllowedBy,
  isInternalAddress,
  listIpAllowlistRows,
  MAX_ENTRIES,
  removeIpAllowlistEntry,
  validateEntry,
} from '../../security/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const MANAGE = 'security.manage';
const BASE = '/v1/security/ip-allowlist';

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;
// no `type`, so the validator cannot coerce 'true', 1 or null into a boolean: only the literal true acknowledges
const BOOL = { enum: [true, false] } as const;

const entrySchema = {
  type: 'object',
  required: ['id', 'cidr', 'label', 'created_at'],
  properties: {
    id: { type: 'string' },
    cidr: { type: 'string' },
    label: { type: ['string', 'null'] },
    created_at: { type: 'string' },
  },
} as const;

interface EntryOut {
  id: string;
  cidr: string;
  label: string | null;
  created_at: string;
}

const toApi = (r: IpAllowlistRow): EntryOut => ({
  id: r.id,
  cidr: r.cidr,
  label: r.label,
  created_at: r.created_at.toISOString(),
});

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A body or query that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

/** The field codes of a refused entry; the message and the codes never carry the address. */
function validated(body: unknown): IpAllowlistEntry {
  try {
    return validateEntry(body);
  } catch (e) {
    if (e instanceof IpAllowlistValidationError) throw new ProblemError('bad_request', { errors: e.errors });
    throw e;
  }
}

/** Refuses a change that leaves the caller outside a non-empty list, unless the caller acknowledged it. */
function guardLockout(
  req: FastifyRequest,
  after: readonly Pick<IpAllowlistEntry, 'cidr'>[],
  acknowledged: boolean,
) {
  if (!acknowledged && !ipAllowedBy(req.ip, after)) throw new ProblemError('ip_lockout');
}

/**
 * Whether req.ip as the caller's address points at a wrong proxy-hop count: an internal address behind trusted
 * balancers (hops too low), or in production at all (hops 0 behind the real balancer makes req.ip its private address
 * for every caller). A plain internal address outside production with hops 0 is a developer machine: no warning.
 */
export function callerIpLooksMisconfigured(ip: string, trustProxyHops: number, production: boolean): boolean {
  return (trustProxyHops > 0 || production) && isInternalAddress(ip);
}

const auditChange = (p: PipelineContext, req: FastifyRequest, action: string, id: string, size: number) =>
  audit(p.tx, {
    actorType: p.principal.kind,
    actorId: p.principal.id,
    action,
    entityType: 'ip_allowlist_entry',
    entityId: id,
    correlationId: String(req.id),
    data: { entries_after: size },
  });

export function registerIpAllowlistRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock; log: BoundLogger; trustProxyHops: number; production: boolean },
): void {
  const { pipeline, clock, log, trustProxyHops, production } = deps;

  app.get(
    BASE,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data', 'caller_ip'],
            properties: { data: { type: 'array', items: entrySchema }, caller_ip: { type: 'string' } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(MANAGE);
        // behind trusted balancers (and always in production) req.ip must be a public address; a private or loopback
        // one means the hop count (CRM_HTTP_TRUST_PROXY_HOPS) is too low, 0 included, and req.ip is a balancer: the
        // screen would offer that as "your address". A warning for operations, without the address; the response is
        // unchanged.
        if (callerIpLooksMisconfigured(req.ip, trustProxyHops, production))
          log.warn('security.caller_ip_internal', { route: BASE, reason_code: 'check_trust_proxy_hops' });
        return { data: (await listIpAllowlistRows(p.tx.db)).map(toApi), caller_ip: req.ip };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Body: { cidr: string; label?: string | null; acknowledge_lockout?: boolean } }>(
    BASE,
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['cidr'],
          additionalProperties: NOTHING,
          // cidr: any string; the security module gives the field codes (`invalid`, `host_bits_set`)
          properties: {
            cidr: { type: 'string' },
            label: { type: ['string', 'null'] },
            acknowledge_lockout: BOOL,
          },
        },
        response: { 201: entrySchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        const entry = validated({ cidr: req.body.cidr, label: req.body.label });
        const rows = await listIpAllowlistRows(p.tx.db);
        if (rows.some((x) => x.cidr === entry.cidr)) bad('cidr', 'duplicate');
        if (rows.length >= MAX_ENTRIES) bad('cidr', 'too_many_entries');
        guardLockout(req, [...rows, entry], req.body.acknowledge_lockout === true);
        const row = await insertIpAllowlistEntry(p.tx.db, entry, clock);
        if (!row) return bad('cidr', 'duplicate'); // a concurrent add of the same block won
        await auditChange(p, req, 'security.ip_allowlist.added', row.id, rows.length + 1);
        return { status: 201, body: toApi(row) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { acknowledge_lockout?: 'true' | 'false' } }>(
    `${BASE}/:id`,
    {
      attachValidation: true,
      schema: {
        querystring: {
          type: 'object',
          properties: { acknowledge_lockout: { type: 'string', enum: ['true', 'false'] } },
        },
        response: { 204: { type: 'null' } },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        // row level security hides another tenant's entry: it answers exactly like an unknown or malformed id
        const rows = isUuid(req.params.id) ? await listIpAllowlistRows(p.tx.db) : [];
        if (!rows.some((x) => x.id === req.params.id)) throw new ProblemError('not_found');
        const after = rows.filter((x) => x.id !== req.params.id);
        guardLockout(req, after, req.query.acknowledge_lockout === 'true');
        if (!(await removeIpAllowlistEntry(p.tx.db, req.params.id))) throw new ProblemError('not_found');
        await auditChange(p, req, 'security.ip_allowlist.removed', req.params.id, after.length);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
