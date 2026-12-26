// M16-11b part 2 (plan 4.4): business events fill the send record. An event only WAKES this consumer; it then reads the real state
// of each lead the event names (the stage moves from `inquiry.stage_change`, the visits through the booking read function) and
// writes one row per lead, platform and target through `putAdResult`, in the transaction of `consumeOnce`. Nothing here calls out:
// sending is M16-12a.
//
// Names for the tests (settled; the test-writer uses these):
//   AD_RESULTS_EVENT_KIND = 'ad_results.event'   the work kind (pool b, priority 2, never expires, hold and hold, 10 attempts)
//   AD_RESULTS_CONSUMER   = 'ad_results'         the consumer name in `platform.processed_event` and of the subscription
//   AD_RESULTS_EVENT_TYPES                       the events it is subscribed to (also `inquiry.click_ids_filled`)
//   adResultEventKind(deps: AdResultEventDeps): WorkKind
//   subscribeAdResults(bus: EventBus): void      the subscription (the kind must be registered first)
//   leadsOfEvent(tx, { type, entityType, entityId }): Promise<string[]>   the leads an event names, by id
//   fillAdResults(tx, deps, inquiryId): Promise<FilledAdResult[]>          one lead: read, decide, write (what the kind runs)
//   decideAdResult(input: AdResultDecisionInput): NewAdResult | null       the pure decision for one rule (null: no row)
//   startOf({ setting, rule, location, lastRestoreAt }): Date | null      the start nothing older is sent from
// From checks.ts: checkBeforeSending, stillGoes, endOpenResult, AD_RESULT_LIMITS, chooseClickId (see there).
// From notice.ts: AD_RESULTS_NOTICE_KIND = 'ad_results.notice', adResultNoticeKind, queueAdResultNotice,
//   ensureAdResultRuleNotices (the hourly check; its log code in the worker is 'ad_results.rule_check_failed').
//
// The rules of the decision (plan 4.4):
// - Mode off, or the lead's Location switched off for the platform, or no rule in force for its event: no row.
// - When it happened: lead received = the lead's creation; stage entered or won = the first entry since the start; visit booked =
//   the first link; visited = the first attended linked visit, never later than now (also found at `inquiry.linked`). A row that
//   ended `corrected` and was never tried opens again only for what happened after it ended, with that new time: a real win next
//   week goes with next week's time (Meta takes events of at most 7 days back), not with the time of the mistake.
// - Start = the latest of going live (test mode: switching test on), the rule's `on_since`, the Location switch's last change and
//   the business's last restore. Something before it: `not_sent` with `before_live`, or `restored` when a restore came after it.
//   A lead that was in the stage before the start gets the same, also when it enters again.
// - A lead whose first touch is not `captured`: `imported`. A stage an automation set, while the business did not switch that on:
//   `automation_stage` (a later move by a person counts, and the row opens again).
// - A lead with nothing to send it by (`chooseClickId` finds no id for the rule's way): `not_sent` / `no_click_id` at once, so no sender
//   turn is woken; any later event of the lead, or `inquiry.click_ids_filled`, opens it when an id is usable.
// - The way: Google is always `main`; Meta by the WhatsApp ad's click id. A rule of the other way is used only when the lead has an
//   id for that way.
// - Stage moves of `restore`, `migration`, `import` and `parameter_change` count for nothing (they are never business events).
// - Waiting rows are due at "happened + the rule's waiting time", never before now; test mode has no wait.
// - Several rules with one target give one row: a waiting decision wins over one that would not send, the earliest first.
// - Several leads of one event (a group visit) are written in the order of their ids, the order an erasure locks them in.

import { seatsOfBooking, visitsOfSeats } from '../../platform/booking/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { consumeOnce, type EventBus, isEventOrigin } from '../../platform/events/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import type { WorkKind } from '../../platform/work/index.ts';
import { adSharingState } from '../contact/index.ts';
import { type InquiryResultFacts, inquiriesOfAttendees, inquiryResultFacts } from '../inquiry/index.ts';
import { type AdSendSwitches, chooseClickId } from './checks.ts';
import { matchKeysPresent } from './match-keys.ts';
import {
  type AdResultRecord,
  adResultsOfInquiry,
  type NewAdResult,
  type PutAdResultOutcome,
  putAdResult,
  reopenEntries,
} from './results.ts';
import { type AdRule, rulesInForce } from './rules.ts';
import { type AdResultSetting, adResultLocationOn, getAdResultSetting } from './settings.ts';
import { AD_PLATFORMS, type AdChannel, type AdPlatform, type AdResultReason } from './types.ts';

export const AD_RESULTS_EVENT_KIND = 'ad_results.event';
export const AD_RESULTS_CONSUMER = 'ad_results';
export const AD_RESULTS_EVENT_TYPES = [
  'inquiry.created',
  'inquiry.stage_changed',
  'inquiry.linked',
  'inquiry.click_ids_filled',
  'attendance.attended',
  'attendance.changed',
  'booking.cancelled',
] as const;

export interface AdResultEventDeps {
  clock: Clock;
  /** M16-12a: wakes the sender of a platform for a row due at `at`; absent until there is a sender */
  wake?: ((tx: TenantTx, platform: AdPlatform, at: Date) => Promise<void>) | undefined;
}

/** One row the consumer wrote or kept; the target stays in memory, never in a log line. */
export interface FilledAdResult extends PutAdResultOutcome {
  platform: AdPlatform;
  ruleId: string;
}

/** The leads an event names, by id: a lead's own events, or the leads linked to a visit's seats. */
export async function leadsOfEvent(
  tx: TenantTx,
  ev: { type: string; entityType: string; entityId: string },
): Promise<string[]> {
  if (!(AD_RESULTS_EVENT_TYPES as readonly string[]).includes(ev.type)) return [];
  if (ev.entityType === 'inquiry') return [ev.entityId];
  if (ev.entityType === 'booking_attendee') return inquiriesOfAttendees(tx, [ev.entityId]);
  if (ev.entityType === 'booking') return inquiriesOfAttendees(tx, await seatsOfBooking(tx, ev.entityId));
  return [];
}

const latest = (...ds: (Date | null | undefined)[]): Date | null => {
  const ts = ds.filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
  return ts.length === 0 ? null : new Date(Math.max(...ts));
};

/** The start of a rule: nothing that happened before it is sent. Null when the platform is off. */
export function startOf(i: {
  setting: Pick<AdResultSetting, 'mode' | 'liveSince' | 'testSince'>;
  rule: Pick<AdRule, 'onSince'>;
  location: { changedAt: Date | null };
  lastRestoreAt: Date | null;
}): Date | null {
  const since =
    i.setting.mode === 'live' ? i.setting.liveSince : i.setting.mode === 'test' ? i.setting.testSince : null;
  if (since === null) return null;
  return latest(since, i.rule.onSince, i.location.changedAt, i.lastRestoreAt);
}

/** A visit seat as the decision needs it. */
export interface DecisionVisit {
  attendeeId: string;
  /** the seat is still held: neither the seat nor the visit is cancelled */
  active: boolean;
  attended: boolean;
  attendedAt: Date | null;
}

export interface AdResultDecisionInput {
  now: Date;
  facts: InquiryResultFacts;
  visits: readonly DecisionVisit[];
  rule: AdRule;
  setting: AdResultSetting;
  location: { changedAt: Date | null };
  lastRestoreAt: Date | null;
  /**
   * When the row of this target ended `corrected` without ever being tried: only these stage entries (positions in
   * `facts.stageEntries`, see `reopenEntries`) can open it again, and its time is the new one (a real win next week is sent with
   * next week's time, not the mistaken one's). Null or absent: no limit (also always for visit events).
   */
  reopenEntries?: readonly number[] | null;
  /**
   * M16-12a part 2b: which key the business switched on AND the person has (booleans only): with no click id, such a lead waits to
   * be matched by its hashes instead of ending `no_click_id`. Absent: none.
   */
  keys?: AdSendSwitches | undefined;
  /**
   * M16-13b: the person said no to sharing (`adSharingState` is `no`, a retention hold included). Only read here for a lead with
   * nothing to send it by: it then ends `opted_out`, the truthful reason, instead of `no_click_id`. Absent or false: not known to be
   * no (the check before sending reads it again for every row that waits).
   */
  optedOut?: boolean | undefined;
}

/** A stage move counts when a person, an integration or the system made it; the four origins that are never events count for nothing. */
const counts = (origin: string): boolean => origin === 'created' || isEventOrigin(origin);

/**
 * The row one rule asks for, or null when its event has not happened (or the platform is off). Pure: every fact is given.
 */
export function decideAdResult(i: AdResultDecisionInput): NewAdResult | null {
  const { facts, rule, setting, now } = i;
  const start = startOf(i);
  if (start === null) return null;
  // the moments the event happened, oldest first, with who made a stage move
  let moments: { at: Date; byAutomation: boolean; entry?: number }[];
  switch (rule.event) {
    case 'lead_received':
      moments = [{ at: facts.createdAt, byAutomation: false }];
      break;
    case 'stage_entered':
    case 'won':
      moments = facts.stageEntries
        .map((e, entry) => ({ e, entry }))
        .filter(({ e }) => counts(e.origin))
        .filter(({ e }) => (rule.event === 'won' ? e.outcome === 'won' : e.toStageId === rule.stageId))
        .map(({ e, entry }) => ({ at: e.changedAt, byAutomation: e.origin === 'automation', entry }));
      break;
    case 'visit_booked': {
      // only a link whose seat is still held counts: a cancelled seat, or one the EMR took back, is not a booked visit
      const held = new Set(i.visits.filter((v) => v.active).map((v) => v.attendeeId));
      moments = facts.links
        .filter((l) => held.has(l.attendeeId))
        .map((l) => ({ at: l.linkedAt, byAutomation: false }));
      break;
    }
    case 'visit_attended': {
      const linked = new Set(facts.links.map((l) => l.attendeeId));
      const times = i.visits
        .filter((v) => linked.has(v.attendeeId) && v.attended && v.attendedAt !== null)
        .map((v) => Math.min((v.attendedAt as Date).getTime(), now.getTime()));
      moments = times.map((t) => ({ at: new Date(t), byAutomation: false }));
      break;
    }
  }
  if (moments.length === 0) return null;
  moments.sort((a, b) => a.at.getTime() - b.at.getTime());
  const base = {
    inquiryId: facts.inquiryId,
    platform: rule.platform,
    channel: rule.channel,
    target: rule.target,
    event: rule.event,
    stageId: rule.event === 'stage_entered' ? rule.stageId : null,
    ruleId: rule.id,
  };
  const notSent = (at: Date, reason: AdResultReason): NewAdResult => ({
    ...base,
    occurredAt: at,
    state: 'not_sent',
    reason,
  });
  const first = moments[0] as { at: Date; byAutomation: boolean };
  if (facts.provenance !== null && facts.provenance !== 'captured') return notSent(first.at, 'imported');
  // before the start, also when it happened again since: nothing older than going live is sent
  if (first.at < start)
    return notSent(
      first.at,
      i.lastRestoreAt !== null && first.at < i.lastRestoreAt ? 'restored' : 'before_live',
    );
  // a row that ended corrected opens again only for what happened after it ended
  const allowed = i.reopenEntries ?? null;
  const fresh =
    allowed === null ? moments : moments.filter((m) => m.entry !== undefined && allowed.includes(m.entry));
  if (fresh.length === 0) return null;
  const counted = fresh.find((m) => !m.byAutomation || setting.automationStages);
  if (!counted) return notSent((fresh[0] as { at: Date }).at, 'automation_stage');
  // nothing to send it by: ended at once, so no sender turn is woken for it; it opens when an id is usable (`chooseClickId` is the
  // one place that says so, the check before sending asks it too)
  if (chooseClickId(rule.platform, rule.channel, facts.clickIds, i.keys) === null)
    return notSent(counted.at, i.optedOut ? 'opted_out' : 'no_click_id');
  const due =
    setting.mode === 'test'
      ? now
      : new Date(Math.max(now.getTime(), counted.at.getTime() + rule.waitMinutes * 60_000));
  return { ...base, occurredAt: counted.at, state: 'waiting', nextAttemptAt: due };
}

/**
 * A row of this target that ended `corrected` without ever being tried opens again only for the stage entries after the move that
 * undid the event (null: no such row, or a visit event, which has no limit: its moments are only what is true now).
 */
const reopenEntriesOf = (
  rows: readonly AdResultRecord[],
  facts: InquiryResultFacts,
  rule: AdRule,
): number[] | null => {
  const r = rows.find((x) => x.platform === rule.platform && x.target === rule.target);
  return r && r.state === 'not_sent' && r.reason === 'corrected' && r.firstAttemptAt === null && r.finishedAt
    ? reopenEntries(facts, rule, r.finishedAt)
    : null;
};

/**
 * The way this lead is sent: Google always the main way; Meta by a WhatsApp ad's click id, or (M16-13b) a lead whose first touch is a
 * WhatsApp ad without one (its WhatsApp rule then ends `no_click_id` and says so; the click joins later through
 * `inquiry.click_ids_filled`), or the main way for every other lead.
 */
const channelOf = (platform: AdPlatform, facts: InquiryResultFacts): AdChannel =>
  platform === 'meta' && (facts.clickIds?.ctwaClid || facts.whatsappAd === true) ? 'whatsapp' : 'main';

/** Of several decisions for one target: a waiting one wins, the earliest first; else the earliest that would not send. */
function pick(ds: readonly NewAdResult[]): NewAdResult | undefined {
  const byTime = [...ds].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  return byTime.find((d) => d.state === 'waiting') ?? byTime[0];
}

/**
 * One lead: its facts, the rules in force and the settings, then one row per platform and target. In the caller's transaction (the
 * one of `consumeOnce`); `putAdResult` takes the share lock on the lead. A lead the business does not have writes nothing.
 */
export async function fillAdResults(
  tx: TenantTx,
  deps: AdResultEventDeps,
  inquiryId: string,
): Promise<FilledAdResult[]> {
  const now = deps.clock.now();
  // a business that does not use this reads two small rows and writes nothing
  const settings: AdResultSetting[] = [];
  for (const platform of AD_PLATFORMS) {
    const setting = await getAdResultSetting(tx, platform);
    if (setting.mode !== 'off') settings.push(setting);
  }
  if (settings.length === 0) return [];
  const facts = await inquiryResultFacts(tx, inquiryId);
  if (!facts) return [];
  const out: FilledAdResult[] = [];
  let tenant: { lastRestoreAt: Date | null } | undefined;
  let visits: DecisionVisit[] | undefined;
  let existing: AdResultRecord[] | undefined;
  let present: { phone: boolean; email: boolean } | undefined;
  // M16-13b: the person's answer to sharing, read once and only when a rule finds nothing to send the lead by; unreadable counts as
  // not known (such a row sends nothing either way)
  let optedOut: boolean | undefined;
  const optedOutNow = async (): Promise<boolean> => {
    if (optedOut === undefined)
      optedOut = await adSharingState(tx, facts.contactId).then(
        (x) => x === 'no',
        () => false,
      );
    return optedOut;
  };
  for (const setting of settings) {
    const { platform } = setting;
    // M16-12a part 2b: a switched-on key the person has (booleans only)
    // M16-13c: and whether Meta's website leads are switched on (an fbc is used only then)
    const website = platform === 'meta' && setting.sendWebsiteLeads;
    let keys: AdSendSwitches = { phone: false, email: false, website };
    if (setting.sendPhoneHash || setting.sendEmailHash) {
      present ??= await matchKeysPresent(tx, facts.contactId);
      keys = {
        phone: setting.sendPhoneHash && present.phone,
        email: setting.sendEmailHash && present.email,
        website,
      };
    }
    const location = await adResultLocationOn(tx, platform, facts.locationId);
    if (!location.enabled) continue;
    const rules = (await rulesInForce(tx, { platform })).filter(
      (r) => r.locationId === null || r.locationId === facts.locationId,
    );
    if (rules.length === 0) continue;
    tenant ??= await tenantOpenIn(tx);
    if (rules.some((r) => r.event === 'visit_attended' || r.event === 'visit_booked'))
      visits ??= await visitsOfSeats(
        tx,
        facts.links.map((l) => l.attendeeId),
      );
    // one row per target: the rules of the lead's own way first (a WhatsApp ad's lead by the WhatsApp rule)
    const way = channelOf(platform, facts);
    existing ??= await adResultsOfInquiry(tx, facts.inquiryId);
    const byTarget = new Map<string, AdRule[]>();
    for (const r of rules) byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r]);
    for (const group of byTarget.values()) {
      const own = group.filter((r) => r.channel === way);
      // a rule of the other way only when the lead can really be sent that way (it has an id for it)
      const usable =
        own.length > 0
          ? own
          : group.filter((r) => chooseClickId(platform, r.channel, facts.clickIds, keys) !== null);
      if (usable.some((r) => chooseClickId(platform, r.channel, facts.clickIds, keys) === null))
        await optedOutNow();
      const decisions = usable
        .map((rule) =>
          decideAdResult({
            now,
            facts,
            visits: visits ?? [],
            rule,
            setting,
            location: { changedAt: location.changedAt },
            lastRestoreAt: tenant?.lastRestoreAt ?? null,
            reopenEntries: reopenEntriesOf(existing ?? [], facts, rule),
            keys,
            optedOut,
          }),
        )
        .filter((d): d is NewAdResult => d !== null);
      const d = pick(decisions);
      if (!d) continue;
      const put = await putAdResult(tx, now, d);
      out.push({ ...put, platform, ruleId: d.ruleId as string });
      if (d.state === 'waiting' && put.state === 'waiting' && put.outcome !== 'kept')
        await deps.wake?.(tx, platform, d.nextAttemptAt);
    }
  }
  return out;
}

/** The consumer: pool b, priority 2, never expires, held in maintenance and suspension, 10 attempts, platform operations. */
export function adResultEventKind(deps: AdResultEventDeps): WorkKind {
  return {
    name: AD_RESULTS_EVENT_KIND,
    pool: 'b',
    priority: 2,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason:
        'a lead event must reach the send record, however late; the record itself decides what is too old',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'business_event' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const eventId = d.refId;
      return ctx.inTenant(async (tx) => {
        const r = await sql<{ type: string; entity_type: string; entity_id: string }>`
          select type, entity_type, entity_id from platform.business_event where id = ${eventId}`.execute(
          tx.db,
        );
        const ev = r.rows[0];
        if (!ev) return { status: 'dead' as const, errorCode: 'event_not_found' };
        await consumeOnce(tx, AD_RESULTS_CONSUMER, eventId, async () => {
          const leads = await leadsOfEvent(tx, {
            type: ev.type,
            entityType: ev.entity_type,
            entityId: ev.entity_id,
          });
          // in the order of their ids: the order an erasure of their person locks them in
          for (const id of [...leads].sort()) await fillAdResults(tx, deps, id);
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/** The subscription of the consumer; its kind must be registered first (the API queues it, the worker runs it). */
export function subscribeAdResults(bus: EventBus): void {
  bus.subscribe({
    consumer: AD_RESULTS_CONSUMER,
    eventTypes: [...AD_RESULTS_EVENT_TYPES],
    kind: AD_RESULTS_EVENT_KIND,
  });
}
