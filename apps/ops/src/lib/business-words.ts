// The words of the business screens, from codes (the server sends codes only). Plain sentence case.
import type { BusinessAction } from '@ops/api/businesses';
import { OpsError } from '@ops/api/client';
import type { BusinessState } from '@ops/lib/business-filters';
import { i18n } from '@ops/lib/i18n';
import { problemWords } from '@ops/lib/problem-words';
import { laterActionWord } from '@ops/lib/step-words';
import { t } from '@ops/lib/t';

export function stateWord(state: BusinessState): string {
  switch (state) {
    case 'provisioning':
      return t('ops.business.state.provisioning', 'Being set up');
    case 'active':
      return t('ops.business.state.active', 'Active');
    case 'suspended':
      return t('ops.business.state.suspended', 'Suspended');
    case 'offboarding':
      return t('ops.business.state.offboarding', 'Closing');
    case 'deleted':
      return t('ops.business.state.deleted', 'Closed');
  }
}

export const modeWord = (mode: 'normal' | 'maintenance'): string =>
  mode === 'maintenance'
    ? t('ops.business.mode.maintenance', 'Maintenance')
    : t('ops.business.mode.normal', 'Normal');

export const kindWord = (kind: 'standard' | 'sandbox'): string =>
  kind === 'sandbox' ? t('ops.business.kind.sandbox', 'Test') : t('ops.business.kind.standard', 'Customer');

/** plan1 -> "Plan 1"; an unknown code is shown as it is */
export const planWord = (code: string): string => {
  const m = /^plan(\d+)$/.exec(code);
  return m ? t('ops.business.plan', 'Plan {n}', { n: m[1] }) : code;
};

export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames([i18n.locale || 'en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * One clock for every date on the business screens: the operator's own time zone. A calendar day (yyyy-mm-dd: a bundle's
 * end, a decision day) is shown as that day; a moment (created, changed) is shown in the operator's zone, and a date and time
 * carries the zone's short name so it is never read as the business's local time.
 */
export const dateWord = (iso: string | null): string =>
  iso
    ? iso.length === 10
      ? new Intl.DateTimeFormat(i18n.locale || 'en', { dateStyle: 'medium', timeZone: 'UTC' }).format(
          new Date(`${iso}T00:00:00Z`),
        )
      : new Intl.DateTimeFormat(i18n.locale || 'en', { dateStyle: 'medium' }).format(new Date(iso))
    : '—';

export const dateTimeWord = (iso: string): string =>
  new Intl.DateTimeFormat(i18n.locale || 'en', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));

/** Whether a calendar day (yyyy-mm-dd) is before today in the operator's own zone. */
export function isPastDay(day: string, now = new Date()): boolean {
  const today = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return day < today;
}

export function actionWord(action: string): string {
  const words: Record<string, string> = {
    'business.create': t('ops.action.businessCreate', 'Business created'),
    'business.create_sandbox': t('ops.action.businessCreateSandbox', 'Test business created'),
    'business.invite_resend': t('ops.action.inviteResend', 'Invite sent again'),
    'plan.set': t('ops.action.planSet', 'Plan changed'),
    'business.state_change': t('ops.action.stateChange', 'State changed'),
    'bundle.record': t('ops.action.bundleRecord', 'Bundle recorded'),
    'payment.record': t('ops.action.paymentRecord', 'Payment recorded'),
    // M17-12, M17-13
    'payment_link.create': t('ops.action.paymentLink', 'Payment link sent'),
    'provider.business_set': t('ops.action.providerSet', 'Payment provider changed'),
    'renewal.start': t('ops.action.renewalStart', 'Automatic renewal turned on'),
    'renewal.stop': t('ops.action.renewalStop', 'Automatic renewal turned off'),
    'payment_attention.clear': t('ops.action.attentionClear', 'Payment matter dealt with'),
  };
  return words[action] ?? laterActionWord(action) ?? action;
}

export function resultWord(result: BusinessAction['result']): string {
  switch (result) {
    case 'attempted':
      return t('ops.action.result.attempted', 'Started');
    case 'done':
      return t('ops.action.result.done', 'Done');
    case 'refused':
      return t('ops.action.result.refused', 'Refused');
    case 'failed':
      return t('ops.action.result.failed', 'Failed');
    case 'preview':
      return t('ops.action.result.preview', 'Preview');
  }
}

export const roleWord = (role: 'owner' | 'support' | 'billing'): string =>
  role === 'owner'
    ? t('ops.role.owner', 'Owner')
    : role === 'support'
      ? t('ops.role.support', 'Support')
      : t('ops.role.billing', 'Billing');

/** Reason codes offered on the business forms (the server takes any lower-case code). */
export function reasonOptions(
  kind: 'create' | 'test' | 'invite' | 'access',
): { code: string; label: string }[] {
  // M17-16/17: why we look inside a business (support access, founder look)
  if (kind === 'access')
    return [
      { code: 'customer_issue', label: t('ops.reason.customerIssue', 'The business reported a problem') },
      { code: 'bug_investigation', label: t('ops.reason.bugInvestigation', 'We are looking into a bug') },
      { code: 'data_question', label: t('ops.reason.dataQuestion', 'A question about their data') },
    ];
  if (kind === 'test')
    return [
      { code: 'partner_sandbox', label: t('ops.reason.partnerSandbox', 'A partner needs a test business') },
      { code: 'sales_demo', label: t('ops.reason.salesDemo', 'Sales demo') },
      { code: 'internal_testing', label: t('ops.reason.internalTesting', 'Our own testing') },
    ];
  if (kind === 'invite')
    return [
      { code: 'invite_lost', label: t('ops.reason.inviteLost', 'The admin did not get the invite') },
      { code: 'invite_expired', label: t('ops.reason.inviteExpired', 'The invite expired') },
      { code: 'customer_request', label: t('ops.reason.customerRequest', 'The business asked') },
    ];
  return [
    { code: 'new_customer', label: t('ops.reason.newCustomer', 'New customer signed up') },
    { code: 'customer_request', label: t('ops.reason.customerRequest', 'The business asked') },
    { code: 'migration', label: t('ops.reason.migration', 'Moving from another system') },
  ];
}

/** A field's error words from its code. */
export function fieldErrorWord(field: string, code: string): string {
  if (code === 'required') return t('ops.field.required', 'Fill this in.');
  if (field === 'adminEmail')
    return t('ops.field.email', 'Enter one e-mail address, like name@business.com.');
  if (field === 'timeZone') return t('ops.field.timeZone', 'Pick a time zone from the list.');
  if (field === 'currency') return t('ops.field.currency', 'Enter a three-letter currency code, like AED.');
  if (field === 'ticket') return t('ops.field.ticket', 'Use a ticket reference like OPS-1234.');
  if (field === 'code') return t('ops.field.code', 'Enter the 6-digit code from your authenticator app.');
  if (field === 'partner')
    return t('ops.field.partner', 'Use 3 to 32 lower-case letters, digits or dashes, like acme-tools.');
  if (field === 'countryCode') return t('ops.field.country', 'Pick a country from the list.');
  if (field === 'planCode') return t('ops.field.plan', 'Pick a plan from the list.');
  return t('ops.field.invalid', 'Check this value.');
}

/** The words for a refused or failed business action. */
export function businessProblemWords(e: unknown): string {
  if (e instanceof OpsError && e.code === 'conflict') {
    const code = e.errors[0]?.code;
    switch (code) {
      case 'other_address':
        return t(
          'ops.problem.otherAddress',
          'That test business already has another admin. Use the same address, or the next number.',
        );
      case 'other_ticket':
        return t(
          'ops.problem.otherTicket',
          'That test business was created for another ticket. Use that ticket.',
        );
      case 'not_a_sandbox':
        return t('ops.problem.notSandbox', 'A customer business already has that id. Use the next number.');
      case 'sandbox_ended':
        return t('ops.problem.sandboxEnded', 'That test business has ended. Use the next number.');
      case 'invite_accepted':
        return t(
          'ops.problem.inviteAccepted',
          'The admin already used an invite. Their own team adds people from now on.',
        );
      case 'no_admin':
        return t('ops.problem.noAdmin', 'This business has no admin to invite.');
      case 'business_state':
        return t(
          'ops.problem.businessState',
          'A new invite can only go to a business that is being set up or active.',
        );
      case 'no_address':
        return t('ops.problem.noAddress', 'We have no sign-in address on file for the admin.');
      // M17-16/17: support access and the founder look
      case 'not_approved':
        return t('ops.problem.notApproved', 'The business has not approved this access, or it has ended.');
      case 'look_open':
        return t(
          'ops.problem.lookOpen',
          'You already have an open look. End it first: a look covers one business at a time.',
        );
      case 'look_ended':
        return t('ops.problem.lookEnded', 'This look has ended. Start a new one if you still need it.');
      case 'business_not_active':
        return t('ops.problem.notActive', 'You can only look inside an active business.');
      case 'location_not_allowed':
        return t('ops.problem.location', 'This business does not allow access from your location.');
      default:
        return t('ops.problem.conflict', 'This could not be done in the business as it is now.');
    }
  }
  if (e instanceof OpsError && e.code === 'unavailable')
    return t('ops.problem.unavailable', 'This server cannot make businesses right now. Try again later.');
  if (e instanceof OpsError && e.code === 'internal_error')
    return t(
      'ops.problem.businessIncomplete',
      'Not finished. If the business was created, it is in the list. Check the activity log before you try again.',
    );
  return problemWords(e);
}
