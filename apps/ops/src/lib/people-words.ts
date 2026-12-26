// Words of People, Our team and the activity log: reasons, states, and the refusals these screens can meet. Falls back
// to the console's own problem words, so a refusal reads the same everywhere.
import { OpsError } from '@ops/api/client';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import type { OpsRole } from '@ops/nav/menu';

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
      case 'unavailable':
        return t(
          'ops.people.problem.unavailable',
          'Not finished in every business. Nothing is lost: try again in a minute.',
        );
    }
  }
  return problemWords(e);
}
