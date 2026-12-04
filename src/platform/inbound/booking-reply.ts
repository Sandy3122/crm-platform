// Confirm by reply (M6-13; PADR-065 `05e` 295-297, 047, 061, owner item 5).
//
// A reminder carries two quick-reply buttons: "Confirm" and "Need to change". A tap comes back through the M4 inbound
// path as a PAYLOAD - a code we put on the button - and this file is the only place that reads it. The words a person
// types are never matched: "ok", "yes pls", "confirm" and a photo of a thumbs-up all stay ordinary messages on the
// staff thread. That is the point of the decision: a confirmation is a fact about a visit, and a guess is not a fact.
//
// What the payload carries, and why each part is there:
//   `cfm:<attendeeId>:<bookingVersion>` and `chg:<attendeeId>:<bookingVersion>`
//   * the ATTENDEE, not the Contact: a family books on one number, so the tap has to say which person it is about;
//   * the booking's VERSION at the moment the reminder left. A reschedule bumps it (platform/booking/commands.ts),
//     so a tap on yesterday's reminder for a visit that has since moved is recognised as stale instead of confirming
//     a time nobody told the patient about.
// Neither part is personal data: both are ids and a number.
//
// Who may act on a payload. A code is not proof - it can be forwarded, or replayed from another phone - so the reply
// acts only when WE sent a message about THAT booking to THE NUMBER that is replying, on the connection the reply
// arrived on (`SendPath.matchesReminder`, a constant-time compare on the keyed recipient hash). Under row level
// security another tenant's attendee, booking and attempt are all invisible, so another tenant's payload answers
// exactly like an unknown one: nothing happens and nothing is said (PADR-019/020, the 404 rule).
//
// What happens then (PADR-061: the Location's system of record decides):
//   * a Scheduling Location: the attendee is confirmed through the platform command, as a member of staff would;
//   * an EXTERNAL (Unite) Location: NOTHING is written to Unite - that stays owner item 5's decision - and staff get
//     the change entry plus one Task so a person moves the confirmation over;
//   * "Need to change": one staff Task. We never move or cancel a visit because a button was tapped.
//   * an old, cancelled or moved visit: one staff Task that says so, and no change to any record.
//
// Nothing here logs, and no answer carries a value from the message: the sender and the text are personal data.
import { audit } from '../audit/index.ts';
import { recordAttendance } from '../booking/commands.ts';
import { bookingSourceOfLocation } from '../booking/index.ts';
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { EventBus } from '../events/index.ts';
import { recordChange } from '../feed/index.ts';
import { isUuid } from '../ids.ts';
import type { WorkRegistry } from '../work/index.ts';
import type { BookingReplyPort } from './port.ts';

export type ReplyAction = 'confirm' | 'change';

const PREFIX: Record<ReplyAction, string> = { confirm: 'cfm', change: 'chg' };
/** A version is a small counter; anything longer is not one of ours. */
const VERSION = /^[0-9]{1,9}$/;

/** The payload to put on the "Confirm" button of a reminder for this attendee at this version of the visit. */
export const confirmPayload = (attendeeId: string, bookingVersion: number): string =>
  `${PREFIX.confirm}:${attendeeId}:${bookingVersion}`;
/** The payload to put on the "Need to change" button. */
export const changePayload = (attendeeId: string, bookingVersion: number): string =>
  `${PREFIX.change}:${attendeeId}:${bookingVersion}`;

export interface ParsedReply {
  readonly action: ReplyAction;
  readonly attendeeId: string;
  readonly bookingVersion: number;
}

/** Reads one of our payloads, or undefined for anything else (a template's own button, a provider code, nonsense). */
export function parseReplyPayload(payload: string | undefined): ParsedReply | undefined {
  if (payload === undefined) return undefined;
  const parts = payload.split(':');
  if (parts.length !== 3) return undefined;
  const [prefix, attendeeId, version] = parts as [string, string, string];
  const action = (Object.keys(PREFIX) as ReplyAction[]).find((a) => PREFIX[a] === prefix);
  if (!action || !isUuid(attendeeId) || !VERSION.test(version)) return undefined;
  return { action, attendeeId, bookingVersion: Number(version) };
}

/**
 * Why a reply changed nothing. Every one is a fixed code: it goes in the audit row and on the staff Task, never a
 * value from the message.
 */
export type ReplyStaleReason = 'booking_cancelled' | 'booking_moved' | 'visit_passed' | 'attendee_not_booked';

export type ReplyOutcome =
  /** the attendee is now confirmed (a Scheduling Location) */
  | { readonly kind: 'confirmed'; readonly attendeeId: string; readonly bookingId: string }
  /** already confirmed: a second tap is not an error and changes nothing */
  | { readonly kind: 'already'; readonly attendeeId: string; readonly bookingId: string }
  /** an external (Unite) Location: the Task is made, nothing is written to that system */
  | { readonly kind: 'external'; readonly attendeeId: string; readonly bookingId: string }
  /** "Need to change": a staff Task, no change to the visit */
  | { readonly kind: 'change_requested'; readonly attendeeId: string; readonly bookingId: string }
  /** the visit has changed since the reminder: staff are told, nothing is changed */
  | { readonly kind: 'stale'; readonly reason: ReplyStaleReason; readonly bookingId: string }
  /** not a reply of ours, or not from the person we messaged: nothing happens and nothing is said */
  | { readonly kind: 'ignored'; readonly reason: 'no_payload' | 'unknown' | 'not_our_message' };

export interface BookingReplyDeps {
  readonly clock: Clock;
  readonly registry: WorkRegistry;
  readonly bus: EventBus;
  /** Did we message this number about this visit on this connection? (`SendPath.matchesReminder`.) */
  readonly matchesReminder: (
    tx: TenantTx,
    a: { connectionId: string; bookingId: string; recipientDigits: string | undefined },
  ) => Promise<string | undefined>;
  /** The staff side: Tasks belong to the Task module, so they come through the port (the platform imports no module). */
  readonly port: BookingReplyPort;
}

export interface BookingReplyInput {
  readonly connectionId: string;
  /** The digits of the number that replied (no "+"), or undefined for a sender with no phone number. */
  readonly senderDigits: string | undefined;
  readonly replyPayload: string | undefined;
  readonly correlationId: string;
}

const ignored = (reason: 'no_payload' | 'unknown' | 'not_our_message'): ReplyOutcome => ({
  kind: 'ignored',
  reason,
});

/**
 * Applies one inbound reply, inside the processing transaction. Throws only on a real failure (so the entry retries);
 * a reply it may not act on answers `ignored` or `stale` and writes no change.
 */
export async function applyBookingReply(
  tx: TenantTx,
  deps: BookingReplyDeps,
  input: BookingReplyInput,
): Promise<ReplyOutcome> {
  const parsed = parseReplyPayload(input.replyPayload);
  if (!parsed) return ignored('no_payload');

  const attendee = await tx.db
    .selectFrom('platform.booking_attendee')
    .select(['id', 'booking_id', 'contact_id', 'status'])
    .where('id', '=', parsed.attendeeId)
    .executeTakeFirst();
  // an attendee of another tenant, or one that is gone, answers like an unknown one: nothing, said to nobody
  if (!attendee) return ignored('unknown');
  const booking = await tx.db
    .selectFrom('platform.booking')
    .select(['id', 'location_id', 'starts_at', 'status', 'version', 'rebooked_booking_id'])
    .where('id', '=', attendee.booking_id)
    .executeTakeFirst();
  if (!booking) return ignored('unknown');

  const attemptId = await deps.matchesReminder(tx, {
    connectionId: input.connectionId,
    bookingId: booking.id,
    recipientDigits: input.senderDigits,
  });
  if (attemptId === undefined) return ignored('not_our_message');

  const call = { tx, registry: deps.registry, correlationId: input.correlationId };
  const said = async (action: string, data: Record<string, string | number | boolean>) => {
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action,
      entityType: 'booking',
      entityId: booking.id,
      correlationId: input.correlationId,
      data: { attendee_id: attendee.id, version: booking.version, ...data },
    });
  };
  /** The visit's own history: a reply is a change to the visit that staff must be able to see afterwards. */
  const noted = async () => {
    await recordChange(tx, deps.registry, deps.clock, {
      entityType: 'booking',
      entityId: booking.id,
      entityVersion: booking.version,
      op: 'updated',
      origin: 'integration',
      correlationId: input.correlationId,
    });
  };

  // The visit as it is NOW against the reminder the person answered. A cancelled visit, one replaced by a rebooking
  // (PADR-046), one whose version has moved on (a reschedule) and one that has already started are all the same case:
  // the reminder spoke about something that is no longer true, so the reply changes nothing and a person reads it.
  const stale: ReplyStaleReason | undefined =
    booking.status === 'cancelled'
      ? 'booking_cancelled'
      : booking.rebooked_booking_id !== null || booking.version !== parsed.bookingVersion
        ? 'booking_moved'
        : new Date(booking.starts_at).getTime() <= deps.clock.now().getTime()
          ? 'visit_passed'
          : undefined;
  if (stale) {
    await deps.port.openTask({
      ...call,
      reason: 'reply_stale',
      code: stale,
      bookingId: booking.id,
      locationId: booking.location_id,
      contactId: attendee.contact_id,
      executionKey: `reply_stale:${attemptId}:${parsed.action}`,
    });
    await said('booking.reply_stale', { reason: stale, action: parsed.action });
    return { kind: 'stale', reason: stale, bookingId: booking.id };
  }

  if (parsed.action === 'change') {
    await deps.port.openTask({
      ...call,
      reason: 'reply_change',
      bookingId: booking.id,
      locationId: booking.location_id,
      contactId: attendee.contact_id,
      executionKey: `reply_change:${attemptId}`,
    });
    await noted();
    await said('booking.reply_change_requested', {});
    return { kind: 'change_requested', attendeeId: attendee.id, bookingId: booking.id };
  }

  // a second tap is the normal case (a patient taps again days later): it is not an error and changes nothing
  if (attendee.status === 'confirmed')
    return { kind: 'already', attendeeId: attendee.id, bookingId: booking.id };
  if (attendee.status !== 'booked') {
    await deps.port.openTask({
      ...call,
      reason: 'reply_stale',
      code: 'attendee_not_booked',
      bookingId: booking.id,
      locationId: booking.location_id,
      contactId: attendee.contact_id,
      executionKey: `reply_stale:${attemptId}:confirm`,
    });
    await said('booking.reply_stale', { reason: 'attendee_not_booked', action: 'confirm' });
    return { kind: 'stale', reason: 'attendee_not_booked', bookingId: booking.id };
  }

  const source = await bookingSourceOfLocation(tx, booking.location_id);
  if (source.kind !== 'scheduling') {
    // Owner item 5: a confirmation is NOT written to Unite. The attendee row belongs to that system there, so the
    // reply becomes the visit's own history plus one Task, and a person carries it over.
    await deps.port.openTask({
      ...call,
      reason: 'reply_confirm_external',
      bookingId: booking.id,
      locationId: booking.location_id,
      contactId: attendee.contact_id,
      executionKey: `reply_confirm:${attemptId}`,
    });
    await noted();
    await said('booking.reply_confirm_external', {});
    return { kind: 'external', attendeeId: attendee.id, bookingId: booking.id };
  }

  await recordAttendance(
    tx,
    {
      clock: deps.clock,
      sourceOf: () => source,
      events: { bus: deps.bus, origin: 'integration', correlationId: input.correlationId },
    },
    { bookingId: booking.id, attendeeId: attendee.id, action: 'confirm' },
  );
  await noted();
  await said('booking.attendance_confirm', { by: 'reply' });
  return { kind: 'confirmed', attendeeId: attendee.id, bookingId: booking.id };
}
