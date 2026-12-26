// The operator console's Close account and Restore or move (M17-10, PADR-031, PADR-100), contract api/ops-openapi.yaml (tag
// Close and move). Owner only, with a reason, a ticket and the authenticator code within 10 minutes (the permission point);
// every step is logged ('attempted', then the result; a dry run 'preview').
//  * Close account: the five steps of tools/ops/offboard-tenant.ts (src/platform/tenancy/offboarding.ts), each refused until
//    the one before is recorded. Step 4 is the business admin's own confirmation: the SHA-256 of the export's manifest that
//    the admin computed and sent us; the panel only passes it on, so the business's confirmation is never skipped. The
//    sign-ins nobody else uses are removed by the command's `identities` (the API never holds crm_identity_remover, M12-09):
//    the answer names it.
//  * Moves: export-for-move and cancel-move of tools/ops/restore-tenant.ts (their own dry runs are the previews). The loads
//    (restore, move) and the outside steps stay commands: a load holds the whole export in memory, which the API process
//    serving every business must not do; the console shows where a business stands and the command to run.
import { isUuid } from '../../ids.ts';
import type { OpsActionPorts } from '../../ops/action-ports.ts';
import { recordOpsPreview, runBusinessSteps } from '../../ops/index.ts';
import { cancelMove, exportForMove, RestoreRefused } from '../../restore/index.ts';
import { moveMarkOf } from '../../tenancy/moved-out.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  notInConfirmedExport,
  OffboardingRefused,
  offboardingStatus,
  requestOffboarding,
} from '../../tenancy/offboarding.ts';
import { requireBusiness } from './plan-routes.ts';
import { businessIdOf, OpsRefused } from './refusal.ts';
import { OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

export const CLOSE_STEPS = ['request', 'freeze', 'export', 'confirm', 'delete'] as const;
type CloseStep = (typeof CLOSE_STEPS)[number];
export const MOVE_STEPS = ['export_for_move', 'cancel_move'] as const;
type MoveStep = (typeof MOVE_STEPS)[number];

const reasonTicket = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 21 },
} as const;
const idParams = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: { type: 'string', maxLength: 64 } },
} as const;
const closeParams = {
  type: 'object',
  required: ['businessId', 'step'],
  properties: {
    businessId: { type: 'string', maxLength: 64 },
    step: { type: 'string', enum: [...CLOSE_STEPS] },
  },
} as const;
const closeFields = {
  adminMembershipId: { type: 'string', format: 'uuid' },
  sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
  acceptNotExported: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
  },
} as const;
const moveParams = {
  type: 'object',
  required: ['step'],
  properties: { step: { type: 'string', enum: [...MOVE_STEPS] } },
} as const;
const moveFields = {
  fromBusinessId: { type: 'string', format: 'uuid' },
  toBusinessId: { type: 'string', format: 'uuid' },
  adminMembershipId: { type: 'string', format: 'uuid' },
  acceptWaiting: { type: 'boolean' },
} as const;

interface CloseBody {
  adminMembershipId?: string;
  sha256?: string;
  acceptNotExported?: string[];
  reason?: string;
  ticket?: string;
}
interface MoveBody {
  fromBusinessId: string;
  toBusinessId?: string;
  adminMembershipId?: string;
  acceptWaiting?: boolean;
  reason?: string;
  ticket?: string;
}

const unavailable = (): never => {
  throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
};

function refusalAnswer(e: unknown): never {
  if (e instanceof OffboardingRefused) throw new OpsRefused(e.code);
  if (e instanceof RestoreRefused) throw new OpsRefused(e.code);
  throw e;
}

const required = (field: string): never => {
  throw new OpsProblem('validation_failed', { errors: [{ field, code: 'required' }] });
};

/** Which step the recorded state allows next (for the panel; the step functions decide again). */
function nextStep(
  s: { state: string; step: number | null; waitUntil: Date | null },
  now: Date,
): CloseStep | null {
  if (s.state === 'deleted') return null;
  if (s.step === null) return 'request';
  if (s.step === 1) return 'freeze';
  if (s.step === 2) return 'export';
  if (s.step === 3) return 'confirm';
  if (s.step === 4) return s.waitUntil && s.waitUntil <= now ? 'delete' : null;
  return s.step === 5 ? 'delete' : null;
}

export function opsCloseRoutes(ports: OpsActionPorts | undefined): OpsRoutes {
  return (router: OpsRouter) => {
    const { db, clock } = router.deps;

    /** Where the business stands: its offboarding step, its export and wait, and any move it is part of. Codes and ids. */
    const standing = async (businessId: string) => {
      const s = await offboardingStatus(db, businessId);
      if (!s) throw new OpsProblem('not_found');
      const mark = await moveMarkOf(db, businessId);
      const notExported =
        s.state === 'offboarding'
          ? (await notInConfirmedExport(db, businessId)).map((c) => ({ code: c.code }))
          : [];
      return {
        state: s.state,
        mode: s.mode,
        step: s.step,
        nextStep: nextStep(s, clock.now()),
        exportId: s.exportId,
        receiptConfirmed: s.receiptSha256 !== null,
        waitUntil: s.waitUntil?.toISOString() ?? null,
        deletedAt: s.deletedAt?.toISOString() ?? null,
        movedTo: s.movedTo,
        moveSource: mark?.moveSource ?? null,
        moveLoaded: mark?.moveLoadedAt != null,
        notExported,
      };
    };

    router.route<never>(
      'GET',
      '/businesses/:businessId/close',
      'owner.preview',
      { schema: { params: idParams } },
      async (req, reply) => {
        const businessId = businessIdOf(req.params, isUuid);
        return reply.send(await standing(businessId));
      },
    );

    router.route<CloseBody>(
      'POST',
      '/businesses/:businessId/close/:step/preview',
      'owner.preview',
      {
        schema: {
          params: closeParams,
          body: { type: 'object', additionalProperties: false, properties: {} },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params, isUuid);
        const step = (req.params as { step: CloseStep }).step;
        const now = await standing(businessId);
        const inOrder = now.nextStep === step;
        await recordOpsPreview(
          db,
          clock,
          ctx.actor,
          { action: `business.close.${step}`, businessId },
          inOrder ? null : 'out_of_order',
        );
        return reply.send({ step, inOrder, standing: now });
      },
    );

    router.route<CloseBody>(
      'POST',
      '/businesses/:businessId/close/:step',
      'business.close',
      {
        schema: {
          params: closeParams,
          body: {
            type: 'object',
            required: ['reason', 'ticket'],
            additionalProperties: false,
            properties: { ...closeFields, ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        if (!ports) return unavailable();
        const businessId = businessIdOf(req.params, isUuid);
        const step = (req.params as { step: CloseStep }).step;
        const b = req.body;
        if (step === 'export' && !b.adminMembershipId) required('adminMembershipId');
        if (step === 'confirm' && !b.sha256) required('sha256');
        await requireBusiness(db, businessId);
        const actor = {
          tenantId: businessId,
          operator: ctx.principal.operatorId,
          ticket: ctx.ticket ?? '',
          clock,
        };
        const result = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          { action: `business.close.${step}`, businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
          async (): Promise<Record<string, unknown>> => {
            try {
              if (step === 'request') {
                const r = await requestOffboarding(db, actor);
                return { step: 1, repeated: r.repeated };
              }
              if (step === 'freeze') {
                const r = await freezeTenant(db, actor);
                return {
                  step: 2,
                  serviceClientsDisabled: r.serviceClientsDisabled,
                  sessionsEnded: r.sessionsEnded,
                };
              }
              if (step === 'export') {
                const r = await exportForOffboarding(db, {
                  ...actor,
                  adminMembershipId: b.adminMembershipId as string,
                  registry: ports.registry,
                  permissions: ports.permissions,
                  files: ports.files,
                });
                return { step: 3, exportId: r.exportId, repeated: r.repeated };
              }
              if (step === 'confirm') {
                // the business admin's own confirmation: the checksum they computed and sent (never made up here)
                const r = await confirmReceipt(db, {
                  ...actor,
                  sha256: b.sha256 as string,
                  files: ports.files,
                });
                return { step: 4, waitUntil: r.waitUntil.toISOString(), repeated: r.repeated };
              }
              const r = await deleteTenant(db, {
                ...actor,
                acceptNotExported: b.acceptNotExported ?? [],
                files: ports.files,
                secrets: ports.secrets,
                outside: ports.outside(),
              });
              return {
                step: 5,
                alreadyDeleted: r.alreadyDeleted,
                outside: r.outside,
                files: r.files,
                tables: r.tables,
                rows: r.rows,
                secretsWithoutRow: r.secretsWithoutRow,
                // removed by the command only (its own database role): `npm run ops:offboard-tenant -- identities`
                identitiesPending: r.identitiesPending,
              };
            } catch (e) {
              return refusalAnswer(e);
            }
          },
        );
        return reply.send(result);
      },
    );

    const moveBody = (withReason: boolean) => ({
      type: 'object',
      required: withReason ? ['fromBusinessId', 'reason', 'ticket'] : ['fromBusinessId'],
      additionalProperties: false,
      properties: { ...moveFields, ...(withReason ? reasonTicket : {}) },
    });

    /** export-for-move and cancel-move, with their own dry run (confirm false) as the preview */
    const runMove = async (
      step: MoveStep,
      b: MoveBody,
      operator: string,
      ticket: string,
      confirm: boolean,
    ) => {
      if (!ports) return unavailable();
      const from = b.fromBusinessId.toLowerCase();
      await requireBusiness(db, from);
      try {
        if (step === 'export_for_move') {
          if (!b.adminMembershipId) return required('adminMembershipId');
          const r = await exportForMove(
            { db, clock, registry: ports.registry, files: ports.files, permissions: ports.permissions },
            { tenantId: from, membershipId: b.adminMembershipId, operator, ticket, confirm },
          );
          return {
            step,
            dryRun: r.dryRun,
            exportId: r.exportId,
            state: r.state,
            errorCode: r.errorCode,
            damaged: r.damaged,
            requested: r.requested,
            workInFlight: r.workInFlight,
          };
        }
        if (!b.toBusinessId) return required('toBusinessId');
        const to = b.toBusinessId.toLowerCase();
        await requireBusiness(db, to);
        const r = await cancelMove(
          { db, clock },
          {
            fromTenantId: from,
            toTenantId: to,
            confirm,
            operator,
            ticket,
            acceptWaiting: b.acceptWaiting === true,
          },
        );
        return {
          step,
          dryRun: r.dryRun,
          repeated: r.repeated,
          releaseStarted: r.releaseStarted,
          bookings: r.bookings,
          entriesLeft: r.entriesLeft.length,
        };
      } catch (e) {
        return refusalAnswer(e);
      }
    };

    router.route<MoveBody>(
      'POST',
      '/moves/:step/preview',
      'owner.preview',
      { schema: { params: moveParams, body: moveBody(false) } },
      async (req, reply, ctx) => {
        const step = (req.params as { step: MoveStep }).step;
        const meta = { action: `business.move.${step}`, businessId: req.body.fromBusinessId.toLowerCase() };
        try {
          // the dry run stores nothing, so the ticket is a placeholder the functions only check the shape of
          const r = await runMove(step, req.body, ctx.principal.operatorId, 'OPS-0', false);
          await recordOpsPreview(db, clock, ctx.actor, meta);
          return reply.send(r);
        } catch (e) {
          if (e instanceof OpsRefused) await recordOpsPreview(db, clock, ctx.actor, meta, e.why);
          throw e;
        }
      },
    );

    router.route<MoveBody>(
      'POST',
      '/moves/:step',
      'business.move_connections',
      { schema: { params: moveParams, body: moveBody(true) } },
      async (req, reply, ctx) => {
        const step = (req.params as { step: MoveStep }).step;
        const r = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          {
            action: `business.move.${step}`,
            businessId: req.body.fromBusinessId.toLowerCase(),
            reasonCode: ctx.reason,
            ticket: ctx.ticket,
          },
          () => runMove(step, req.body, ctx.principal.operatorId, ctx.ticket ?? '', true),
        );
        return reply.send(r);
      },
    );
  };
}
