// The pure part of the ad-result screens (M16-12b): what a connection is in words-free terms, which events and names a rule may
// use, a rule form checked and turned into the smallest patch, and the lists the log filters use. Types only from the API;
// nothing here fetches, renders or says a word (results-words.ts has the words), so it runs in plain node.
import type { components } from '../../api/schema.gen';

type S = components['schemas'];
export type AdPlatformRow = S['AdResultPlatform'];
export type AdConnection = S['AdResultConnection'];
export type AdRule = S['AdResultRule'];
export type AdResultRow = S['AdResult'];

export type PlatformKey = AdPlatformRow['platform'];
export type Purpose = AdConnection['purpose'];
export type RuleEvent = AdRule['event'];
export type Channel = AdRule['channel'];
export type ResultState = AdResultRow['state'];
export type ValueMode = AdRule['value_mode'];

export const PLATFORMS: readonly PlatformKey[] = ['meta', 'google'];

/** The connections a platform can have. Google has the one main way; Meta also a test dataset and a WhatsApp one. */
export const PURPOSES: Record<PlatformKey, readonly Purpose[]> = {
  meta: ['results', 'test', 'whatsapp'],
  google: ['results'],
};

/** One way of sending that a switched-on rule uses, and the connection it sends over. */
export interface Way {
  channel: Channel;
  purpose: Purpose;
  connection: AdConnection | undefined;
  state: ConnectionState;
}

/**
 * The ways a platform sends over in its mode: main and WhatsApp, each only when a rule in force uses it. This is the server's own
 * rule for `connection_not_working` and `no_connection_*` (a business with WhatsApp rules only needs only the WhatsApp dataset).
 * Main sends over the results dataset; Meta in test mode over the test dataset.
 */
export function waysOf(p: AdPlatformRow, rules: readonly AdRule[]): Way[] {
  if (p.mode === 'off') return [];
  const on = rules.filter((r) => r.platform === p.platform && r.in_force);
  return (['main', 'whatsapp'] as const)
    .filter((channel) => on.some((r) => r.channel === channel))
    .map((channel) => {
      const purpose: Purpose =
        channel === 'whatsapp' ? 'whatsapp' : p.platform === 'meta' && p.mode === 'test' ? 'test' : 'results';
      const connection = connectionFor(p, purpose);
      return { channel, purpose, connection, state: connectionState(connection) };
    });
}

export const isPlatform = (v: unknown): v is PlatformKey => v === 'meta' || v === 'google';

/** The version of the setting or a row as the strong ETag the API accepts. */
export const etagOf = (version: number): string => `"${version}"`;

/* ---- a connection ---- */

/**
 * What a connection row says first. A code the screen does not know ends in `other`: it gets a neutral sentence, never a guess.
 *   - `not_connected`: no working row for that purpose.
 *   - `needs_token`: the platform refused the token, or a restore brought the row back without it: a Swap mends it.
 *   - `access_expired` and `blocked`: the sender found that out (health).
 */
export type ConnectionState =
  | 'not_connected'
  | 'working'
  | 'needs_token'
  | 'access_expired'
  | 'blocked'
  | 'other';

/** The connection of a purpose that still counts: active or waiting for its token (a removed one never shows). */
/** What the `Allow` header of the platforms answer says: with `PATCH` the person may change, without it only look; no header, unknown. */
export const canChangeOf = (allow: string | null): boolean | null =>
  allow === null ? null : /(^|[\s,])PATCH([\s,]|$)/i.test(allow);

export function connectionFor(p: AdPlatformRow, purpose: Purpose): AdConnection | undefined {
  return p.connections.find(
    (c) => c.purpose === purpose && (c.status === 'active' || c.status === 'needs_token'),
  );
}

export function connectionState(c: AdConnection | undefined): ConnectionState {
  if (!c || c.status === 'removed') return 'not_connected';
  if (c.status === 'needs_token') return 'needs_token';
  if (c.status !== 'active') return 'other';
  if (c.health === 'ok') return 'working';
  if (c.health === 'access_expired') return 'access_expired';
  if (c.health === 'blocked') return 'blocked';
  return 'other';
}

/** The three ways in which access ended, as the sender names them. */
export const ACCESS_CODES = ['expired', 'no_permission', 'not_found'] as const;
export const accessCode = (code: string | null): (typeof ACCESS_CODES)[number] | null =>
  ACCESS_CODES.find((c) => c === code) ?? null;

/** Whether a Swap (replace the token) or a first Connect: the connection that is there decides. */
export const isSwap = (c: AdConnection | undefined): c is AdConnection => c !== undefined;

/* ---- events and names ---- */

export const EVENTS: readonly RuleEvent[] = [
  'lead_received',
  'stage_entered',
  'visit_booked',
  'visit_attended',
  'won',
];
/** Meta counts a WhatsApp ad lead only as received and as qualified (a stage of the business's own). */
export const WHATSAPP_EVENTS: readonly RuleEvent[] = ['lead_received', 'stage_entered'];

/** Only "enters a stage" names a stage; the API refuses a stage on any other event. */
export const needsStage = (event: RuleEvent): boolean => event === 'stage_entered';

/** The names a platform usually takes, offered as buttons. A typed name is never refused: the server only warns. */
export function usualNames(platform: PlatformKey, channel: Channel, event: RuleEvent): readonly string[] {
  if (platform !== 'meta') return [];
  if (channel === 'whatsapp') {
    if (event === 'lead_received') return ['LeadSubmitted'];
    if (event === 'stage_entered') return ['QualifiedLead'];
    return [];
  }
  switch (event) {
    case 'lead_received':
      return ['Lead'];
    case 'stage_entered':
      return ['Contact', 'QualifiedLead'];
    case 'visit_booked':
      return ['Schedule'];
    case 'won':
      return ['ConvertedLead', 'Purchase'];
    default:
      return [];
  }
}

/* ---- the rule form ---- */

export const TARGET_MAX = 200;
export const WAIT_MAX_MINUTES = 8_640;
export const WAIT_DEFAULT_MINUTES = 1_440;

export interface RuleValues {
  event: RuleEvent;
  stageId: string;
  channel: Channel;
  target: string;
  /** hours, as typed (a decimal comma or point is accepted) */
  wait: string;
  valueMode: ValueMode;
  valueAmount: string;
  currency: string;
}

export const emptyRule = (): RuleValues => ({
  event: 'lead_received',
  stageId: '',
  channel: 'main',
  target: '',
  wait: String(WAIT_DEFAULT_MINUTES / 60),
  valueMode: 'none',
  valueAmount: '',
  currency: '',
});

/** The hours a number of minutes comes to, as text: 1440 gives "24", 90 gives "1.5". */
export const hoursText = (minutes: number): string => String(Math.round((minutes / 60) * 100) / 100);

export function valuesOfRule(r: AdRule): RuleValues {
  return {
    event: r.event,
    stageId: r.stage_id ?? '',
    channel: r.channel,
    target: r.target,
    wait: hoursText(r.wait_minutes),
    valueMode: r.value_mode,
    valueAmount: r.value_amount ?? '',
    currency: r.currency ?? '',
  };
}

/** Minutes from the hours typed, or null when it is not a number in range. */
export function minutesOf(hours: string): number | null {
  const text = hours.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(text)) return null;
  const m = Math.round(Number(text) * 60);
  return m >= 0 && m <= WAIT_MAX_MINUTES ? m : null;
}

const AMOUNT = /^\d{1,12}([.,]\d{1,4})?$/;
export const amountText = (v: string): string => v.trim().replace(',', '.');

/** the server's own codes for a field, so one sentence serves the form and the refusal */
export type RuleProblem = 'required' | 'length' | 'invalid' | 'out_of_range';

/** The fields of a rule form that are wrong, by the server's field name. Nothing is refused for a name a platform may not know. */
export function checkRule(v: RuleValues): Record<string, RuleProblem> {
  const out: Record<string, RuleProblem> = {};
  if (needsStage(v.event) && v.stageId === '') out.stage_id = 'required';
  const target = v.target.trim();
  if (target === '') out.target = 'required';
  else if (target.length > TARGET_MAX) out.target = 'length';
  if (minutesOf(v.wait) === null) out.wait_minutes = v.wait.trim() === '' ? 'required' : 'out_of_range';
  if (v.valueMode === 'fixed') {
    if (v.valueAmount.trim() === '') out.value_amount = 'required';
    else if (!AMOUNT.test(v.valueAmount.trim())) out.value_amount = 'invalid';
  }
  if (v.valueMode !== 'none') {
    if (v.currency.trim() === '') out.currency = 'required';
    else if (!/^[A-Za-z]{3}$/.test(v.currency.trim())) out.currency = 'invalid';
  }
  return out;
}

type Body = Record<string, unknown>;

/** The whole rule, for an add. */
export function bodyOfRule(platform: PlatformKey, v: RuleValues): S['AdResultRuleCreate'] {
  return {
    platform,
    channel: v.channel,
    event: v.event,
    ...(needsStage(v.event) ? { stage_id: v.stageId } : {}),
    target: v.target.trim(),
    wait_minutes: minutesOf(v.wait) ?? WAIT_DEFAULT_MINUTES,
    value_mode: v.valueMode,
    ...(v.valueMode === 'fixed' ? { value_amount: amountText(v.valueAmount) } : {}),
    ...(v.valueMode !== 'none' ? { currency: v.currency.trim().toUpperCase() } : {}),
  } as S['AdResultRuleCreate'];
}

/**
 * Only what the person changed, so a save never undoes a colleague's change to another field. `null`: nothing changed.
 * A value from a number field (`field`) cannot be picked here: a rule that has it keeps it as long as its mode is not touched.
 */
export function patchOfRule(v: RuleValues, base: RuleValues): S['AdResultRuleChange'] | null {
  const out: Body = {};
  if (v.channel !== base.channel) out.channel = v.channel;
  if (v.event !== base.event) out.event = v.event;
  if (needsStage(v.event) && (v.stageId !== base.stageId || v.event !== base.event)) out.stage_id = v.stageId;
  if (v.target.trim() !== base.target.trim()) out.target = v.target.trim();
  if (minutesOf(v.wait) !== minutesOf(base.wait)) out.wait_minutes = minutesOf(v.wait);
  if (v.valueMode !== base.valueMode) out.value_mode = v.valueMode;
  if (
    v.valueMode === 'fixed' &&
    (v.valueMode !== base.valueMode || amountText(v.valueAmount) !== amountText(base.valueAmount))
  )
    out.value_amount = amountText(v.valueAmount);
  if (
    v.valueMode !== 'none' &&
    (v.valueMode !== base.valueMode || v.currency.trim().toUpperCase() !== base.currency.trim().toUpperCase())
  )
    out.currency = v.currency.trim().toUpperCase();
  return Object.keys(out).length === 0 ? null : (out as S['AdResultRuleChange']);
}

/** After a Reload, a field the person did not touch takes the colleague's value; one they changed keeps their typing. */
export function mergeReloaded(typed: RuleValues, base: RuleValues, latest: RuleValues): RuleValues {
  const out = { ...latest };
  for (const key of Object.keys(typed) as (keyof RuleValues)[]) {
    if (typed[key] !== base[key]) (out as Record<string, string>)[key] = typed[key];
  }
  return out;
}

/** A rule that is shown as switched off by the server although its own switch is on (a stage or a field is gone). */
export const isOffByItself = (r: AdRule): boolean => r.enabled && !r.in_force;

/** Rules of one platform, the main way first, in the order the server sent them. */
export const rulesOf = (rules: readonly AdRule[], platform: PlatformKey): AdRule[] =>
  rules.filter((r) => r.platform === platform);

/* ---- the log ---- */

export const RESULT_STATES: readonly ResultState[] = [
  'waiting',
  'sending',
  'checking',
  'accepted',
  'tested',
  'refused',
  'not_sent',
  'unknown',
];

/** The reasons the server names today. A reason not in the list still shows (a neutral sentence); it just is not a filter. */
export const RESULT_REASONS: readonly string[] = [
  'no_click_id',
  'opted_out',
  'switched_off',
  'too_old',
  'before_live',
  'erased',
  'restored',
  'imported',
  'platform_blocked',
  'platform_refused',
  'corrected',
  'automation_stage',
  'no_answer',
  'no_result_key',
];

export const isKnownReason = (r: string | null): boolean => r !== null && RESULT_REASONS.includes(r);

export interface LogFilter {
  platform: PlatformKey | '';
  state: ResultState | '';
  reason: string;
}
export const NO_FILTER: LogFilter = { platform: '', state: '', reason: '' };
export const isFiltered = (f: LogFilter): boolean => f.platform !== '' || f.state !== '' || f.reason !== '';

/** The query of the log from the filters: a code or nothing, never text a person typed. */
export function logQuery(f: LogFilter): { platform?: PlatformKey; state?: ResultState; reason?: string } {
  return {
    ...(f.platform ? { platform: f.platform } : {}),
    ...(f.state ? { state: f.state } : {}),
    ...(f.reason && isKnownReason(f.reason) ? { reason: f.reason } : {}),
  };
}

/** A result that waits and is not going to be sent at all: it is from before the platform went live. */
export const neverSent = (r: AdResultRow): boolean => r.before_live && r.state === 'waiting';
