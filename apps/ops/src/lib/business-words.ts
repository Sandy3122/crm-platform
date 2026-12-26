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

export const dateWord = (iso: string | null): string =>
  iso
    ? new Intl.DateTimeFormat(i18n.locale || 'en', { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso),
      )
    : '—';

export const dateTimeWord = (iso: string): string =>
  new Intl.DateTimeFormat(i18n.locale || 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

export function actionWord(action: string): string {
  const words: Record<string, string> = {
    'business.create': t('ops.action.businessCreate', 'Business made or invite sent'),
    'business.create_sandbox': t('ops.action.businessCreateSandbox', 'Test business made'),
    'plan.set': t('ops.action.planSet', 'Plan changed'),
    'business.state_change': t('ops.action.stateChange', 'State changed'),
    'bundle.record': t('ops.action.bundleRecord', 'Bundle recorded'),
    'payment.record': t('ops.action.paymentRecord', 'Payment recorded'),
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
export function reasonOptions(kind: 'create' | 'test' | 'invite'): { code: string; label: string }[] {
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
          'That test business was made for another ticket. Use that ticket.',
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
      case 'no_address':
        return t('ops.problem.noAddress', 'We have no sign-in address on file for the admin.');
      default:
        return t('ops.problem.conflict', 'This could not be done in the business as it is now.');
    }
  }
  if (e instanceof OpsError && e.code === 'unavailable')
    return t('ops.problem.unavailable', 'This server cannot make businesses right now. Try again later.');
  if (e instanceof OpsError && e.code === 'internal_error')
    return t(
      'ops.problem.businessIncomplete',
      'Not finished. If the business was made, it is in the list; check the activity log before trying again.',
    );
  return problemWords(e);
}
