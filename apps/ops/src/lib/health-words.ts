// The words of the system health screens (M17-19), from the codes the server sends. Whole sentences with ICU plurals, so a
// translation can order and inflect them; ages as "3 hours" in the operator's language (Intl.NumberFormat units, Baseline
// widely available, so no Intl.DurationFormat fallback is needed for one unit).
import type { HealthCode, HealthEntry } from '@ops/api/health';
import { i18n } from '@ops/lib/i18n';
import { t } from '@ops/lib/t';

export type HealthArea = 'work' | 'deliveries' | 'connections' | 'messages';

/** Which part of the platform a code belongs to, in the order the page shows the parts. */
export const AREA_OF: Record<HealthCode, HealthArea> = {
  work_dead: 'work',
  work_outcome_unknown: 'work',
  work_expired: 'work',
  work_stuck_lease: 'work',
  webhook_endpoint_failing: 'deliveries',
  webhook_delivery_dead: 'deliveries',
  whatsapp_broken: 'connections',
  meta_page_broken: 'connections',
  meta_ads_broken: 'connections',
  google_ads_broken: 'connections',
  unite_broken: 'connections',
  messages_held: 'messages',
};
export const AREAS: readonly HealthArea[] = ['work', 'deliveries', 'connections', 'messages'];

export function areaWord(area: HealthArea): string {
  switch (area) {
    case 'work':
      return t('ops.health.area.work', 'Background tasks');
    case 'deliveries':
      return t('ops.health.area.deliveries', 'Partner deliveries');
    case 'connections':
      return t('ops.health.area.connections', 'Connections');
    case 'messages':
      return t('ops.health.area.messages', 'Messages');
  }
}

/** A short name of what is counted (the totals table's row header). */
export function healthLabel(code: HealthCode): string {
  switch (code) {
    case 'work_dead':
      return t('ops.health.label.workDead', 'Failed and given up');
    case 'work_outcome_unknown':
      return t('ops.health.label.workUnknown', 'Result unknown, needs checking');
    case 'work_expired':
      return t('ops.health.label.workExpired', 'Still waiting after their expiry');
    case 'work_stuck_lease':
      return t('ops.health.label.workStuck', 'Stuck: the worker stopped');
    case 'webhook_endpoint_failing':
      return t('ops.health.label.endpoints', 'Partner endpoints failing or paused');
    case 'webhook_delivery_dead':
      return t('ops.health.label.deliveries', 'Deliveries that gave up');
    case 'whatsapp_broken':
      return t('ops.health.label.whatsapp', 'WhatsApp');
    case 'meta_page_broken':
      return t('ops.health.label.metaPage', 'Meta lead form pages');
    case 'meta_ads_broken':
      return t('ops.health.label.metaAds', 'Meta ads');
    case 'google_ads_broken':
      return t('ops.health.label.googleAds', 'Google Ads');
    case 'unite_broken':
      return t('ops.health.label.unite', 'Unite');
    case 'messages_held':
      return t('ops.health.label.held', 'Held for over an hour');
  }
}

/** One thing in trouble inside a business, as a sentence with its count. */
export function healthSentence(code: HealthCode, count: number): string {
  switch (code) {
    case 'work_dead':
      return t(
        'ops.health.sentence.workDead',
        '{count, plural, one {# background task failed and gave up} other {# background tasks failed and gave up}}',
        { count },
      );
    case 'work_outcome_unknown':
      return t(
        'ops.health.sentence.workUnknown',
        '{count, plural, one {# background task has an unknown result} other {# background tasks have an unknown result}}',
        { count },
      );
    case 'work_expired':
      return t(
        'ops.health.sentence.workExpired',
        '{count, plural, one {# background task is still waiting after its expiry} other {# background tasks are still waiting after their expiry}}',
        { count },
      );
    case 'work_stuck_lease':
      return t(
        'ops.health.sentence.workStuck',
        '{count, plural, one {# background task is stuck because its worker stopped} other {# background tasks are stuck because their worker stopped}}',
        { count },
      );
    case 'webhook_endpoint_failing':
      return t(
        'ops.health.sentence.endpoints',
        '{count, plural, one {# partner endpoint is failing or paused} other {# partner endpoints are failing or paused}}',
        { count },
      );
    case 'webhook_delivery_dead':
      return t(
        'ops.health.sentence.deliveries',
        '{count, plural, one {# partner delivery gave up} other {# partner deliveries gave up}}',
        { count },
      );
    case 'whatsapp_broken':
      return t(
        'ops.health.sentence.whatsapp',
        '{count, plural, one {# WhatsApp connection needs a look} other {# WhatsApp connections need a look}}',
        { count },
      );
    case 'meta_page_broken':
      return t(
        'ops.health.sentence.metaPage',
        '{count, plural, one {# Meta lead form page needs a look} other {# Meta lead form pages need a look}}',
        { count },
      );
    case 'meta_ads_broken':
      return t(
        'ops.health.sentence.metaAds',
        '{count, plural, one {# Meta ads connection needs a look} other {# Meta ads connections need a look}}',
        { count },
      );
    case 'google_ads_broken':
      return t(
        'ops.health.sentence.googleAds',
        '{count, plural, one {# Google Ads connection needs a look} other {# Google Ads connections need a look}}',
        { count },
      );
    case 'unite_broken':
      return t(
        'ops.health.sentence.unite',
        '{count, plural, one {# Unite connection needs a look} other {# Unite connections need a look}}',
        { count },
      );
    case 'messages_held':
      return t(
        'ops.health.sentence.held',
        '{count, plural, one {# message has been held for over an hour} other {# messages have been held for over an hour}}',
        { count },
      );
  }
}

/**
 * The age said the way each source counts it, with `{age}` where the age goes: a connection's age is since it was last
 * heard from or last worked, a failing endpoint's since it started failing, the rest since the oldest one.
 */
export function ageSentence(code: HealthCode): string {
  const age = '{age}';
  switch (code) {
    case 'webhook_endpoint_failing':
      return t('ops.health.age.failingFor', 'failing for {age}', { age });
    case 'whatsapp_broken':
      return t('ops.health.age.lastHeard', 'last heard {age} ago', { age });
    case 'meta_page_broken':
    case 'unite_broken':
      return t('ops.health.age.lastWorked', 'last worked {age} ago', { age });
    case 'meta_ads_broken':
    case 'google_ads_broken':
      return t('ops.health.age.brokenFor', 'broken for {age}', { age });
    default:
      return t('ops.health.age.oldest', 'oldest {age} ago', { age });
  }
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago, in one unit: "under a minute", "12 minutes", "3 hours", "9 days". */
export function ageWord(seconds: number): string {
  if (seconds < MINUTE) return t('ops.health.age.now', 'under a minute');
  const [value, unit] =
    seconds < HOUR
      ? [Math.floor(seconds / MINUTE), 'minute']
      : seconds < DAY
        ? [Math.floor(seconds / HOUR), 'hour']
        : [Math.floor(seconds / DAY), 'day'];
  return new Intl.NumberFormat(i18n.locale || 'en', { style: 'unit', unit, unitDisplay: 'long' }).format(
    value,
  );
}

/** The entries with a count, in the server's order. */
export const inTrouble = (entries: readonly HealthEntry[]): HealthEntry[] =>
  entries.filter((e) => e.count > 0);

/** Everything in trouble added up. */
export const troubleCount = (entries: readonly HealthEntry[]): number =>
  entries.reduce((n, e) => n + e.count, 0);
