// Confirm by reply: the composition root's half (M6-13; PADR-065, owner item 5). The rule is platform
// (src/platform/inbound/booking-reply.ts); it needs two things the platform may not reach itself:
//  * the send path's recipient match, so a reply acts only on a visit we really messaged that number about;
//  * one staff Task, which belongs to the Task module.
// The API and the worker both build this, so a reply the API stores is read by the worker with the same wiring.
//
// Choices (where the plan was silent):
//  * Task type `booking_reply` for all three reasons, with the reason in the title: one list a receptionist watches,
//    not three. The code also goes in the audit row, so a report can still tell them apart.
//  * Due at once (the clock's now): a patient who tapped "Need to change" is waiting for a call today.
//  * Origin `integration` and actor `system`: nobody signed in; the message came through the provider.

import { createTask, type TaskCtx } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { BookingReplyTaskRequest } from '../platform/inbound/port.ts';
import type { SendPath } from '../platform/messaging/send.ts';
import type { BookingReplyWiring } from '../platform/runtime/index.ts';

/** The Task type of every confirm-by-reply Task. */
export const BOOKING_REPLY_TASK_TYPE = 'booking_reply';

/** Plain words a receptionist can act on, by reason. No personal data: the Task names the visit and the Contact by id. */
const TITLES: Record<BookingReplyTaskRequest['reason'], string> = {
  reply_change: 'the patient asked to change this visit: call them',
  reply_confirm_external: 'the patient confirmed by reply: mark it confirmed in the clinic system',
  reply_stale: 'the patient replied about a visit that has changed: tell them what it is now',
};

export function createBookingReplyWiring(deps: {
  clock: Clock;
  sendPath: () => SendPath | undefined;
}): BookingReplyWiring {
  return {
    matchesReminder: async (tx, a) => {
      const send = deps.sendPath();
      // loud: a process that reads replies without the send path could not tell our message from anyone's
      if (!send) throw new Error('confirm by reply: no send path wired');
      return send.matchesReminder(tx, a);
    },
    port: {
      openTask: async (req) => {
        const c: TaskCtx = {
          tx: req.tx,
          clock: deps.clock,
          registry: req.registry,
          actor: { actorType: 'system', actorId: null, correlationId: req.correlationId },
          origin: 'integration',
        };
        await createTask(c, {
          typeCode: BOOKING_REPLY_TASK_TYPE,
          title: TITLES[req.reason],
          bookingId: req.bookingId,
          locationId: req.locationId,
          contactId: req.contactId,
          dueAt: deps.clock.now(),
          executionKey: req.executionKey,
        });
      },
    },
  };
}
