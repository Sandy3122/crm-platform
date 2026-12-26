// M16-12b (plan 6.4, the table of warnings): what the screens show beside a choice. Codes only (the screen has the words and the
// link). None of them ever blocks: the owner's rule is "show the warning and let the business go on". They are worked out from the
// stored state, so a list and the answer of a save say the same.
import { type AdConnection, purposeOf } from './connections.ts';
import { AD_WHATSAPP_EVENTS, type AdRule } from './rules.ts';
import type { AdResultSetting } from './settings.ts';
import type { AdChannel, AdPlatform } from './types.ts';

const DAY_MS = 86_400_000;
/** how long after a restore or a move in the WhatsApp warning stays (a lead won again in that time is the risk) */
export const WHATSAPP_AFTER_RESTORE_MS = 30 * DAY_MS;

export const AD_RESULT_WARNINGS = [
  // a platform
  'health_categories',
  'google_hash_medical',
  // Meta's website leads are switched on: the website's own Pixel may already report the lead, which would count twice (M16-13c)
  'meta_website_leads',
  'meta_test_without_test_connection',
  'whatsapp_double_count',
  // M16-13b: test mode with a WhatsApp rule in force: Meta has no test way for WhatsApp ad leads, so they wait until live
  'whatsapp_no_test',
  'silent_limits',
  // a switched-on rule's way has no connection to send over (main: results, or Meta's test connection in test mode)
  'no_connection_main',
  'no_connection_whatsapp',
  // the platform is on and a switched-on rule's way has its connection, but that connection cannot send (blocked by the platform,
  // access expired, its token to be entered again or none): the page must not look live while nothing leaves. Never beside
  // `no_connection_*` for the same way; `not_checked` is not this (health ok, it may well work)
  'connection_not_working',
  // M16-14a part 2: Google sign-in is not set up on this system (no OAuth client or no public address): nothing to connect with yet
  'google_sign_in_not_available',
  // the platform is on but no rule is in force (switched on, and its stage and value field still there): nothing is ever sent
  'no_rule',
  'whatsapp_after_restore',
  'sending_not_available',
  // a connection that was just made
  'new_dataset',
  // M16-13a part 2: Meta did not let us check the token (any answer but a refusal of the token, or no answer); it was saved, and
  // the first result shows whether it works
  'token_not_checked',
  // M16-13a part 2 (a platform and a connection): Meta's test and results connections name the same dataset, so test events
  // would count live (Meta's test code is not a sandbox)
  'test_dataset_is_live',
  // a rule (besides its own `stage_retired`, `value_field_gone`, `purchase_without_value`)
  'target_looks_personal',
  'target_looks_contact',
  'later_stage_shorter_wait',
  'whatsapp_event_not_named',
] as const;
export type AdResultWarning = (typeof AD_RESULT_WARNINGS)[number];

const active = (cs: readonly AdConnection[], purpose: AdConnection['purpose']) =>
  cs.find((c) => c.status === 'active' && c.purpose === purpose);

/** What else a platform's warnings depend on. */
export interface PlatformFacts {
  /** this system can send to the platform at all (a sender is registered) */
  sendingAvailable: boolean;
  /** M16-14a part 2: Google sign-in is set up on this system (absent: taken as set up, for callers before 14a) */
  googleSignInAvailable?: boolean;
  /** when the business was last restored or moved in (platform.tenant.last_restore_at), or null */
  lastRestoreAt: Date | null;
  /** the platform clock's now */
  now: Date;
  /** the rules of this platform (switched on or not) */
  rules: readonly AdRule[];
}

/** The warnings of a platform's state (its setting and its connections). */
export function platformWarnings(
  platform: AdPlatform,
  s: AdResultSetting,
  connections: readonly AdConnection[],
  facts: PlatformFacts,
): AdResultWarning[] {
  const out: AdResultWarning[] = [];
  const any = connections.some((c) => c.status === 'active');
  if (any) out.push('health_categories');
  if (platform === 'google' && (s.sendPhoneHash || s.sendEmailHash)) out.push('google_hash_medical');
  if (platform === 'google' && facts.googleSignInAvailable === false)
    out.push('google_sign_in_not_available');
  if (platform === 'meta' && s.sendWebsiteLeads) out.push('meta_website_leads');
  if (platform === 'meta' && s.mode === 'test' && !active(connections, 'test'))
    out.push('meta_test_without_test_connection');
  if (platform === 'meta' && active(connections, 'whatsapp')) out.push('whatsapp_double_count');
  if (platform === 'meta' && s.mode === 'live') out.push('silent_limits');
  if (platform === 'meta' && sameDataset(active(connections, 'test'), active(connections, 'results')))
    out.push('test_dataset_is_live');
  // per way that a switched-on rule uses: with nowhere to send, its results wait and end too_old. A business with only WhatsApp
  // rules needs only the WhatsApp connection.
  if (s.mode !== 'off') {
    const on = facts.rules.filter((r) => r.platform === platform && r.inForce);
    if (on.length === 0) out.push('no_rule');
    let notWorking = false;
    for (const channel of ['main', 'whatsapp'] as const satisfies readonly AdChannel[]) {
      if (!on.some((r) => r.channel === channel)) continue;
      if (channel === 'whatsapp' && s.mode === 'test') {
        out.push('whatsapp_no_test');
        continue;
      }
      const purpose = purposeOf(platform, channel, s.mode);
      // the working one first; else one whose token must be entered again (it is there, it just cannot send)
      const c =
        active(connections, purpose) ??
        connections.find((x) => x.status === 'needs_token' && x.purpose === purpose);
      if (!c) out.push(channel === 'main' ? 'no_connection_main' : 'no_connection_whatsapp');
      else if (c.status !== 'active' || c.health !== 'ok' || !c.hasSecret) notWorking = true;
    }
    if (notWorking) out.push('connection_not_working');
  }
  // nothing can be sent yet by this system: the results wait and end too_old
  if (s.mode !== 'off' && !facts.sendingAvailable) out.push('sending_not_available');
  // WhatsApp ads cannot tell a repeat: a lead won again after a restore can count twice there (Meta's and Google's main way keep
  // the same event id, so they are not affected). Shown for 30 days after the restore or move in.
  const whatsappRule = facts.rules.some(
    (r) => r.platform === platform && r.channel === 'whatsapp' && r.enabled,
  );
  if (
    platform === 'meta' &&
    facts.lastRestoreAt !== null &&
    facts.now.getTime() - facts.lastRestoreAt.getTime() < WHATSAPP_AFTER_RESTORE_MS &&
    (active(connections, 'whatsapp') || whatsappRule)
  )
    out.push('whatsapp_after_restore');
  return out;
}

/** Meta's test and results connections name one dataset (both active). */
function sameDataset(test: AdConnection | undefined, results: AdConnection | undefined): boolean {
  return test !== undefined && results !== undefined && test.accountId === results.accountId;
}

/**
 * The warnings of a connection that was just made: what every connection says, and a dataset other than the one before.
 * M16-13a part 2: `others`, the platform's connections after the save (the test or results one beside it); `notChecked`, the
 * platform did not let us check the token.
 */
export function connectWarnings(
  made: AdConnection,
  before: AdConnection | undefined,
  o: { others?: readonly AdConnection[]; notChecked?: boolean } = {},
): AdResultWarning[] {
  const out: AdResultWarning[] = ['health_categories'];
  if (before && before.accountId !== made.accountId) out.push('new_dataset');
  if (made.purpose === 'whatsapp') out.push('whatsapp_double_count');
  if (o.notChecked) out.push('token_not_checked');
  if (made.platform === 'meta' && (made.purpose === 'test' || made.purpose === 'results')) {
    const other = active(o.others ?? [], made.purpose === 'test' ? 'results' : 'test');
    if (other && other.id !== made.id && other.accountId === made.accountId) out.push('test_dataset_is_live');
  }
  return out;
}

const PHONE = /(?:\+|\b)\d[\d\s().-]{6,}\d\b/;
const DIGITS_ONLY = /^\d+$/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
/** words that name a person or a treatment are not known to code; digits or an @ in an event name are */
const PERSONAL = /\d{4,}|@/;

/** The warnings of one rule among the rules of the business (its own warnings first). */
export function ruleWarnings(rule: AdRule, all: readonly AdRule[]): string[] {
  const out: string[] = [...rule.warnings];
  // a Google target is a conversion action, and a target of digits alone is an id: neither is taken for a contact (four digits
  // or more still say `target_looks_personal`)
  const target = rule.target.trim();
  const mayBeContact = rule.platform !== 'google' && !DIGITS_ONLY.test(target);
  if (mayBeContact && (PHONE.test(target) || EMAIL.test(target))) out.push('target_looks_contact');
  else if (PERSONAL.test(target)) out.push('target_looks_personal');
  // Meta wants the first stage first: a later stage sent sooner than "lead received" of the same way
  if (rule.platform === 'meta' && rule.event !== 'lead_received') {
    const first = all.find(
      (r) => r.platform === 'meta' && r.channel === rule.channel && r.event === 'lead_received' && r.enabled,
    );
    if (first && rule.waitMinutes < first.waitMinutes) out.push('later_stage_shorter_wait');
  }
  if (rule.channel === 'whatsapp') out.push('whatsapp_double_count');
  // Meta counts WhatsApp ad leads only as "received" and "qualified" (PADR-101 point 7); another event is kept, with a warning
  if (rule.platform === 'meta' && rule.channel === 'whatsapp' && !AD_WHATSAPP_EVENTS.includes(rule.event))
    out.push('whatsapp_event_not_named');
  return out;
}
