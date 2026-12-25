// M16-12b (plan 6.4, the table of warnings): what the screens show beside a choice. Codes only (the screen has the words and the
// link). None of them ever blocks: the owner's rule is "show the warning and let the business go on". They are worked out from the
// stored state, so a list and the answer of a save say the same.
import type { AdConnection } from './connections.ts';
import type { AdRule } from './rules.ts';
import type { AdResultSetting } from './settings.ts';
import type { AdPlatform } from './types.ts';

export const AD_RESULT_WARNINGS = [
  // a platform
  'health_categories',
  'google_hash_medical',
  'meta_website_leads',
  'meta_test_without_test_connection',
  'whatsapp_double_count',
  'silent_limits',
  'no_connection',
  'whatsapp_after_restore',
  'sending_not_available',
  // a connection that was just made
  'new_dataset',
  // a rule (besides its own `stage_retired`, `value_field_gone`, `purchase_without_value`)
  'target_looks_personal',
  'target_looks_contact',
  'later_stage_shorter_wait',
] as const;
export type AdResultWarning = (typeof AD_RESULT_WARNINGS)[number];

const active = (cs: readonly AdConnection[], purpose: AdConnection['purpose']) =>
  cs.find((c) => c.status === 'active' && c.purpose === purpose);

/** What else a platform's warnings depend on. */
export interface PlatformFacts {
  /** this system can send to the platform at all (a sender is registered) */
  sendingAvailable: boolean;
  /** the business was restored or moved in at some time (platform.tenant.last_restore_at) */
  restored: boolean;
  /** a WhatsApp rule of this platform is switched on */
  whatsappRule: boolean;
}

/** The warnings of a platform's state (its setting and its connections). */
export function platformWarnings(
  platform: AdPlatform,
  s: AdResultSetting,
  connections: readonly AdConnection[],
  facts: PlatformFacts = { sendingAvailable: false, restored: false, whatsappRule: false },
): AdResultWarning[] {
  const out: AdResultWarning[] = [];
  const any = connections.some((c) => c.status === 'active');
  if (any) out.push('health_categories');
  if (platform === 'google' && (s.sendPhoneHash || s.sendEmailHash)) out.push('google_hash_medical');
  if (platform === 'meta' && s.sendWebsiteLeads) out.push('meta_website_leads');
  if (platform === 'meta' && s.mode === 'test' && !active(connections, 'test'))
    out.push('meta_test_without_test_connection');
  if (platform === 'meta' && active(connections, 'whatsapp')) out.push('whatsapp_double_count');
  if (platform === 'meta' && s.mode === 'live') out.push('silent_limits');
  // live (or Google's test) with nowhere to send: the results wait and end too_old
  const sendsOver =
    s.mode === 'live' ? 'results' : s.mode === 'test' && platform === 'google' ? 'results' : null;
  if (sendsOver && !active(connections, sendsOver)) out.push('no_connection');
  // nothing can be sent yet by this system: the results wait and end too_old
  if (s.mode !== 'off' && !facts.sendingAvailable) out.push('sending_not_available');
  // WhatsApp ads cannot tell a repeat: a lead won again after a restore can count twice there (Meta's and Google's main way keep
  // the same event id, so they are not affected)
  if (platform === 'meta' && facts.restored && (active(connections, 'whatsapp') || facts.whatsappRule))
    out.push('whatsapp_after_restore');
  return out;
}

/** The warnings of a connection that was just made: what every connection says, and a dataset other than the one before. */
export function connectWarnings(made: AdConnection, before: AdConnection | undefined): AdResultWarning[] {
  const out: AdResultWarning[] = ['health_categories'];
  if (before && before.accountId !== made.accountId) out.push('new_dataset');
  if (made.purpose === 'whatsapp') out.push('whatsapp_double_count');
  return out;
}

const PHONE = /(?:\+|\b)\d[\d\s().-]{6,}\d\b/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
/** words that name a person or a treatment are not known to code; digits or an @ in an event name are */
const PERSONAL = /\d{4,}|@/;

/** The warnings of one rule among the rules of the business (its own warnings first). */
export function ruleWarnings(rule: AdRule, all: readonly AdRule[]): string[] {
  const out: string[] = [...rule.warnings];
  if (PHONE.test(rule.target) || EMAIL.test(rule.target)) out.push('target_looks_contact');
  else if (PERSONAL.test(rule.target)) out.push('target_looks_personal');
  // Meta wants the first stage first: a later stage sent sooner than "lead received" of the same way
  if (rule.platform === 'meta' && rule.event !== 'lead_received') {
    const first = all.find(
      (r) => r.platform === 'meta' && r.channel === rule.channel && r.event === 'lead_received' && r.enabled,
    );
    if (first && rule.waitMinutes < first.waitMinutes) out.push('later_stage_shorter_wait');
  }
  if (rule.channel === 'whatsapp') out.push('whatsapp_double_count');
  return out;
}
