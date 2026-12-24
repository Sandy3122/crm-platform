// A clinic that was restored, moved, or taken back from a cancelled move does not open before its reminders are looked at (M12-02c;
// PADR-058 D 4). A load ends the waiting reminders, so a clinic opened without the step would remind nobody, and nobody would know.
//
// The step (src/platform/restore/reminders.ts) leaves one audit row. It counts only while nothing it was based on changed: the same
// stay in maintenance, no load begun since, no read of Unite since, no move cancelled since. Counts are compared, never clocks.
//
// Also asked here: a Location that Unite ran must be on Unite, or named by the operator. Opened without it, the CRM takes it for a
// calendar of our own, and staff book over the visits made in Unite.
//
// Any other maintenance is not concerned.
import { type AuditValue, audit } from '../audit/index.ts';
import type { HandOn } from '../automation/engine.ts';
import {
  type PassedReminder,
  passedAtOpening,
  passOverdueReminders,
  REMINDER_PASSED_AT_OPENING,
  REMINDERS_SET_UP,
} from '../automation/reminders.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { openingBegun } from './connection-gap.ts';
import { lastRestoreStay, restoresBegun, restoreUnfinished } from './restore-marker.ts';
import { notOnUnite, TENANT_UNITE_READ, UNITE_RESTORE_READ } from './unite-locations.ts';

/** What a finished step was based on. */
export interface ReminderBasis {
  mode_changes: number;
  restores: number;
  unite_reads: number;
  cancels: number;
}

export async function reminderBasis(tx: TenantTx): Promise<ReminderBasis> {
  const { mode_changes } = await tx.db
    .selectFrom('platform.tenant')
    .select('mode_changes')
    .executeTakeFirstOrThrow();
  const r = await sql<{ reads: number; cancels: number }>`
    select count(*) filter (where action in (${TENANT_UNITE_READ}, ${UNITE_RESTORE_READ}))::int as reads,
           count(*) filter (where action = 'tenant.move_cancelled')::int as cancels
      from platform.audit_log
     where data ->> 'mode_changes' = ${String(mode_changes)}
       and ((entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${TENANT_UNITE_READ})
         or (entity_type = 'location' and action = ${UNITE_RESTORE_READ} and data ->> 'tenant' = ${tx.tenantId})
         or (entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = 'tenant.move_cancelled'
             and data ->> 'side' = 'source'))`.execute(tx.db);
  return {
    mode_changes,
    restores: await restoresBegun(tx),
    unite_reads: r.rows[0]?.reads ?? 0,
    cancels: r.rows[0]?.cancels ?? 0,
  };
}

/**
 * The row of a finished step, written here and nowhere else: `remindersSetUpAt` below asks for exactly this basis, `givenToAPerson`
 * for the two lists. `counts` are for the reader of the audit log.
 */
export const recordRemindersSetUp = (
  tx: TenantTx,
  i: { at: Date; operator: string; ticket: string; correlationId: string },
  basis: ReminderBasis,
  lists: {
    /** visits */
    left_out: string[];
    by_hand: string[];
    /** inbox ids of the old clinic of a move: their sender's visit is on the call list, or the operator looked at them */
    messages_on_list?: string[];
    messages_accepted?: string[];
  },
  counts: Record<`n_${string}`, number> = {},
): Promise<void> =>
  audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: REMINDERS_SET_UP,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: i.correlationId,
    data: {
      operator: i.operator,
      ticket: i.ticket,
      at: i.at.toISOString(),
      ...counts,
      ...basis,
      ...lists,
    } satisfies Record<string, AuditValue | AuditValue[]>,
  });

/** Whether this stay in maintenance ended reminders: something was loaded, or a move away from here was cancelled. */
export const remindersConcerned = async (tx: TenantTx, basis: ReminderBasis): Promise<boolean> =>
  basis.cancels > 0 || (await lastRestoreStay(tx)) === basis.mode_changes;

/** Whether the step ran for this tenant at any time: it may be run again in a later maintenance, for example with a number again. */
export async function remindersEverSetUp(tx: TenantTx): Promise<boolean> {
  const r = await sql`
    select 1 from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${REMINDERS_SET_UP} limit 1`.execute(
    tx.db,
  );
  return r.rows.length > 0;
}

/** When the step was finished for the tenant as it is now; null: never, or something changed since. */
export async function remindersSetUpAt(tx: TenantTx, basis: ReminderBasis): Promise<Date | null> {
  const r = await sql<{ at: string | null }>`
    select max(data ->> 'at') as at from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${REMINDERS_SET_UP}
       and data @> ${JSON.stringify(basis)}::jsonb`.execute(tx.db);
  const at = r.rows[0]?.at;
  return at && !(await restoreUnfinished(tx)) ? new Date(at) : null;
}

/** Of these messages of the old clinic: the ones no step for the tenant as it is now has seen. */
export async function messagesSince(
  tx: TenantTx,
  basis: ReminderBasis,
  waiting: readonly string[],
): Promise<string[]> {
  if (waiting.length === 0) return [];
  const r = await sql<{ id: string }>`
    select distinct m.id
      from platform.audit_log a
     cross join lateral jsonb_array_elements_text(
       coalesce(a.data -> 'messages_on_list', '[]') || coalesce(a.data -> 'messages_accepted', '[]')) as m(id)
     where a.entity_type = 'tenant' and a.entity_id = ${tx.tenantId} and a.action = ${REMINDERS_SET_UP}
       and a.data @> ${JSON.stringify(basis)}::jsonb`.execute(tx.db);
  const seen = new Set(r.rows.map((x) => x.id));
  return waiting.filter((id) => !seen.has(id));
}

export type RemindersRefusal =
  /** ids: the visits still to come; their reminders are held */
  | 'reminders_not_set_up'
  /** ids: WhatsApp messages that reached the old clinic since the step; nobody has looked at them */
  | 'messages_since_reminders'
  /** ids: the Locations */
  | 'location_not_on_unite';

export interface OpeningReminders {
  /** the first opening of the target of a move */
  moveTarget: boolean;
  /** the Locations the old clinic of that move had on Unite (their ids are the same here) */
  wasOnUnite: readonly string[];
  /** inbox ids of the messages that wait in that clinic */
  waiting: readonly string[];
  /** Locations the operator named: they open as calendars of our own */
  accepted: readonly string[];
}

/** The Locations that open without Unite although it ran them, and were named. The other named ones match nothing. */
export async function openingWithoutUnite(tx: TenantTx, now: Date, o: OpeningReminders): Promise<string[]> {
  if (!o.moveTarget && !(await remindersConcerned(tx, await reminderBasis(tx)))) return [];
  const loose = await notOnUnite(tx, now, o.wasOnUnite);
  return loose.filter((id) => o.accepted.includes(id));
}

/** Why the transaction's tenant may not open yet; null: it may, or this maintenance has nothing to do with it. */
export async function remindersRefusal(
  tx: TenantTx,
  now: Date,
  o: OpeningReminders,
): Promise<{ code: RemindersRefusal; ids: string[] } | null> {
  const basis = await reminderBasis(tx);
  if (!o.moveTarget && !(await remindersConcerned(tx, basis))) return null;
  const loose = (await notOnUnite(tx, now, o.wasOnUnite)).filter((id) => !o.accepted.includes(id));
  if (loose.length > 0) return { code: 'location_not_on_unite', ids: loose };
  if (await remindersSetUpAt(tx, basis)) {
    // an opening that began can only be finished: the step cannot run any more, so there they are told (lifecycle.ts)
    const since = (await openingBegun(tx)) ? [] : await messagesSince(tx, basis, o.waiting);
    return since.length > 0 ? { code: 'messages_since_reminders', ids: since } : null;
  }
  const coming = await sql<{ id: string }>`
    select id from platform.booking where status = 'booked' and starts_at > ${now} order by starts_at, id`.execute(
    tx.db,
  );
  // nobody to remind; the target of a move is asked all the same: its old clinic may have visits that are not here
  if (coming.rows.length === 0 && !o.moveTarget) return null;
  return { code: 'reminders_not_set_up', ids: coming.rows.map((b) => b.id) };
}

/**
 * In the opening's own transaction, once nothing refuses it: a reminder that fell due since the step is not sent late, the visit is
 * printed instead. The answer holds what an earlier, stopped try found too. Null: this maintenance is not concerned.
 * `handOn` (M16-08a2): a run that ends here starts the later Setup it owes; without it such a run stops the opening loudly.
 */
export async function passAtOpening(
  tx: TenantTx,
  now: Date,
  o: OpeningReminders,
  handOn?: HandOn,
): Promise<PassedReminder[] | null> {
  const basis = await reminderBasis(tx);
  if (!o.moveTarget && !(await remindersConcerned(tx, basis))) return null;
  const since = await remindersSetUpAt(tx, basis);
  await passOverdueReminders(tx, now, REMINDER_PASSED_AT_OPENING, handOn);
  return passedAtOpening(tx, since ?? now);
}
