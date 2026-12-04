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
  return automation;
}
