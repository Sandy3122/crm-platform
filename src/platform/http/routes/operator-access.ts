// Operator access requests (M10-02, PADR-023): the tenant's side. A platform operator asks for time-limited, read-only
// access to ONE tenant through the ops tool (`requestOperatorAccess`, tools/ops/request-operator-access.ts); there is
// no HTTP route for the request. Here the tenant's admin lists the requests and approves, denies or revokes them:
//   GET  /v1/operator-access-requests                      the tenant's requests, newest first
//   POST /v1/operator-access-requests/{id}/approve|deny|revoke
// All four need `operator_access.manage`, checked BEFORE any lookup, so a caller without it gets the same 403 for a
// real, foreign or unknown id. Another tenant's request (row level security), an unknown and a malformed id all
// answer the same 404. Each transition locks the request row first (`select ... for update`) and refuses a request
// that is already decided or has ended with 409 `operator_access_not_open`, so of two simultaneous decisions exactly
// one wins. Approval also needs the approver to hold every Support-template permission tenant-wide (escalation,
// PADR-040; the denial is audited and answered 403). Before that escalation check, approval needs a fresh second factor
// on the calling session (M10-04, PADR-091): else 403 `second_factor_required`, one audit row, nothing else written.
// Responses and audit rows carry ids, codes and times only.
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import type { TenantTx } from '../../db/index.ts';
import { joinOperator, OperatorJoinRefused, removeMembership } from '../../identity/index.ts';
import { identityOfMembership, requireFreshSecondFactor } from '../../identity/second-factor.ts';
import { isUuid } from '../../ids.ts';
import {
  OPERATOR_SUPPORT_PERMISSIONS,
  operatorApprovalDecision,
  type PermissionCatalogue,
  platformPermissions,
} from '../../policy/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const MANAGE = 'operator_access.manage';
const BASE = '/v1/operator-access-requests';
/** the list answers the newest requests up to this many (no pagination yet: a tenant sees a handful a month) */
const LIST_LIMIT = 500;

const COLUMNS = [
  'id',
  'status',
  'reason_code',
  'ticket_code',
  'requested_minutes',
  'membership_id',
  'decided_by',
  'decided_at',
  'expires_at',
  'revoked_at',
  'created_at',
  'requested_location',
] as const;

const TS = { type: ['string', 'null'] } as const;
const requestSchema = {
  type: 'object',
  required: [...COLUMNS, 'operator_issuer', 'operator_subject'],
  properties: {
    id: { type: 'string' },
    operator_issuer: { type: 'string' },
    operator_subject: { type: 'string' },
    status: { type: 'string' },
    reason_code: { type: 'string' },
    ticket_code: { type: 'string' },
    requested_minutes: { type: 'integer' },
    membership_id: { type: ['string', 'null'] },
    decided_by: { type: ['string', 'null'] },
    decided_at: TS,
    expires_at: TS,
    revoked_at: TS,
    created_at: { type: 'string' },
    // M10-03: the operator's SELF-DECLARED location label (unverified); null when none was given
    requested_location: { type: ['string', 'null'] },
  },
} as const;

interface RequestRow {
  id: string;
  status: 'pending' | 'approved' | 'denied' | 'revoked';
  reason_code: string;
  ticket_code: string;
  requested_minutes: number;
  membership_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  requested_location: string | null;
}
/** a request with the operator who asked: the approving admin sees who it is before deciding */
interface RequestView extends RequestRow {
  operator_issuer: string;
  operator_subject: string;
}

const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());
const toApi = (r: RequestView) => ({
  id: r.id,
  operator_issuer: r.operator_issuer,
  operator_subject: r.operator_subject,
  status: r.status,
  reason_code: r.reason_code,
  ticket_code: r.ticket_code,
  requested_minutes: r.requested_minutes,
  membership_id: r.membership_id,
  decided_by: r.decided_by,
  decided_at: iso(r.decided_at),
  expires_at: iso(r.expires_at),
  revoked_at: iso(r.revoked_at),
  created_at: new Date(r.created_at).toISOString(),
  requested_location: r.requested_location,
});

type Verb = 'approve' | 'deny' | 'revoke';
const VERBS: readonly Verb[] = ['approve', 'deny', 'revoke'];
const ACTION: Record<Verb, string> = {
  approve: 'operator_access.approved',
  deny: 'operator_access.denied',
  revoke: 'operator_access.revoked',
};

const notOpen = () => new ProblemError('operator_access_not_open');

/** The tenant's requests with the asking operator's issuer and subject (iam.identity is global: no tenant column). */
const views = (tx: TenantTx) =>
  tx.db
    .selectFrom('iam.operator_access_request as r')
    .innerJoin('iam.identity as i', 'i.id', 'r.requested_by')
    .select([
      'r.id',
      'r.status',
      'r.reason_code',
      'r.ticket_code',
      'r.requested_minutes',
      'r.membership_id',
      'r.decided_by',
      'r.decided_at',
      'r.expires_at',
      'r.revoked_at',
      'r.created_at',
      'r.requested_location',
      'i.issuer as operator_issuer',
      'i.subject as operator_subject',
    ]);

export function registerOperatorAccessRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock; permissions?: PermissionCatalogue },
): void {
  const { pipeline, clock } = deps;
  const catalogue = deps.permissions ?? platformPermissions();

  app.get(
    BASE,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: requestSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async ({ tx, access }) => {
        await access.require(MANAGE);
        const rows = (await views(tx)
          .orderBy('r.created_at', 'desc')
          .orderBy('r.id', 'desc')
          .limit(LIST_LIMIT)
          .execute()) as RequestView[];
        return { data: rows.map(toApi) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  async function decide(p: PipelineContext, verb: Verb, id: string, correlationId: string) {
    const { tx, access, principal } = p;
    await access.require(MANAGE);
    // a decision names the Membership that took it; a service client cannot decide operator access
    if (principal.kind !== 'membership') throw new ProblemError('forbidden');
    if (!isUuid(id)) throw new ProblemError('not_found');
    // the row lock comes before any check of the status: a second decision waits here and then sees the first one
    const cur = (await tx.db
      .selectFrom('iam.operator_access_request')
      .select([...COLUMNS, 'requested_by'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()) as (RequestRow & { requested_by: string }) | undefined;
    if (!cur) throw new ProblemError('not_found');
    const now = clock.now();
    let data: Record<string, string | number | null> = {};

    if (verb === 'approve') {
      if (cur.status !== 'pending') throw notOpen();
      // M10-04 (PADR-091 point 5): the approver proves who they are before what they may grant is weighed. An active
      // second factor AND a verification on THIS session within 10 minutes (a stamp of another session or tenant never
      // counts; no per-tenant switch). Refused by returning, so its one audit row (a reason code only) commits and
      // nothing else is written: the request stays pending.
      const identityId = await identityOfMembership(tx, principal.id);
      const fresh =
        identityId !== null &&
        (await requireFreshSecondFactor(tx, { identityId, sessionId: principal.sessionId, now }));
      if (!fresh) {
        await audit(tx, {
          actorType: principal.kind,
          actorId: principal.id,
          action: 'operator_access.second_factor_required',
          entityType: 'operator_access_request',
          entityId: cur.id,
          correlationId,
          data: { reason_code: 'second_factor_required' },
        });
        return { status: 403, body: problemBody('second_factor_required') as never };
      }
      const decision = await operatorApprovalDecision(
        {
          tx,
          catalogue,
          actor: { kind: 'membership', id: principal.id },
          actorGrants: await access.grants(),
          correlationId,
        },
        OPERATOR_SUPPORT_PERMISSIONS,
      );
      // returned, not thrown: the denial's audit row must commit (nothing else was written)
      if (!decision.ok) return { status: 403, body: problemBody('forbidden') as never };
      const expiresAt = new Date(now.getTime() + cur.requested_minutes * 60_000);
      let membershipId: string;
      try {
        membershipId = await joinOperator(tx, cur.requested_by, expiresAt, now);
      } catch (e) {
        if (e instanceof OperatorJoinRefused) throw new ProblemError('operator_access_conflict');
        throw e;
      }
      await tx.db
        .updateTable('iam.operator_access_request')
        .set({
          status: 'approved',
          membership_id: membershipId,
          decided_by: principal.id,
          decided_at: now,
          expires_at: expiresAt,
        })
        .where('id', '=', cur.id)
        .execute();
      data = { membership_id: membershipId, requested_minutes: cur.requested_minutes };
    } else if (verb === 'deny') {
      if (cur.status !== 'pending') throw notOpen();
      await tx.db
        .updateTable('iam.operator_access_request')
        .set({ status: 'denied', decided_by: principal.id, decided_at: now })
        .where('id', '=', cur.id)
        .execute();
    } else {
      // only access that is still running can be revoked: a pending, denied, revoked or ended request cannot
      const running =
        cur.status === 'approved' &&
        cur.membership_id !== null &&
        cur.expires_at !== null &&
        new Date(cur.expires_at).getTime() > now.getTime();
      if (!running) throw notOpen();
      const membershipId = cur.membership_id as string;
      // ends the Membership and every live session of it at once (end_reason 'revoked'), as a member removal does
      await removeMembership(tx, membershipId, now);
      await tx.db
        .updateTable('iam.operator_access_request')
        .set({ status: 'revoked', revoked_at: now })
        .where('id', '=', cur.id)
        .execute();
      data = { membership_id: membershipId };
    }

    await audit(tx, {
      actorType: principal.kind,
      actorId: principal.id,
      action: ACTION[verb],
      entityType: 'operator_access_request',
      entityId: cur.id,
      correlationId,
      data,
    });
    const after = (await views(tx).where('r.id', '=', cur.id).executeTakeFirstOrThrow()) as RequestView;
    return { status: 200, body: toApi(after) };
  }

  for (const verb of VERBS) {
    app.post<{ Params: { id: string } }>(
      `${BASE}/:id/${verb}`,
      { schema: { response: { 200: requestSchema } } },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, (p) => decide(p, verb, req.params.id, String(req.id)));
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        reply.header('cache-control', 'no-store');
        if (r.status !== 200) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
        return reply.code(200).send(r.body);
      },
    );
  }
}
