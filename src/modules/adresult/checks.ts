// M16-11b part 2 (plan 4.5): everything read again just before a result is sent, in one short transaction of the sender (M16-12a).
// In this order; the first "no" ends the row with its reason:
//   1. the business is active, not in maintenance and not moved out; otherwise nothing is taken and nothing is closed (`hold`);
//   2. the lead's person was erased, or the lead has no seed row: `erased`;
//   3. it happened before the business's last restore or move in: `restored`;
//   4. the mode is off, the Location is off, or no rule in force has this platform, target and event: `switched_off` (found by
//      the TARGET, so a rule removed and added again still sends once);
//   5. it happened before going live (test mode: before test was switched on): `before_live`;
//   6. the person's answer to sharing (`adSharingState`, a retention hold included) is "no": `opted_out`. When it cannot be read,
//      nothing is sent and the attempt is given back (`retry`): a failed read never counts as "yes";
//   7. corrected since (`corrected`): won -> the lead is not in a won stage now; stage entered -> its stage now stands before the
//      rule's stage in the business's order (forward, and lost after it, are fine); visit booked -> no linked visit is held any
//      more; visited -> no linked visit is attended;
//   8. too old for the platform: `too_old`;
//   9. no id the platform can count it by: `no_click_id`.
// Then `go` with the facts the message is built from (M16-12a builds it from a closed type). `stillGoes` reads 1, 2, 4 and 6 once
// more, right before the request. Nothing here calls out, logs or audits; click ids stay in memory.
import { visitsOfSeats } from '../../platform/booking/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { type AdSharingState, adSharingState } from '../contact/index.ts';
import {
  type InquiryResultClickIds,
  type InquiryResultFacts,
  inquiryResultFacts,
  inquiryResultSeed,
  listStages,
} from '../inquiry/index.ts';
import { AD_MATCH_KEY_MAX_AGE_MS, matchKeysPresent } from './match-keys.ts';
import { type AdResultRecord, getAdResult } from './results.ts';
import { type AdRule, rulesInForce } from './rules.ts';
import { adResultLocationOn, getAdResultSetting } from './settings.ts';
import type { AdChannel, AdMode, AdPlatform, AdResultReason } from './types.ts';

const DAY_MS = 86_400_000;

/** How old an event and a click may be for a platform. M16-12a's port gives each adapter's own; these are the defaults until then. */
export interface AdPlatformLimits {
  eventMaxAgeMs: number;
  clickMaxAgeMs: number;
}
/**
 * Meta: an event time at most 7 days back (Conversions API). Google: a conversion within 90 days of its click (offline
 * conversion import). A click id is kept 90 days after the click (inquiry/click-id-purge.ts), so no limit can be longer.
 */
export const AD_RESULT_LIMITS: Readonly<Record<AdPlatform, AdPlatformLimits>> = {
  meta: { eventMaxAgeMs: 7 * DAY_MS, clickMaxAgeMs: 90 * DAY_MS },
  google: { eventMaxAgeMs: 90 * DAY_MS, clickMaxAgeMs: 90 * DAY_MS },
};

export type AdClickIdKind = 'meta_lead_id' | 'fbc' | 'gclid' | 'gbraid' | 'wbraid' | 'ctwa_clid';
/** The one id a result is sent by; never logged. */
export interface AdClickId {
  kind: AdClickIdKind;
  value: string;
  /** when the click happened; null for a Meta lead id (it has no click) */
  clickedAt: Date | null;
}

/**
 * M16-12a part 2b: no click id, but a key the business switched on and the person has (booleans only; the hashes are made right
 * before the request, after the last look).
 */
export interface AdMatchKeys {
  kind: 'match_keys';
  phone: boolean;
  email: boolean;
  clickedAt: null;
}
/** What a result is sent by: one click id, or the person's hashed keys. */
export type AdSendKey = AdClickId | AdMatchKeys;

/**
 * The business's switches that decide which ids and keys may be used (booleans only): `phone` / `email`, a switched-on hash key the
 * person has (M16-12a part 2b); `website`, Meta's website leads switched on (M16-13c, `setting.sendWebsiteLeads`, off at first):
 * only then is an `fbc` (a stored Meta click of a website lead) used. Absent or false: not used.
 */
export interface AdSendSwitches {
  phone: boolean;
  email: boolean;
  website?: boolean | undefined;
}

/**
 * The id a platform counts a lead by, for the way it is sent, or null. Meta: the lead ads id first, then `fbc` (made from `fbclid`
 * and the click time when only that is known, in Meta's form `fb.1.<ms>.<fbclid>`); a WhatsApp ad: its click id; Google: `gclid`,
 * then `gbraid`, then `wbraid`. *
 * THE ONE PLACE that says whether a lead has a way to be sent: the consumer asks it to decide between `waiting` and `no_click_id`
 * (and which rule's way a lead can use), and `checkBeforeSending` asks it again before sending. Hashed phone or e-mail match keys,
 * which the business may switch on (`setting.sendPhoneHash`, `sendEmailHash`), are added HERE (M16-12a part 2b): `keys` says which
 * switched-on key the person has. A click id wins; with none, on the main way only (never WhatsApp), a key gives `match_keys`. A
 * lead with neither ends `no_click_id`; it is looked at again at its next event, `inquiry.click_ids_filled`, or when the business
 * switches a key on (`reopenNoClickIdRows`). A phone or e-mail added later opens nothing by itself.
 */
export function chooseClickId(
  platform: AdPlatform,
  channel: AdChannel,
  ids: InquiryResultClickIds | null,
  keys?: AdSendSwitches,
): AdSendKey | null {
  const id = clickIdOf(platform, channel, ids, keys?.website === true);
  if (id) return id;
  if (channel !== 'main' || !keys || (!keys.phone && !keys.email)) return null;
  return { kind: 'match_keys', phone: keys.phone, email: keys.email, clickedAt: null };
}

function clickIdOf(
  platform: AdPlatform,
  channel: AdChannel,
  ids: InquiryResultClickIds | null,
  website: boolean,
): AdClickId | null {
  if (!ids) return null;
  if (platform === 'meta' && channel === 'whatsapp')
    return ids.ctwaClid ? { kind: 'ctwa_clid', value: ids.ctwaClid, clickedAt: ids.waClickedAt } : null;
  if (platform === 'meta') {
    if (ids.metaLeadId) return { kind: 'meta_lead_id', value: ids.metaLeadId, clickedAt: null };
    // a website lead from a Meta ad (M16-13c): only with the business's own switch, off at first
    if (!website) return null;
    if (ids.fbc) return { kind: 'fbc', value: ids.fbc, clickedAt: ids.clickedAt };
    if (ids.fbclid && ids.clickedAt)
      return {
        kind: 'fbc',
        value: `fb.1.${ids.clickedAt.getTime()}.${ids.fbclid}`,
        clickedAt: ids.clickedAt,
      };
    return null;
  }
  if (channel !== 'main') return null;
  for (const kind of ['gclid', 'gbraid', 'wbraid'] as const) {
    const value = ids[kind];
    if (value) return { kind, value, clickedAt: ids.clickedAt };
  }
  return null;
}

/** What the message is built from (M16-12a); in memory only. */
export interface SendFacts {
  result: AdResultRecord;
  /** the row's event id (present: an erased lead never gets here) */
  eventId: string;
  mode: Exclude<AdMode, 'off'>;
  /** the rule in force found by the target: its value and currency */
  rule: AdRule;
  contactId: string;
  /** `yes` only may become "granted" for Google; `none` may be sent without it */
  sharing: Exclude<AdSharingState, 'no'>;
  /** a click id, or `match_keys` (M16-12a part 2b) */
  clickId: AdSendKey;
  sendPhoneHash: boolean;
  sendEmailHash: boolean;
  /**
   * M16-14b part 2 (decision 2): the value of the row's first attempt; a repeat carries exactly it, whatever the rule says now.
   * null: the first attempt went without a value, so a repeat goes without one too. Absent: not tried yet (or sent again by a person).
   */
  sent?: { value: number; currency: string } | null | undefined;
}

export type SendCheck =
  | { kind: 'go'; facts: SendFacts }
  /** the row ends `not_sent` with this reason */
  | { kind: 'end'; reason: AdResultReason }
  /** the business does not run now: nothing is taken and nothing is closed */
  | { kind: 'hold' }
  /** the answer to sharing could not be read: nothing is sent, the attempt is given back */
  /**
   * For M16-12a: a database error inside the read of the answer leaves THIS transaction dead (every later statement fails). Roll it
   * back and give the attempt back in a NEW transaction; never write the row's state in the transaction that returned `retry`
   * after such an error.
   */
  | { kind: 'retry' }
  /** no such row, or it is not open any more */
  | { kind: 'gone' };

export interface CheckDeps {
  /** the one answer to sharing; a test may give one that fails */
  sharing?: (tx: TenantTx, contactId: string) => Promise<AdSharingState>;
  limits?: Partial<Record<AdPlatform, AdPlatformLimits>>;
}

/** The rule in force for a row, found by platform, event and target (never by the row's rule id), for the lead's Location. */
async function ruleOf(tx: TenantTx, r: AdResultRecord, locationId: string): Promise<AdRule | undefined> {
  const rules = (await rulesInForce(tx, { platform: r.platform, event: r.event, target: r.target })).filter(
    (x) => x.locationId === null || x.locationId === locationId,
  );
  return rules.find((x) => x.channel === r.channel) ?? rules[0];
}

/**
 * 3: it happened before the business's last restore or move in. THE ONE RULE: "Send again" and the log ask it too (M16-12b), so
 * a press never opens a row this check would end.
 */
export function beforeRestore(occurredAt: Date, lastRestoreAt: Date | null): boolean {
  return lastRestoreAt !== null && occurredAt.getTime() < lastRestoreAt.getTime();
}

/** 5: it happened before going live (test mode: before test was switched on); never switched on counts as before. The one rule. */
export function beforeLive(occurredAt: Date, since: Date | null): boolean {
  return since === null || occurredAt.getTime() < since.getTime();
}

/** 4: the mode and the Location are on and a rule is in force. */
async function switchedOn(
  tx: TenantTx,
  r: AdResultRecord,
  locationId: string,
  lastRestoreAt: Date | null,
): Promise<
  | { on: false }
  | {
      on: true;
      mode: Exclude<AdMode, 'off'>;
      since: Date | null;
      rule: AdRule;
      phone: boolean;
      email: boolean;
      website: boolean;
      slowUntil: Date | null;
    }
> {
  const setting = await getAdResultSetting(tx, r.platform);
  if (setting.mode === 'off') return { on: false };
  // M16-12a: switched on before the last restore or move in counts as off, also after an older export that held no setting
  const since = setting.mode === 'live' ? setting.liveSince : setting.testSince;
  if (since === null || (lastRestoreAt !== null && since <= lastRestoreAt)) return { on: false };
  if (!(await adResultLocationOn(tx, r.platform, locationId)).enabled) return { on: false };
  const rule = await ruleOf(tx, r, locationId);
  if (!rule) return { on: false };
  return {
    on: true,
    mode: setting.mode,
    since,
    rule,
    phone: setting.sendPhoneHash,
    email: setting.sendEmailHash,
    website: r.platform === 'meta' && setting.sendWebsiteLeads,
    slowUntil: setting.slowUntil,
  };
}

/** The same check 4 for "Send again" (M16-12b): a press never opens a row whose rule, Location or platform is switched off. */
export async function resultSwitchedOn(tx: TenantTx, resultId: string): Promise<boolean> {
  const r = await getAdResult(tx, resultId);
  const lead = r && (await inquiryResultFacts(tx, r.inquiryId));
  if (!r || !lead) return false;
  return (await switchedOn(tx, r, lead.locationId, (await tenantOpenIn(tx)).lastRestoreAt)).on;
}

/** 6: the answer to sharing, or `unreadable`. */
async function sharingOf(
  tx: TenantTx,
  deps: CheckDeps,
  contactId: string,
): Promise<AdSharingState | 'unreadable'> {
  try {
    return await (deps.sharing ?? adSharingState)(tx, contactId);
  } catch {
    return 'unreadable';
  }
}

/** 7: has the lead gone back since? */
async function corrected(tx: TenantTx, r: AdResultRecord, facts: InquiryResultFacts): Promise<boolean> {
  switch (r.event) {
    case 'lead_received':
      return false;
    case 'won':
      return facts.outcome !== 'won';
    case 'stage_entered': {
      if (facts.outcome !== 'open') return false; // won or lost after it is fine
      const order = new Map((await listStages(tx)).map((s) => [s.id, s.position]));
      const now = order.get(facts.stageId);
      const wanted = r.stageId ? order.get(r.stageId) : undefined;
      return now !== undefined && wanted !== undefined && now < wanted;
    }
    case 'visit_booked':
    case 'visit_attended': {
      const visits = await visitsOfSeats(
        tx,
        facts.links.map((l) => l.attendeeId),
      );
      return r.event === 'visit_booked' ? !visits.some((v) => v.active) : !visits.some((v) => v.attended);
    }
  }
}

/** Everything read again for one row (waiting, or made `sending` by the sender's turn); the first "no" decides. */
export async function checkBeforeSending(
  tx: TenantTx,
  now: Date,
  resultId: string,
  deps: CheckDeps = {},
): Promise<SendCheck> {
  const r = await getAdResult(tx, resultId);
  if (!r || (r.state !== 'waiting' && r.state !== 'sending')) return { kind: 'gone' };
  // 1
  const tenant = await tenantOpenIn(tx);
  if (!tenant.open) return { kind: 'hold' };
  // 2
  const facts = await inquiryResultFacts(tx, r.inquiryId);
  if (!facts || r.eventId === null || !(await inquiryResultSeed(tx, r.inquiryId)))
    return { kind: 'end', reason: 'erased' };
  // 3
  if (beforeRestore(r.occurredAt, tenant.lastRestoreAt)) return { kind: 'end', reason: 'restored' };
  // 4
  const on = await switchedOn(tx, r, facts.locationId, tenant.lastRestoreAt);
  if (!on.on) return { kind: 'end', reason: 'switched_off' };
  // 5
  if (beforeLive(r.occurredAt, on.since)) return { kind: 'end', reason: 'before_live' };
  // 6
  const sharing = await sharingOf(tx, deps, facts.contactId);
  if (sharing === 'unreadable') return { kind: 'retry' };
  if (sharing === 'no') return { kind: 'end', reason: 'opted_out' };
  // 7
  if (await corrected(tx, r, facts)) return { kind: 'end', reason: 'corrected' };
  // 8 and 9
  const limits = { ...AD_RESULT_LIMITS[r.platform], ...deps.limits?.[r.platform] };
  if (now.getTime() - r.occurredAt.getTime() > limits.eventMaxAgeMs)
    return { kind: 'end', reason: 'too_old' };
  // M16-12a part 2b: which switched-on key the person has (booleans only, never a value)
  const keys: AdSendSwitches =
    on.phone || on.email
      ? await matchKeysPresent(tx, facts.contactId).then((k) => ({
          phone: on.phone && k.phone,
          email: on.email && k.email,
          website: on.website,
        }))
      : { phone: false, email: false, website: on.website };
  const clickId = chooseClickId(r.platform, r.channel, facts.clickIds, keys);
  if (clickId?.clickedAt && now.getTime() - clickId.clickedAt.getTime() > limits.clickMaxAgeMs)
    return { kind: 'end', reason: 'too_old' };
  if (
    clickId?.kind === 'match_keys' &&
    now.getTime() - r.occurredAt.getTime() > AD_MATCH_KEY_MAX_AGE_MS[r.platform]
  )
    return { kind: 'end', reason: 'too_old' };
  if (!clickId) return { kind: 'end', reason: 'no_click_id' };
  return {
    kind: 'go',
    facts: {
      result: r,
      eventId: r.eventId,
      mode: on.mode,
      rule: on.rule,
      contactId: facts.contactId,
      sharing,
      clickId,
      sendPhoneHash: on.phone,
      sendEmailHash: on.email,
    },
  };
}

/**
 * What the last look read (M16-12a part 2b): the hash switches as they are NOW (not as T1 read them), the person whose answer to
 * sharing was checked (the hashes are made for this person only, no second read of the lead), and the pace column (a stop marker
 * of operations written after T1 holds).
 */
export interface StillGoes {
  phone: boolean;
  email: boolean;
  contactId: string;
  slowUntil: Date | null;
}

/**
 * Right before the request: the business still runs, the lead still has its seed, it is still switched on in the same mode and not
 * opted out. Answers what it read, or false.
 */
export async function stillGoesNow(
  tx: TenantTx,
  facts: SendFacts,
  deps: CheckDeps = {},
): Promise<StillGoes | false> {
  const r = facts.result;
  const tenant = await tenantOpenIn(tx);
  if (!tenant.open) return false;
  const lead = await inquiryResultFacts(tx, r.inquiryId);
  if (!lead || !(await inquiryResultSeed(tx, r.inquiryId))) return false;
  const row = await getAdResult(tx, r.id);
  if (!row || row.eventId === null || (row.state !== 'waiting' && row.state !== 'sending')) return false;
  const sharing = await sharingOf(tx, deps, lead.contactId);
  if (sharing !== 'yes' && sharing !== 'none') return false;
  // the setting is read LAST (each statement sees what committed before it): the switches and the stop marker it answers are the
  // newest this look can see, nothing read before a slower statement
  const on = await switchedOn(tx, row, lead.locationId, tenant.lastRestoreAt);
  if (!on.on || on.mode !== facts.mode) return false;
  // M16-13c: website leads switched off since the turn was taken: an fbc does not leave
  if (facts.clickId.kind === 'fbc' && !on.website) return false;
  return { phone: on.phone, email: on.email, contactId: lead.contactId, slowUntil: on.slowUntil };
}

/** `stillGoesNow` as yes or no. */
export async function stillGoes(tx: TenantTx, facts: SendFacts, deps: CheckDeps = {}): Promise<boolean> {
  return (await stillGoesNow(tx, facts, deps)) !== false;
}

/**
 * Ends an open row that is not sent (`waiting`, or `sending` before its request left) with its reason. When the sender's turn is
 * given, only that turn's row is ended. A row that was tried before (`attempts` > 0) may have reached the platform once: it ends
 * `unknown` with the same reason, never `not_sent` (M16-12a). Answers whether it ended the row.
 */
export async function endOpenResult(
  tx: TenantTx,
  now: Date,
  resultId: string,
  reason: AdResultReason,
  o: { turn?: number } = {},
): Promise<boolean> {
  const r = await sql`
    update adresult.ad_result
       set state = case when attempts > 0 then 'unknown' else 'not_sent' end, reason = ${reason},
           finished_at = ${now}, lease_until = null, next_attempt_at = null
     where id = ${resultId} and state in ('waiting', 'sending')
       and (${o.turn ?? null}::int is null or turn = ${o.turn ?? null}::int)`.execute(tx.db);
  return r.numAffectedRows === 1n;
}
