// Words of People, Our team and the activity log: reasons, states, and the refusals these screens can meet. Falls back
// to the console's own problem words, so a refusal reads the same everywhere.
import { OpsError } from '@ops/api/client';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import type { OpsRole } from '@ops/nav/menu';
import { formatDateTime } from '@/lib/format';

/**
 * One clock for People, Our team and the activity log: UTC, the same clock as the activity log's day filters. The shared
 * formatter names the zone ("UTC") whenever the operator's own zone is another one, and the column headers say "(UTC)".
 */
export const whenUtc = (iso: string): string => formatDateTime(iso, 'UTC');

/** The actions the activity log can hold, for its Action filter (the server takes any well-formed code). */
export const ACTIVITY_ACTIONS = [
  'staff.read',
  'staff.second_factor_reset',
  'staff.sign_out_everywhere',
  'staff.sign_in_block',
  'staff.sign_in_unblock',
  'operator.invite',
  'operator.role_change',
  'operator.disable',
  'operator.second_factor_reset',
  'operator.first_owner_created',
  'operator.factor_reset_break_glass',
  'operator.second_factor_enrolled',
  'activity.export',
  'activity.read',
  'session.sign_in',
  'session.signed_in',
  'session.signed_out',
  'session.step_up',
] as const;

/** An action code in words; an action this list does not know shows its code. */
export function actionLabel(code: string): string {
  switch (code) {
    case 'staff.read':
      return t('ops.act.staffRead', 'Looked up a staff user');
    case 'staff.second_factor_reset':
      return t('ops.act.staffReset', 'Reset a staff second factor');
    case 'staff.sign_out_everywhere':
      return t('ops.act.staffSignOut', 'Signed a staff user out everywhere');
    case 'staff.sign_in_block':
      return t('ops.act.staffBlock', 'Blocked a staff sign-in');
    case 'staff.sign_in_unblock':
      return t('ops.act.staffUnblock', 'Allowed a staff sign-in');
    case 'operator.invite':
      return t('ops.act.invite', 'Invited an operator');
    case 'operator.role_change':
      return t('ops.act.roleChange', 'Changed an operator role');
    case 'operator.disable':
      return t('ops.act.disable', 'Disabled an operator');
    case 'operator.second_factor_reset':
      return t('ops.act.operatorReset', 'Reset an operator authenticator');
    case 'operator.first_owner_created':
      return t('ops.act.firstOwner', 'First owner created');
    case 'operator.factor_reset_break_glass':
      return t('ops.act.breakGlass', 'Authenticator reset from the server');
    case 'operator.second_factor_enrolled':
      return t('ops.act.enrolled', 'Set up an authenticator');
    case 'activity.export':
      return t('ops.act.export', 'Downloaded the activity log');
    case 'activity.read':
      return t('ops.act.read', 'Read the activity log');
    case 'session.sign_in':
      return t('ops.act.signInStep', 'Sign-in step');
    case 'session.signed_in':
      return t('ops.act.signedIn', 'Signed in');
    case 'session.signed_out':
      return t('ops.act.signedOut', 'Signed out');
    case 'session.step_up':
      return t('ops.act.stepUp', 'Confirmed with the authenticator');
    default:
      return code;
  }
}

/** Why an entry was refused or failed, in words; a code this list does not know shows itself. */
export function resultCodeLabel(code: string): string {
  switch (code) {
    case 'forbidden':
      return t('ops.code.forbidden', 'not allowed for the role');
    case 'not_found':
      return t('ops.code.notFound', 'not found');
    case 'last_owner':
      return t('ops.code.lastOwner', 'last active owner');
    case 'conflict':
    case 'address_in_use':
      return t('ops.code.conflict', 'already that way');
    case 'own_authenticator':
      return t('ops.code.own', 'own authenticator');
    case 'validation_failed':
    case 'email_format':
      return t('ops.code.validation', 'details not right');
    case 'exact_email_required':
      return t('ops.code.exact', 'partial address');
    case 'rate_limited':
      return t('ops.code.rateLimited', 'too many tries');
    case 'step_up_required':
      return t('ops.code.stepUp', 'authenticator code needed');
    case 'totp_invalid':
      return t('ops.code.totp', 'wrong authenticator code');
    case 'unavailable':
      return t('ops.code.unavailable', 'not finished everywhere');
    default:
      return code;
  }
}

export function reasonLabel(code: string): string {
  switch (code) {
    case 'locked_out':
      return t('ops.reason.lockedOut', 'Locked out');
    case 'lost_device':
      return t('ops.reason.lostDevice', 'Lost or replaced phone');
    case 'security_concern':
      return t('ops.reason.securityConcern', 'Security concern');
    case 'left_business':
      return t('ops.reason.leftBusiness', 'Left the business');
    case 'business_request':
      return t('ops.reason.businessRequest', 'The business asked for it');
    case 'new_hire':
      return t('ops.reason.newHire', 'Joining the team');
    case 'role_change':
      return t('ops.reason.roleChange', 'New responsibilities');
    case 'left_team':
      return t('ops.reason.leftTeam', 'Left the team');
    default:
      return code;
  }
}

export function roleLabel(role: OpsRole | string): string {
  switch (role) {
    case 'owner':
      return t('ops.role.owner', 'Owner');
    case 'support':
      return t('ops.role.support', 'Support');
    case 'billing':
      return t('ops.role.billing', 'Billing');
    default:
      return role;
  }
}

/** The words for a refusal on these screens; anything else reads as it does on every console screen. */
export function peopleProblemWords(e: unknown): string {
  if (e instanceof OpsError) {
    if (e.errors.some((x) => x.code === 'exact_email_required'))
      return t(
        'ops.people.problem.exactEmail',
        'Enter the full sign-in address. Partial addresses and wildcards are not searched.',
      );
    switch (e.code) {
      case 'not_found':
        return t('ops.people.problem.notFound', 'No staff user or operator matches. Check it and try again.');
      case 'last_owner':
        return t(
          'ops.team.problem.lastOwner',
          'This is the last active owner. Make another operator an owner first.',
        );
      case 'conflict':
        return t(
          'ops.team.problem.conflict',
          'Nothing changed: it is already that way, or the address is already on the team.',
        );
      case 'validation_failed':
        return t('ops.people.problem.validation', 'Some details are not right. Check them and try again.');
      case 'rate_limited':
        return t(
          'ops.people.problem.rateLimited',
          'Too many lookups in a short time. Wait {seconds} seconds and try again.',
          { seconds: e.retryAfterSeconds ?? 60 },
        );
      case 'unavailable':
        return t(
          'ops.people.problem.unavailable',
          'Not finished in every business. Nothing is lost: try again in a minute.',
        );
    }
  }
  return problemWords(e);
}
