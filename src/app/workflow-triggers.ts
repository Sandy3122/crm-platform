// The first real triggers (M6-22, added by the owner's answer to owner item 29 on 2026-12-03). Until now no trigger
// was registered anywhere but in test fixtures, so a workflow published on a deployed copy could never run. The
// composition root registers these, in the API and the worker alike, so the engine subscribes to the events the
// Scheduling and Contact modules already publish.
//
// PADR-051 (`05d` 81-83): a trigger is a BUSINESS EVENT, never a feed entry, and never a restore, migration, import
// or `parameter_change` write (PADR-005; `EventBus.emit` refuses those origins, and `validateTrigger` refuses such a
// trigger name).
// PADR-083: every trigger declares what to do with a late event — a creator STARTS (a reminder must survive consumer
// lag), a transition SKIPS (the record has moved on, so the old transition would act on stale data).
//
// What production already publishes (read 2026-12-04): `booking.created`, `booking.rescheduled`,
// `booking.cancelled`, `booking.rebooked` and `attendance.changed` (`src/platform/booking/commands.ts`,
// `external.ts`), `inquiry.created`, `inquiry.linked`, `inquiry.stage_changed` (the Inquiry module) and
// `message.received` (the inbound path). `contact.created` did NOT exist as a business event: the Contact module
// wrote a change-feed entry and an audit row only, so M6-22 adds it (one emit, in `createContact`).
import type { AutomationRegistry } from '../platform/automation/registry.ts';

const DAY = 86_400_000;

/**
 * A visit can be booked up to the booking rule's horizon ahead (90 days by default, `DEFAULT_BOOKING_RULES`), so a
 * step of a booking workflow stays worth running for as long as the visit can be in the future, plus a week for a
 * follow-up after it. A step with its own `dropAfterMs` overrides this; the queue drops anything later.
 */
const BOOKING_DROP_MS = 97 * DAY;
/** Nothing about a brand-new Contact is worth doing a year later; a welcome message a week late is already odd. */
const CONTACT_DROP_MS = 30 * DAY;
/** A step about a staff Task is worth a fortnight; after that the Task itself is long overdue or done. */
const TASK_DROP_MS = 14 * DAY;
/** An enquiry nobody answered for a month is a lost enquiry, not one to chase. */
const INQUIRY_DROP_MS = 30 * DAY;
/**
 * What follows a visit runs long after it: the recall of T8 waits six months and then another fortnight, so a step
 * of such a workflow stays worth running for a year and a half. A step with its own `dropAfterMs` overrides this.
 */
const AFTER_VISIT_DROP_MS = 550 * DAY;

export function registerWorkflowTriggers(automation: AutomationRegistry): AutomationRegistry {
  automation.registerTrigger({
    name: 'booking_created',
    module: 'scheduling',
    eventType: 'booking.created',
    entityType: 'booking',
    // re-checked when the step runs: the visit is still live, and it was not replaced by a rebooking
    guards: ['booking_active', 'not_rebooked'],
    expiry: { dropAfterMs: BOOKING_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a creator: the thing to look after exists, so a late event must still start the reminder (PADR-083)
    onLateEvent: 'start',
  });
  automation.registerTrigger({
    name: 'booking_rescheduled',
    module: 'scheduling',
    eventType: 'booking.rescheduled',
    entityType: 'booking',
    guards: ['booking_active', 'not_rebooked'],
    expiry: { dropAfterMs: BOOKING_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a transition: a later move has already happened, so acting on the old one would act on a time that is gone
    onLateEvent: 'skip',
  });
  automation.registerTrigger({
    name: 'booking_cancelled',
    module: 'scheduling',
    eventType: 'booking.cancelled',
    entityType: 'booking',
    // `booking_active` is deliberately NOT a guard here: this trigger is about a visit that is no longer active
    guards: ['not_rebooked'],
    // the cancellation notice is about the seat being gone, so a seat put back in the visit stops it
    seatStates: ['cancelled'],
    // a cancellation follow-up is worth a fortnight, not three months
    expiry: { dropAfterMs: 14 * DAY },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'skip',
  });
  automation.registerTrigger({
    name: 'contact_created',
    module: 'contacts',
    eventType: 'contact.created',
    entityType: 'contact',
    // a merge in progress must not be written to while the two records are being joined
    guards: ['contact_not_merging'],
    expiry: { dropAfterMs: CONTACT_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'start',
  });
  // ---- the triggers the starter automations need (M6-14) -------------------------------------------------------
  automation.registerTrigger({
    name: 'inquiry_created',
    module: 'inquiries',
    eventType: 'inquiry.created',
    entityType: 'inquiry',
    // the Inquiry's own state is re-read by every step; a merging or held Contact behind it stops the write there
    guards: ['contact_not_merging'],
    expiry: { dropAfterMs: INQUIRY_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a creator: the enquiry exists and still wants an answer, so a late event must still start the chase
    onLateEvent: 'start',
  });
  // M16-08c: "lead stage changed", from every stage move (staff, an automation, and the inactivity close with origin system).
  // "To which stage" is the condition `inquiry.stage`. A transition, so a late event skips, but only behind a newer STAGE
  // move: a field set right after the move (by staff or by "set stage, then set field") must not drop the start.
  automation.registerTrigger({
    name: 'inquiry_stage_changed',
    module: 'inquiries',
    eventType: 'inquiry.stage_changed',
    entityType: 'inquiry',
    guards: ['contact_not_merging'],
    expiry: { dropAfterMs: INQUIRY_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'skip',
    lateBy: 'same_type',
  });
  // The three attendance moves, as events about the VISIT (src/platform/booking/commands.ts): what follows a visit
  // (a check-in, a review request, a recall) needs the visit's Location, time and attendees, which a seat row has
  // not got. All three are transitions: the seat has moved on, so a late event acts on nothing.
  for (const [name, eventType, seat] of [
    ['attendee_attended', 'attendance.attended', 'attended'],
    ['attendee_no_show', 'attendance.no_show', 'no_show'],
    ['attendee_seat_cancelled', 'attendance.seat_cancelled', 'cancelled'],
  ] as const) {
    automation.registerTrigger({
      name,
      module: 'scheduling',
      eventType,
      entityType: 'booking',
      // NOT `booking_active`: all three are about a visit that is over or a seat that is gone
      guards: ['not_rebooked'],
      // the message is about THIS move, so the seat must still be in the state the move left behind
      seatStates: [seat],
      expiry: { dropAfterMs: AFTER_VISIT_DROP_MS },
      idempotencyKey: 'run_step_anchor',
      onLateEvent: 'skip',
    });
  }
  // ---- Contact and Task events beyond `contact.created` (M6-04) ------------------------------------------------
  // Published by the owning module's command in the business transaction, with ids and a version only. A Task made by
  // a workflow step or an engine notice publishes none (no bus is passed there), so no chain starts from it.
  automation.registerTrigger({
    name: 'contact_updated',
    module: 'contacts',
    eventType: 'contact.updated',
    entityType: 'contact',
    guards: ['contact_not_merging'],
    expiry: { dropAfterMs: CONTACT_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a transition: a newer change already exists, so acting on the older one would act on stale data
    onLateEvent: 'skip',
  });
  automation.registerTrigger({
    name: 'task_created',
    module: 'tasks',
    eventType: 'task.created',
    entityType: 'task',
    // knows a Task's Contact; a Task without one fails closed, so a step on it must not name this guard
    guards: ['contact_not_held'],
    expiry: { dropAfterMs: TASK_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a creator: the Task exists and still wants handling (assigning it), so a late event must still start the run
    onLateEvent: 'start',
  });
  automation.registerTrigger({
    name: 'task_completed',
    module: 'tasks',
    eventType: 'task.completed',
    entityType: 'task',
    guards: ['contact_not_held'],
    expiry: { dropAfterMs: TASK_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // a transition: a Task reopened since then has moved on
    onLateEvent: 'skip',
  });
  // ---- field changed and Task overdue (M6-04f) ------------------------------------------------------------------
  // `*.field_changed` is published by the owning module's update command only when a custom value really changed. The
  // event row has no payload, so it says neither WHICH field nor its value: a workflow that cares about one field
  // narrows with a `field` condition step (which reads the run's own record, in the run's own tenant).
  for (const [name, module, entityType] of [
    ['contact_field_changed', 'contacts', 'contact'],
    ['inquiry_field_changed', 'inquiries', 'inquiry'],
  ] as const) {
    automation.registerTrigger({
      name,
      module,
      eventType: `${entityType}.field_changed`,
      entityType,
      guards: ['contact_not_merging'],
      expiry: { dropAfterMs: entityType === 'contact' ? CONTACT_DROP_MS : INQUIRY_DROP_MS },
      idempotencyKey: 'run_step_anchor',
      // a transition: a newer change already exists, so acting on the older one would act on stale data
      onLateEvent: 'skip',
    });
  }
  // `task.overdue` is raised by the Task module's sweep (`src/modules/task/overdue.ts`), once per Task per due time
  automation.registerTrigger({
    name: 'task_overdue',
    module: 'tasks',
    eventType: 'task.overdue',
    entityType: 'task',
    // `task_still_overdue` re-reads the Task before every step: completed, cancelled or due later = the run stops
    guards: ['contact_not_held', 'task_still_overdue'],
    expiry: { dropAfterMs: TASK_DROP_MS },
    idempotencyKey: 'run_step_anchor',
    // NOT skip: the due time is marked raised before the run starts, so a skipped escalation would never come back.
    // Any newer event for the Task (a completion and a reopen) would skip it silently; the guard decides instead.
    onLateEvent: 'start',
  });
  return automation;
}
