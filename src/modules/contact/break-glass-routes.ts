// Break-glass routes (M2-09; PADR-007, 033, 040): open ONE Contact the caller does not otherwise see, with a reason, for a
// short time; list the caller's live grants; end one early. The table and the alert are the platform's
// (src/platform/policy/break-glass.ts); this file decides which Contact may be opened and writes the audit rows.
//  - `break_glass.use` is required, in any scope (`holdsBreakGlass`, owner decision 2026-12-21, M10-21: a Doctor is
//    usually given the role at the treating-doctor or a Location scope; a permission nobody holds unless it was given
//    by someone who holds it, the escalation rule) and so is `contacts.view` in some scope: a person who may not use Contacts at all cannot open one.
//  - the Contact must exist in the caller's tenant and be an active one the caller may know about: unknown, malformed,
//    another tenant's, merged-away, erased, and held-without-retention_hold.view all answer the same 404.
//  - a Contact the caller can already see (Location, tenant or treating scope), or already holds an open grant for,
//    answers 200 `created: false` and writes nothing.
//  - reason_code and note are required (400); the note is staff free text, stored in the grant only, never in an answer,
//    the idempotency store, the audit trail, the change feed or a log line. minutes: 1 to 240, default 60.
//  - one audit row `break_glass.granted` (ids, the reason code and the end time) and an alert, after the commit.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  activeBreakGlassGrant,
  BREAK_GLASS_DEFAULT_MINUTES,
  BREAK_GLASS_MAX_MINUTES,
  BREAK_GLASS_NOTE_MAX,
  BREAK_GLASS_REASONS,
  type BreakGlassAlert,
  type BreakGlassGrantRow,
  type BreakGlassReason,
  createBreakGlassGrant,
  getBreakGlassGrant,
  holdsBreakGlass,
  listActiveBreakGlassGrants,
  revokeBreakGlassGrant,
} from '../../platform/policy/index.ts';
import { getContact } from './commands.ts';
import { ordinaryReach } from './reach.ts';
import { heldVisibleTo } from './retention.ts';

const NOTHING = { not: {} } as const;
const grantSchema = {
  type: 'object',
  required: ['id', 'contact_id', 'reason_code', 'expires_at'],
  properties: {
    id: { type: 'string' },
    contact_id: { type: 'string' },
    reason_code: { type: 'string' },
    expires_at: { type: 'string' },
  },
} as const;
const resultSchema = {
  type: 'object',
  required: ['created', 'grant'],
  properties: { created: { type: 'boolean' }, grant: { anyOf: [grantSchema, { type: 'null' }] } },
} as const;

const present = (g: BreakGlassGrantRow) => ({
  id: g.id,
  contact_id: g.contactId,
  reason_code: g.reasonCode,
  expires_at: g.expiresAt.toISOString(),
});

type OpenResult = { created: boolean; grant: ReturnType<typeof present> | null };

export interface BreakGlassRouteDeps {
  clock: Clock;
  alert?: BreakGlassAlert;
}

export function registerBreakGlassRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: BreakGlassRouteDeps,
): void {
  const { clock, alert } = deps;
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const reply = (rep: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) rep.header('idempotent-replayed', 'true');
    return rep.code(r.status).header('cache-control', 'no-store').send(r.body);
  };
  /** Only a staff Membership can hold a grant (a service client has no Membership). */
  const memberOf = (p: PipelineContext): string => {
    if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
    return p.principal.id;
  };
  const invalid = (err: Error & { validation?: { instancePath: string; keyword: string }[] }) =>
    new ProblemError('bad_request', {
      errors: (err.validation ?? []).map((v) => ({
        field: v.instancePath.replace(/^\//, '') || 'request',
        code: v.keyword,
      })),
    });

  app.get(
    '/v1/break-glass',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: grantSchema } },
          },
        },
      },
    },
    async (req, rep) => {
      const body = await pipeline.run(req, async (p) => {
        if (!holdsBreakGlass(await p.access.grants())) throw new ProblemError('forbidden');
        const rows = await listActiveBreakGlassGrants(p.tx, memberOf(p), clock.now());
        return { data: rows.map(present) };
      });
      return rep.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Body: { contact_id: string; reason_code: BreakGlassReason; note: string; minutes?: number };
  }>(
    '/v1/break-glass',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['contact_id', 'reason_code', 'note'],
          additionalProperties: NOTHING,
          properties: {
            contact_id: { type: 'string', minLength: 1, maxLength: 64 },
            reason_code: { type: 'string', enum: [...BREAK_GLASS_REASONS] },
            note: { type: 'string', minLength: 1, maxLength: BREAK_GLASS_NOTE_MAX },
            minutes: { type: 'integer', minimum: 1, maximum: BREAK_GLASS_MAX_MINUTES },
          },
        },
        response: { 200: resultSchema, 201: resultSchema },
      },
    },
    async (req, rep) => {
      let tenantOf = '';
      const r = await pipeline.runWrite<OpenResult>(req, async (p) => {
        tenantOf = p.tx.tenantId;
        // the right first (the same 403 whatever the body), then the body
        const grants = await p.access.grants();
        if (!holdsBreakGlass(grants)) throw new ProblemError('forbidden');
        if (!grants.hasAny('contacts.view') && !grants.hasTreating('contacts.view'))
          throw new ProblemError('forbidden');
        const membershipId = memberOf(p);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        if (b.note.trim().length === 0)
          throw new ProblemError('bad_request', { errors: [{ field: 'note', code: 'required' }] });
        const rec = isUuid(b.contact_id) ? await getContact(p.tx, b.contact_id) : undefined;
        // unknown, another tenant's (row level security), merged, erased and a held one the caller may not see: one 404
        if (!rec || rec.status !== 'active' || !(await heldVisibleTo(p.tx, grants, rec))) return notFound();
        const reach = await ordinaryReach(p.tx, clock, grants, p.principal, rec);
        if (reach.byScope || reach.treated) return { status: 200, body: { created: false, grant: null } };
        const open = await activeBreakGlassGrant(p.tx, membershipId, rec.id, clock.now());
        if (open) return { status: 200, body: { created: false, grant: present(open) } };
        const grant = await createBreakGlassGrant(p.tx, clock, {
          membershipId,
          contactId: rec.id,
          reasonCode: b.reason_code,
          note: b.note,
          minutes: b.minutes ?? BREAK_GLASS_DEFAULT_MINUTES,
        });
        await audit(p.tx, {
          actorType: 'membership',
          actorId: membershipId,
          action: 'break_glass.granted',
          entityType: 'contact',
          entityId: rec.id,
          correlationId: String(req.id),
          data: {
            grant_id: grant.id,
            reason_code: grant.reasonCode,
            expires_at: grant.expiresAt.toISOString(),
          },
        });
        return { status: 201, body: { created: true, grant: present(grant) } };
      });
      // after the commit; a replay of the same Idempotency-Key opens nothing and alerts nothing
      const body = r.body as {
        created: boolean;
        grant: { id: string; reason_code: BreakGlassReason } | null;
      };
      if (!r.replayed && r.status === 201 && body.grant)
        alert?.granted({
          grantId: body.grant.id,
          reasonCode: body.grant.reason_code,
          tenantId: tenantOf,
          correlationId: String(req.id),
        });
      return reply(rep, r);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/break-glass/:id/revoke',
    { schema: { response: { 200: grantSchema } } },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const grant = isUuid(req.params.id) ? await getBreakGlassGrant(p.tx, req.params.id) : undefined;
        if (!grant) return notFound();
        const mine = p.principal.kind === 'membership' && grant.membershipId === p.principal.id;
        // anyone else is told nothing: the same 404 as an unknown id
        if (!mine && !(await p.access.can('roles.manage'))) return notFound();
        if (await revokeBreakGlassGrant(p.tx, grant.id, clock))
          await audit(p.tx, {
            actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
            actorId: p.principal.id,
            action: 'break_glass.revoked',
            entityType: 'contact',
            entityId: grant.contactId,
            correlationId: String(req.id),
            data: { grant_id: grant.id },
          });
        return { status: 200, body: present(grant) };
      });
      return reply(rep, r);
    },
  );
}
