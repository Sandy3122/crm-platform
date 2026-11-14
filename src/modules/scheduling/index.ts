// Scheduling module: the public interface (PADR-013, 061). Configuration of services, resources, working hours,
// closures, time off and booking rules, and the pure availability computation. Booking commands live in
// src/platform/booking (A8); this module's routes call them from M2-06. Other modules use these exports, never the tables.
export {
  type AvailabilityInput,
  type AvailabilityResult,
  computeAvailability,
} from './availability/compute.ts';
export {
  DEFAULT_BOOKING_RULES,
  getBookingRules,
  getService,
  listResources,
  listServices,
  type ResourceRecord,
  type SchedulingCtx,
  type ServiceRecord,
} from './config.ts';
export { registerSchedulingPermissions, SCHEDULING_MANAGE, SCHEDULING_VIEW } from './permissions.ts';
export { registerSchedulingRoutes } from './routes.ts';
