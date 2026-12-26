// M17-15 (PADR-102 points 6-8): People. Find a staff user of any business by their exact sign-in address and help them:
// reset their second factor (the command's own function, resetSecondFactor), sign them out everywhere, block or unblock
// their sign-in. Owner and support, a reason and a ticket every time (src/platform/ops/policy.ts), and every lookup and
// action in our activity log (an 'attempted' row first: the work runs in each business's own transaction). The address
// travels only in a POST body: never in the URL, never in the log, never in an answer; actions name the person by id.
import { resetSecondFactor, SecondFactorResetRefused } from '../../identity/second-factor.ts';
import {
  type BusinessFailed,
  findStaffUser,
  isStaffUser,
  lookupWaitSeconds,
  noticeSecondFactorReset,
  type OpsActionMeta,
  runAcrossBusinesses,
  StaffActionIncomplete,
  type StaffActionInput,
  StaffRefused,
  setStaffSignInBlocked,
  signOutStaffEverywhere,
  staffUserView,
} from '../../ops/index.ts';
import {
  type OpsContext,
  OpsProblem,
  type OpsProblemCode,
  type OpsProblemExtra,
  type OpsRouter,
} from './router.ts';

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const reasonTicket = {
  reason: { type: 'string', minLength: 1, maxLength: 64 },
  ticket: { type: 'string', minLength: 1, maxLength: 21 },
} as const;
const actionBody = {
  type: 'object',
  required: ['reason', 'ticket'],
  additionalProperties: false,
  properties: reasonTicket,
} as const;
const idParams = {
  type: 'object',
  required: ['staffUserId'],
  properties: { staffUserId: { type: 'string', pattern: UUID } },
} as const;

/** A problem whose activity-log code is more precise than its answer code (e.g. 422 logged as exact_email_required). */
export function refusal(code: OpsProblemCode, logCode: string, extra?: OpsProblemExtra): OpsProblem {
  const p = new OpsProblem(code, extra);
  Object.defineProperty(p, 'refusalCode', { value: logCode });
  return p;
}

/** The domain refusals of src/platform/ops/staff.ts as ops problems (thrown inside the logged work, so logged as refused). */
function asProblem(e: unknown): unknown {
  if (e instanceof StaffRefused)
    return e.refusalCode === 'not_found'
      ? new OpsProblem('not_found')
      : refusal('validation_failed', 'exact_email_required', {
          errors: [{ field: 'email', code: 'exact_email_required' }],
        });
  // some businesses were not reached: not complete, and safe to run again (logged as failed)
  if (e instanceof StaffActionIncomplete) return new OpsProblem('unavailable', { retryAfterSeconds: 1 });
  if (e instanceof SecondFactorResetRefused) return refusal('conflict', 'reset_refused');
  return e;
}

const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw asProblem(e);
  }
};

export function opsPeopleRoutes(router: OpsRouter): void {
  const { deps } = router;
  const { db, clock } = deps;

  const meta = (ctx: OpsContext, action: string): OpsActionMeta => ({
    action,
    reasonCode: ctx.reason,
    ticket: ctx.ticket,
  });
  const input = (ctx: OpsContext, identityId: string): StaffActionInput => ({
    identityId,
    operatorIdentityId: ctx.principal.identityId,
    // the permission point required both (policy: reason and ticket) before the handler runs
    ticket: ctx.ticket ?? '',
    reason: ctx.reason ?? '',
    now: clock.now(),
    correlationId: ctx.actor.correlationId ?? '',
  });
  // one business not reached during an action: its id and an error code in the one logger (the action answers 503 and
  // can be run again); never the person or an address
  const businessFailed =
    (action: string): BusinessFailed =>
    (businessId, errorCode) =>
      deps.log.warn('ops.staff_business_failed', {
        ref_type: 'business',
        ref_id: businessId,
        error_code: errorCode,
        reason_code: action,
      });
  const viewOf = async (identityId: string) => {
    const view = await staffUserView(db, identityId, clock.now());
    if (!view) throw new OpsProblem('not_found');
    return view;
  };

  router.route<{ email: string; reason: string; ticket: string }>(
    'POST',
    '/staff-users/lookup',
    'staff.read',
    {
      schema: {
        body: {
          type: 'object',
          required: ['email', 'reason', 'ticket'],
          additionalProperties: false,
          properties: { email: { type: 'string', minLength: 1, maxLength: 254 }, ...reasonTicket },
        },
      },
    },
    async (req, reply, ctx) => {
      const view = await runAcrossBusinesses(db, clock, ctx.actor, meta(ctx, 'staff.read'), () =>
        guarded(async () => {
          // a small per-operator limit (logged as refused rate_limited); counted before the address is even looked at
          const wait = await lookupWaitSeconds(db, ctx.actor.operatorId, clock.now());
          if (wait !== null) throw new OpsProblem('rate_limited', { retryAfterSeconds: wait });
          const id = await findStaffUser(db, deps.keys.identity, req.body.email);
          if (!id) throw new OpsProblem('not_found');
          return viewOf(id);
        }),
      );
      return reply.code(200).send(view);
    },
  );

  type IdReq = { Params: { staffUserId: string } };
  const action = (
    path: string,
    code:
      | 'staff.second_factor_reset'
      | 'staff.sign_out_everywhere'
      | 'staff.sign_in_block'
      | 'staff.sign_in_unblock',
    work: (ctx: OpsContext, identityId: string) => Promise<void>,
  ) =>
    router.route(
      'POST',
      `/staff-users/:staffUserId/${path}`,
      code,
      { schema: { params: idParams, body: actionBody } },
      async (req, reply, ctx) => {
        const { staffUserId } = req.params as IdReq['Params'];
        const view = await runAcrossBusinesses(db, clock, ctx.actor, meta(ctx, code), () =>
          guarded(async () => {
            if (!(await isStaffUser(db, staffUserId))) throw new OpsProblem('not_found');
            await work(ctx, staffUserId);
            return viewOf(staffUserId);
          }),
        );
        return reply.code(200).send(view);
      },
    );

  // the command's own function (tools/ops/reset-second-factor.ts): every credential revoked, sessions ended in every
  // business, one audit row in each, then the notice to the person
  action('second-factor-reset', 'staff.second_factor_reset', async (ctx, identityId) => {
    const i = input(ctx, identityId);
    const result = await resetSecondFactor(db, {
      targetIdentityId: identityId,
      operatorIdentityId: i.operatorIdentityId,
      ticketCode: i.ticket,
      reasonCode: i.reason,
      now: i.now,
      correlationId: i.correlationId,
      // an active console operator (crm-ops) is accepted by isPlatformOperator itself (M17-03)
    });
    if (result.failedTenantIds.length > 0) {
      for (const id of result.failedTenantIds) businessFailed('staff.second_factor_reset')(id, 'unknown');
      throw new StaffActionIncomplete(result.failedTenantIds);
    }
    // no address or no sender: the person is told on the ticket, as with the command (nothing about it is logged)
    await noticeSecondFactorReset(db, deps.keys.identity, deps.mailer, result);
  });
  action('sign-out-everywhere', 'staff.sign_out_everywhere', async (ctx, identityId) => {
    await signOutStaffEverywhere(db, input(ctx, identityId), businessFailed('staff.sign_out_everywhere'));
  });
  action('sign-in-block', 'staff.sign_in_block', async (ctx, identityId) => {
    await setStaffSignInBlocked(
      db,
      { ...input(ctx, identityId), blocked: true },
      businessFailed('staff.sign_in_block'),
    );
  });
  action('sign-in-unblock', 'staff.sign_in_unblock', async (ctx, identityId) => {
    await setStaffSignInBlocked(
      db,
      { ...input(ctx, identityId), blocked: false },
      businessFailed('staff.sign_in_unblock'),
    );
  });
}
