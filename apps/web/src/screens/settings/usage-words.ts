// Plain words for the Usage and plan screen (M11-05). The API answers with codes and numbers; a clinic administrator
// reads what each allowance is for, where it stands and what happens next. Every string goes through t() with its own
// id. A limit this file does not know yet is still shown, by its code made readable, so a new limit never blanks the page.
import { formatDate, formatDateOnly, localeFor } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, num, t } from '@/records/t';
import { type MeterState, nextPeriod, type UsageLimit } from './usage-rules';

/** The browser's own zone: a grace end is an instant, and the person reads it on their own calendar. */
const viewerZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The one word for a visit, from the label catalogue: a tenant that renames it renames it everywhere. */
const booking = (): string => lower(entityLabel('booking', 'one'));
const person = (): string => lower(entityLabel('contact', 'one'));

/** "Plan 1" for the plan code `plan1`; any other code is shown as it is. */
export function planName(code: string): string {
  const m = /^plan(\d+)$/.exec(code);
  return m ? t('usage.plan.numbered', 'Plan {number}', { number: m[1] }) : code;
}

/** "December 2026", from the first day of the period, in the active language. */
export function monthName(period: string): string {
  const d = new Date(`${period}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return period;
  return new Intl.DateTimeFormat(localeFor(null), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    d,
  );
}

export const percentWord = (percent: number): string =>
  new Intl.NumberFormat(localeFor(null), { style: 'percent', maximumFractionDigits: 0 }).format(
    percent / 100,
  );

/** "1,240 of 2,000" - the numbers beside every meter, so the bar is never the only way to read it. */
export const ofWord = (used: number, limit: number): string =>
  t('usage.of', '{used} of {limit}', { used: num(used), limit: num(limit) });

const NAMES: Record<string, () => string> = {
  automation_actions_month: () => t('usage.name.automation_actions_month', 'Automation steps'),
  ai_requests_month: () => t('usage.name.ai_requests_month', 'AI requests'),
  locations: () => t('usage.name.locations', 'Locations'),
  staff: () => t('usage.name.staff', 'Staff seats'),
  contact_tag_definitions: () => t('usage.name.contact_tag_definitions', 'Tag names'),
  webhook_endpoints: () => t('usage.name.webhook_endpoints', 'Webhook endpoints'),
  tags_per_contact: () => t('usage.name.tags_per_contact', 'Tags on one {contact}', { contact: person() }),
};

const HELP: Record<string, () => string> = {
  automation_actions_month: () =>
    t('usage.help.automation_actions_month', 'Steps your automations run, counted each month.'),
  ai_requests_month: () =>
    t('usage.help.ai_requests_month', 'Requests to the AI helpers, counted each month.'),
  locations: () => t('usage.help.locations', 'Clinic locations in this workspace.'),
  staff: () => t('usage.help.staff', 'People who can sign in.'),
  contact_tag_definitions: () => t('usage.help.contact_tag_definitions', 'Different tags you can create.'),
  webhook_endpoints: () =>
    t('usage.help.webhook_endpoints', 'Addresses other systems can be sent updates at.'),
  tags_per_contact: () =>
    t('usage.help.tags_per_contact', 'The most tags a single {contact} can carry.', { contact: person() }),
};

export const limitName = (name: string): string => {
  const known = NAMES[name]?.();
  if (known) return known;
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};
export const limitHelp = (name: string): string | undefined => HELP[name]?.();

/** The state as a word. A cap is full rather than "over a month's allowance", so it reads differently. */
export function stateWord(state: MeterState, kind: UsageLimit['kind'], used: number, limit: number): string {
  if (kind === 'cap') {
    switch (state) {
      case 'ok':
        return t('usage.state.cap.ok', 'Within the limit');
      case 'at80':
        return t('usage.state.cap.at80', 'Nearly full');
      case 'at95':
        return used >= limit
          ? t('usage.state.cap.full', 'At the limit')
          : t('usage.state.cap.at95', 'Almost full');
      default:
        return used > limit
          ? t('usage.state.cap.over', 'Over the limit')
          : t('usage.state.cap.full', 'At the limit');
    }
  }
  switch (state) {
    case 'ok':
      return t('usage.state.ok', 'Within the limit');
    case 'at80':
      return t('usage.state.at80', '80% used');
    case 'at95':
      return t('usage.state.at95', '95% used');
    case 'over':
      return t('usage.state.over', 'Over the limit');
    case 'grace_ended':
      return t('usage.state.grace_ended', 'Paused');
  }
}

export function stateTone(state: MeterState): 'secondary' | 'warning' | 'danger' {
  if (state === 'ok') return 'secondary';
  return state === 'over' || state === 'grace_ended' ? 'danger' : 'warning';
}

/** What happens next, in one or two plain sentences. Empty when there is nothing to say. */
export function stateImpact(limit: UsageLimit, state: MeterState): string {
  if (limit.kind === 'cap') {
    return state !== 'ok' && (limit.current ?? 0) >= limit.effective
      ? t(
          'usage.impact.cap',
          'You cannot add more until there is room again. What you already have keeps working.',
        )
      : '';
  }
  if (state === 'ok') return '';
  const next = limit.period ? formatDateOnly(nextPeriod(limit.period)) : '';
  const grace = limit.grace_ends_at ? formatDate(limit.grace_ends_at, viewerZone()) : '';
  if (state === 'grace_ended') {
    return t(
      'usage.impact.grace_ended',
      'The grace period ended on {date}. Messages about a {booking} still go out. Other counted work is paused until {next}.',
      { date: grace, next, booking: booking() },
    );
  }
  if (state === 'over') {
    return grace
      ? t(
          'usage.impact.over',
          'Messages about a {booking} still go out. Other counted work carries on until {date}, then pauses until {next}.',
          { date: grace, next, booking: booking() },
        )
      : t(
          'usage.impact.overNoDate',
          'Messages about a {booking} still go out. Other counted work gets seven more days.',
          { booking: booking() },
        );
  }
  return t(
    'usage.impact.warning',
    'Messages about a {booking} are never held back. At the limit, other counted work gets seven more days.',
    { booking: booking() },
  );
}

export const WHATSAPP: Array<{
  key: 'transactional' | 'marketing' | 'service';
  name: () => string;
  help: () => string;
}> = [
  {
    key: 'transactional',
    name: () => t('usage.whatsapp.transactional', 'About a {booking}', { booking: booking() }),
    help: () =>
      t('usage.whatsapp.transactionalHelp', 'Confirmations, reminders and notices about a {booking}.', {
        booking: booking(),
      }),
  },
  {
    key: 'marketing',
    name: () => t('usage.whatsapp.marketing', 'Offers and follow-ups'),
    help: () =>
      t('usage.whatsapp.marketingHelp', 'Messages that can wait, and approved marketing templates.'),
  },
  {
    key: 'service',
    name: () => t('usage.whatsapp.service', 'Replies'),
    help: () => t('usage.whatsapp.serviceHelp', 'Free-text replies to someone who wrote to you first.'),
  },
];
