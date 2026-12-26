// The ONE ops permission point (M17-04, PADR-102 point 6): every /ops/v1 route that needs a session declares an action
// code, and this table, and only this table, says which roles may do it, whether it needs a reason (and a ticket), and
// whether it needs the authenticator code within the last 10 minutes (step-up). Default deny: an action that is not in
// the table is refused for everyone. The table is code, not configuration (PADR-102 "Not dynamic on purpose"); a route
// without an entry fails test/ops-policy.test.ts.
//
// Roles (PADR-102 point 6): owner, everything; support, businesses (create, read, connections), staff user help, support
// access with the business's approval, no money, plans, business state, close, restore, move, keys or our team; billing,
// bundles, payments, invoices, payment links and the decision-due list, no business state, people, keys or settings. The
// decision-due list is read by all three. Later tasks add their actions here (the panel place in docs/build/TASKS-M17.md
// "Ops commands and where they go" names the role and the gate).
import type { OperatorRole } from './operators.ts';
import { type OperatorPrincipal, stepUpValidUntil } from './sessions.ts';

export interface OpsActionRule {
  roles: readonly OperatorRole[];
  /** a reason code is required in the body (`reason`) */
  reason?: true;
  /** a ticket reference (`ticket`, e.g. OPS-1234) is required too */
  ticket?: true;
  /** the authenticator code within the last 10 minutes */
  stepUp?: true;
  /**
   * M17-17 (05f section 49 point 2): the authenticator code entered AT THIS MOMENT, sent in the body as `code` and verified by
   * the router after this table allowed the action and before the handler runs; an earlier step-up does not count.
   */
  codeNow?: true;
}

const ALL: readonly OperatorRole[] = ['owner', 'support', 'billing'];
const OWNER: readonly OperatorRole[] = ['owner'];
const OWNER_SUPPORT: readonly OperatorRole[] = ['owner', 'support'];
const OWNER_BILLING: readonly OperatorRole[] = ['owner', 'billing'];

export const OPS_ACTIONS = {
  // the session itself (M17-03)
  'session.read': { roles: ALL },
  'session.step_up': { roles: ALL },
  'session.sign_out': { roles: ALL },
  // businesses (M17-06, M17-07)
  'business.read': { roles: ALL },
  // M17-07: a ticket too, as the commands ask (the shared functions store it in the new business's audit log)
  'business.create': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'business.create_sandbox': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'business.invite_resend': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'business.connections': { roles: OWNER_SUPPORT, reason: true },
  // plans, state, close, restore, move (M17-08 to M17-10). The commands' ticket is required by these routes' body schema
  // (it goes into the business's own audit row), so the rules below keep reason only.
  // M17-08: the plan catalogue and a business's plan and limits are platform data: every role reads them
  'plan.read': { roles: ALL },
  // M17-08: Platform -> Plans, the plan editor (limits and their bounds; add a plan)
  'plan.edit': { roles: OWNER, reason: true },
  // M17-08 to M17-10: the dry run of an owner-only action (plan, state, close, restore, move); reads only, logged as 'preview'
  'owner.preview': { roles: OWNER },
  'plan.set': { roles: OWNER, reason: true },
  'business.state_change': { roles: OWNER, reason: true },
  'business.close': { roles: OWNER, reason: true, stepUp: true },
  'business.restore': { roles: OWNER, reason: true, stepUp: true },
  'business.move_connections': { roles: OWNER, reason: true, stepUp: true },
  // money (M17-11 to M17-13)
  'decision_due.read': { roles: ALL },
  'billing.read': { roles: OWNER_BILLING },
  'bundle.record': { roles: OWNER_BILLING, reason: true },
  'payment.record': { roles: OWNER_BILLING, reason: true },
  'payment_link.create': { roles: OWNER_BILLING, reason: true },
  'provider.keys_set': { roles: OWNER, reason: true, stepUp: true },
  'provider.enable': { roles: OWNER, reason: true, stepUp: true },
  // M17-12/13 (05f §51 points 4 and 6): an owner changes one business's provider; owner or billing switches its automatic
  // renewal on or off and clears a payment matter on the decision-due list (money, so billing may; support may not)
  'provider.business_set': { roles: OWNER, reason: true },
  'renewal.start': { roles: OWNER_BILLING, reason: true },
  'renewal.stop': { roles: OWNER_BILLING, reason: true },
  'payment_attention.clear': { roles: OWNER_BILLING, reason: true },
  // staff of a business, support access, the founder look (M17-15 to M17-17)
  'staff.second_factor_reset': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'staff.ip_allowlist_clear': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  // M17-16: a ticket too, as the command and requestOperatorAccess ask (it reaches the business's list and audit)
  'support_access.request': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'support_access.read': { roles: OWNER_SUPPORT },
  'support_access.open': { roles: OWNER_SUPPORT },
  // M17-17 (05f section 49): owners only; the start needs the authenticator code at that moment, a reason and a ticket
  'founder_look.start': { roles: OWNER, reason: true, ticket: true, codeNow: true },
  'founder_look.read': { roles: OWNER },
  'founder_look.open': { roles: OWNER },
  'founder_look.end': { roles: OWNER },
  // M17-15 People: finding a staff user by their exact address is logged with its reason and ticket like every action on them
  'staff.read': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'staff.sign_out_everywhere': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'staff.sign_in_block': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  'staff.sign_in_unblock': { roles: OWNER_SUPPORT, reason: true, ticket: true },
  // our team and the activity log (M17-18)
  'operator.read': { roles: OWNER },
  'operator.invite': { roles: OWNER, reason: true, stepUp: true },
  'operator.disable': { roles: OWNER, reason: true, stepUp: true },
  'operator.role_change': { roles: OWNER, reason: true, stepUp: true },
  'operator.second_factor_reset': { roles: OWNER, reason: true, ticket: true, stepUp: true },
  'activity.read': { roles: OWNER },
  // M17-18: the CSV download of the activity log (codes and ids only); the download itself is logged
  'activity.export': { roles: OWNER },
  // the platform (M17-19 to M17-22)
  // M17-19: system health, read by owner and support (support helps businesses; billing's list in PADR-102 point 6 has no
  // health). Counts and ages only.
  'health.read': { roles: OWNER_SUPPORT },
  'settings.change': { roles: OWNER, reason: true },
  'maintenance.run': { roles: OWNER, reason: true },
  'notice.send': { roles: OWNER, reason: true },
  // platform settings, maintenance and e-mail (M17-20, M17-21; panel places in docs/build/TASKS-M17.md). Owners only: the
  // Platform menu is the owners'. A job on one business's connections or security keeps that business action's rule above
  // (business.connections, staff.ip_allowlist_clear); a job over every business is maintenance.run.
  'settings.read': { roles: OWNER },
  'platform_key.set': { roles: OWNER, reason: true, stepUp: true },
  'maintenance.read': { roles: OWNER },
  'partner_key.check': { roles: OWNER, reason: true },
  'email.read': { roles: OWNER },
  'email.test_send': { roles: OWNER, reason: true },
  'email.lookup': { roles: OWNER, reason: true },
  // M17-22: notices to businesses, owner and support (the support team tells businesses about planned work); the list, one
  // notice and the audience count are reads; making, changing and ending one take a reason
  'notice.read': { roles: OWNER_SUPPORT },
  'notice.write': { roles: OWNER_SUPPORT, reason: true },
} as const satisfies Record<string, OpsActionRule>;

export type OpsAction = keyof typeof OPS_ACTIONS;

export const isOpsAction = (action: string): action is OpsAction => Object.hasOwn(OPS_ACTIONS, action);

const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;

export type OpsRefusal =
  | { code: 'role_forbidden' }
  | { code: 'step_up_required' }
  | { code: 'validation_failed'; errors: { field: string; code: string }[] };

export type OpsDecision =
  | { allowed: true; reason: string | null; ticket: string | null }
  | ({ allowed: false } & OpsRefusal);

/**
 * Decides one ops action for the signed-in operator, before the handler runs and before any business data is touched.
 * In this order: an unknown action or a role that may not (403 role_forbidden), a missing or malformed reason or ticket
 * (422 validation_failed), no authenticator code within 10 minutes (403 step_up_required). It only answers; the route
 * helper refuses and writes the activity-log entry of the refusal.
 */
export function decideOps(
  action: string,
  principal: Pick<OperatorPrincipal, 'role' | 'stepUpAt'>,
  input: { reason?: unknown; ticket?: unknown },
  now: Date,
): OpsDecision {
  if (!isOpsAction(action)) return { allowed: false, code: 'role_forbidden' };
  const rule: OpsActionRule = OPS_ACTIONS[action];
  if (!rule.roles.includes(principal.role)) return { allowed: false, code: 'role_forbidden' };
  const errors: { field: string; code: string }[] = [];
  const reason = typeof input.reason === 'string' ? input.reason : null;
  const ticket = typeof input.ticket === 'string' ? input.ticket : null;
  if (rule.reason && reason === null) errors.push({ field: 'reason', code: 'required' });
  else if (input.reason !== undefined && (reason === null || !REASON.test(reason)))
    errors.push({ field: 'reason', code: 'format' });
  if (rule.ticket && ticket === null) errors.push({ field: 'ticket', code: 'required' });
  else if (input.ticket !== undefined && (ticket === null || !TICKET.test(ticket)))
    errors.push({ field: 'ticket', code: 'format' });
  if (errors.length > 0) return { allowed: false, code: 'validation_failed', errors };
  if (rule.stepUp && stepUpValidUntil(principal, now) === null)
    return { allowed: false, code: 'step_up_required' };
  return { allowed: true, reason, ticket };
}
