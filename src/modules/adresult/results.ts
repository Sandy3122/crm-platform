// M16-11b (plan 4.2, 4.4, 6): the send record, ONE row per lead, platform and target (a unique key of the database), so a result
// is sent at most once, also when two workers see the same event at once, two rules share a target, or a rule was removed and
// added again. The channel (`main` or `whatsapp`) is a column of the row: a row never tried takes the newer one (a WhatsApp click
// id that arrives later), and the first attempt fixes it. A row where nothing ever left us and that ended `corrected`,
// `automation_stage` or `no_click_id` may open again when the event happens again (a real "won" after a mistaken one); every
// other row stays as it is. The consumer that writes the rows (M16-11b part 2) and the sender (M16-12a) use these functions; no
// other code writes the table.
import type { TenantTx } from '../../platform/db/index.ts';
import { sql } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  type InquiryResultFacts,
  inquiryResultFacts,
  inquiryResultSeed,
  lockInquiryShared,
} from '../inquiry/index.ts';
import { eventIdOrReason } from './event-id.ts';
import {
  AD_RESULT_REOPENABLE,
  type AdChannel,
  type AdPlatform,
  type AdResultReason,
  type AdResultState,
  type AdRuleEvent,
} from './types.ts';

export interface AdResultRecord {
  id: string;
  inquiryId: string;
  platform: AdPlatform;
  channel: AdChannel;
  target: string;
  event: AdRuleEvent;
  stageId: string | null;
  ruleId: string | null;
  occurredAt: Date;
  /** null after an erasure */
  eventId: string | null;
  state: AdResultState;
  reason: AdResultReason | null;
  providerCode: string | null;
  /** shown only: an attempt can be given back */
  attempts: number;
  /** the fence: only goes up; an answer is written only by the turn that sent it */
  turn: number;
  nextAttemptAt: Date | null;
  leaseUntil: Date | null;
  firstAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  requestId: string | null;
  valueSent: string | null;
  currencySent: string | null;
  correction: 'due' | 'sent' | 'failed' | null;
  createdAt: Date;
  finishedAt: Date | null;
}

const COLUMNS = [
  'id',
  'inquiry_id',
  'platform',
  'channel',
  'target',
  'event',
  'stage_id',
  'rule_id',
  'occurred_at',
  'event_id',
  'state',
  'reason',
  'provider_code',
  'attempts',
  'turn',
  'next_attempt_at',
  'lease_until',
  'first_attempt_at',
  'last_attempt_at',
  'request_id',
  'value_sent',
  'currency_sent',
  'correction',
  'created_at',
  'finished_at',
] as const;

const date = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));
// biome-ignore lint/suspicious/noExplicitAny: a row of COLUMNS as the driver gives it
const toRecord = (r: any): AdResultRecord => ({
  id: r.id,
  inquiryId: r.inquiry_id,
  platform: r.platform,
  channel: r.channel,
  target: r.target,
  event: r.event,
  stageId: r.stage_id,
  ruleId: r.rule_id,
  occurredAt: new Date(r.occurred_at),
  eventId: r.event_id,
  state: r.state,
  reason: r.reason,
  providerCode: r.provider_code,
  attempts: r.attempts,
  turn: r.turn,
  nextAttemptAt: date(r.next_attempt_at),
  leaseUntil: date(r.lease_until),
  firstAttemptAt: date(r.first_attempt_at),
  lastAttemptAt: date(r.last_attempt_at),
  requestId: r.request_id,
  valueSent: r.value_sent === null ? null : String(r.value_sent),
  currencySent: r.currency_sent,
  correction: r.correction,
  createdAt: new Date(r.created_at),
  finishedAt: date(r.finished_at),
});

/** A row to write: waiting to be sent (at `nextAttemptAt`), or not sent with its reason. The event id is made here, from the seed. */
export type NewAdResult = {
  inquiryId: string;
  platform: AdPlatform;
  channel: AdChannel;
  target: string;
  event: AdRuleEvent;
  stageId?: string | null;
  ruleId?: string | null;
  occurredAt: Date;
} & ({ state: 'waiting'; nextAttemptAt: Date } | { state: 'not_sent'; reason: AdResultReason });

/**
 * Which stage entries (by position in `stageEntries`, oldest first, by time and then id) may open a row that ended `corrected`: the
 * entries of the event that come AFTER the last move out of it up to the moment the row ended. Compared by position, not by time
 * alone, so a real win in the same millisecond as the move back still counts, and the mistaken win before it never does; a real win
 * 300 ms before the sender noticed the mistake (the staff's command read the clock first) is after the move back and opens it.
 * When no move out is found: the entries after the moment the row ended. Visit events (booked, attended) have no such limit: their
 * moments come only from what is true now (an attended seat, a seat still held), so this answers null for them.
 */
export function reopenEntries(
  facts: Pick<InquiryResultFacts, 'stageEntries'>,
  rule: { event: AdRuleEvent; stageId?: string | null },
  endedAt: Date,
): number[] | null {
  if (rule.event !== 'won' && rule.event !== 'stage_entered') return null;
  const inEvent = (e: { toStageId: string | null; outcome: string }): boolean =>
    rule.event === 'won' ? e.outcome === 'won' : e.toStageId === rule.stageId;
  let seen = false;
  let undone = -1;
  facts.stageEntries.forEach((e, i) => {
    if (inEvent(e)) seen = true;
    else if (seen && e.changedAt <= endedAt) undone = i;
  });
  const out: number[] = [];
  facts.stageEntries.forEach((e, i) => {
    if (inEvent(e) && (undone >= 0 ? i > undone : e.changedAt > endedAt)) out.push(i);
  });
  return out;
}

export interface PutAdResultOutcome {
  id: string;
  /** `channel_changed`: a waiting row never tried took the newer channel and the rule that names it; its times stay */
  outcome: 'created' | 'reopened' | 'channel_changed' | 'kept';
  state: AdResultState;
  reason: AdResultReason | null;
}

/**
 * Writes the row of a lead, platform and target, under a share lock on the lead (taken here, through the Inquiry module):
 * - the event id is made from the lead's result seed, read under that lock. No seed row (the person was erased): the row is
 *   `not_sent` / `erased` without an id; a seed that is empty (a lead from before seeds): `not_sent` / `no_result_key`. So a row
 *   that may be sent always has its id, and an erased lead never gets one.
 * - `created`; `reopened` (the old row was never tried and ended with a reason that may open again, and the lead still has its
 *   seed); `channel_changed` (a waiting row never tried takes the newer channel with its rule); `kept` (the row stays exactly as it is).
 * Lock order, the same as an erasure's: the lead, then the record (the erasure locks the lead for update in the Inquiry module's
 * part, deletes the seed, then ends the records in this module's part). So whichever comes first, the other waits for it at the
 * lead, and neither holds a record while it waits: no deadlock. Two writers of the same row at once: the unique key makes one
 * wait for the other and then see its row. One lead per transaction: two leads of one person, locked in another order than by id,
 * could meet that person's erasure in a circle.
 */
export async function putAdResult(tx: TenantTx, now: Date, r: NewAdResult): Promise<PutAdResultOutcome> {
  if (!(await lockInquiryShared(tx, r.inquiryId))) throw new Error('ad result: the lead is not there');
  const key = eventIdOrReason(await inquiryResultSeed(tx, r.inquiryId), r.platform, r.target);
  const eventId = 'eventId' in key ? key.eventId : null;
  const want: { state: 'waiting' | 'not_sent'; reason: AdResultReason | null; nextAttemptAt: Date | null } =
    'reason' in key
      ? { state: 'not_sent', reason: key.reason, nextAttemptAt: null }
      : r.state === 'waiting'
        ? { state: 'waiting', reason: null, nextAttemptAt: r.nextAttemptAt }
        : { state: 'not_sent', reason: r.reason, nextAttemptAt: null };
  const finishedAt = want.state === 'waiting' ? null : now;
  const made = await tx.db
    .insertInto('adresult.ad_result')
    .values({
      inquiry_id: r.inquiryId,
      platform: r.platform,
      channel: r.channel,
      target: r.target,
      event: r.event,
      stage_id: r.stageId ?? null,
      rule_id: r.ruleId ?? null,
      occurred_at: r.occurredAt,
      event_id: eventId,
      state: want.state,
      reason: want.reason,
      next_attempt_at: want.nextAttemptAt,
      created_at: now,
      finished_at: finishedAt,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'inquiry_id', 'platform', 'target']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (made) return { id: made.id, outcome: 'created', state: want.state, reason: want.reason };
  const cur = await tx.db
    .selectFrom('adresult.ad_result')
    .select(['id', 'state', 'reason', 'channel', 'first_attempt_at', 'finished_at'])
    .where('inquiry_id', '=', r.inquiryId)
    .where('platform', '=', r.platform)
    .where('target', '=', r.target)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const kept = {
    id: cur.id,
    outcome: 'kept' as const,
    state: cur.state,
    reason: cur.reason as AdResultReason | null,
  };
  if (cur.first_attempt_at !== null) return kept;
  const reopens =
    eventId !== null &&
    cur.state === 'not_sent' &&
    (AD_RESULT_REOPENABLE as readonly string[]).includes(cur.reason ?? '');
  if (reopens) {
    // a decision made before the row ended brings nothing back: only a moment after the undoing move may open a corrected row
    if (cur.reason === 'corrected' && cur.finished_at !== null) {
      const facts = await inquiryResultFacts(tx, r.inquiryId);
      const allowed = facts
        ? reopenEntries(facts, { event: r.event, stageId: r.stageId ?? null }, new Date(cur.finished_at))
        : [];
      // visit events: null, no limit here (the check before sending reads what is true now); stage events: only a later entry
      if (
        allowed !== null &&
        r.occurredAt <= new Date(cur.finished_at) &&
        !allowed.some((i) => facts?.stageEntries[i]?.changedAt.getTime() === r.occurredAt.getTime())
      )
        return kept;
    }
    // the same ending again changes nothing
    if (want.state === 'not_sent' && cur.reason === want.reason) return kept;
    await tx.db
      .updateTable('adresult.ad_result')
      .set({
        channel: r.channel,
        event: r.event,
        stage_id: r.stageId ?? null,
        rule_id: r.ruleId ?? null,
        occurred_at: r.occurredAt,
        state: want.state,
        reason: want.reason,
        next_attempt_at: want.nextAttemptAt,
        finished_at: finishedAt,
      })
      .where('id', '=', cur.id)
      .execute();
    return { id: cur.id, outcome: 'reopened', state: want.state, reason: want.reason };
  }
  // only for a row that would be sent: a way that cannot send never takes a waiting row from the way that can
  if (cur.state === 'waiting' && want.state === 'waiting' && cur.channel !== r.channel) {
    await tx.db
      .updateTable('adresult.ad_result')
      .set({ channel: r.channel, event: r.event, stage_id: r.stageId ?? null, rule_id: r.ruleId ?? null })
      .where('id', '=', cur.id)
      .execute();
    return { ...kept, outcome: 'channel_changed' };
  }
  return kept;
}

/** One record; another business's answers like an unknown one. */
export async function getAdResult(tx: TenantTx, id: string): Promise<AdResultRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('adresult.ad_result')
    .select(COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRecord(r) : undefined;
}

/** The records of a lead, oldest first. */
export async function adResultsOfInquiry(tx: TenantTx, inquiryId: string): Promise<AdResultRecord[]> {
  if (!isUuid(inquiryId)) return [];
  const rows = await tx.db
    .selectFrom('adresult.ad_result')
    .select(COLUMNS)
    .where('inquiry_id', '=', inquiryId)
    .orderBy('id')
    .execute();
  return rows.map(toRecord);
}

/**
 * A record as a restore or a move loads it (plan 6): nothing old is ever sent from it. Waiting and never tried ends `not_sent` /
 * `restored`; waiting after a try, sending or checking ends `unknown` / `restored` (it may have reached the platform); a correction that was due is `failed`. The
 * pace and the lease are not exported. Final rows load as they were: they protect against a second send.
 */
export function asRestored(row: Record<string, unknown>, now: Date): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row, lease_until: null, next_attempt_at: null };
  // a waiting record that was tried before may have reached the platform once: unknown, never "not sent"
  const tried = Number(row.attempts ?? 0) > 0;
  if (row.state === 'waiting' && !tried)
    Object.assign(out, { state: 'not_sent', reason: 'restored', finished_at: now });
  else if (row.state === 'waiting' || row.state === 'sending' || row.state === 'checking')
    Object.assign(out, { state: 'unknown', reason: 'restored', finished_at: now });
  // M16-12a: a record that was being sent may have left: its first attempt is the last one when it has none yet
  if (row.state === 'sending' && (row.first_attempt_at ?? null) === null && row.last_attempt_at)
    out.first_attempt_at = row.last_attempt_at;
  if (row.correction === 'due') out.correction = 'failed';
  return out;
}

/**
 * A restore into a business that still holds records (a restore in place): its open records end like the loaded ones (waiting and
 * never tried: `not_sent` / `restored`; waiting after a try, sending or checking: `unknown` / `restored`), and a correction that was due is `failed`, so nothing from
 * before the restore is sent. Finished records stay. Safe to repeat. Answers how many records ended.
 */
export async function endOpenAfterRestore(tx: TenantTx, now: Date): Promise<number> {
  const r = await sql<{ id: string }>`
    update adresult.ad_result
       set state = case when state = 'waiting' and attempts = 0 then 'not_sent' else 'unknown' end,
           reason = 'restored', finished_at = ${now}, lease_until = null, next_attempt_at = null,
           first_attempt_at = case when state = 'sending' then coalesce(first_attempt_at, last_attempt_at)
                                   else first_attempt_at end
     where state in ('waiting', 'sending', 'checking')
    returning id`.execute(tx.db);
  await sql`update adresult.ad_result set correction = 'failed' where correction = 'due'`.execute(tx.db);
  return r.rows.length;
}
