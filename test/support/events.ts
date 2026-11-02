// Booking commands need the event bus and an origin (S17-40: required, so a route cannot forget to report a change).
import type { BookingEvents } from '../../src/platform/booking/commands.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';

/** A bus with no subscribers: the event is stored with the change, nothing consumes it. */
export const testEvents = (origin: BookingEvents['origin'] = 'user'): BookingEvents => ({
  bus: new EventBus(new WorkRegistry(), systemClock),
  origin,
  correlationId: uuidv7(),
});
