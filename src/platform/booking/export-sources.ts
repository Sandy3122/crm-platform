// The booking details in the tenant export (M12-06a; PADR-030, 061): the doctor, room or chair of each visit, its slots, and
// what decides when somebody can be booked. The restore side is src/platform/restore/booking-sinks.ts.
//
// `visit_resources` and `visit_slots` have names that come after `bookings`: the files are read in the order of their names,
// each at its own moment. A visit that is moved or cancelled meanwhile then has a slot that no longer fits it, and the load sees that.
import { sql } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';

export const bookingDetailSources: readonly ExportSource[] = [
  tableSource({ entity: 'resource_types', table: 'platform.resource_type', columns: ['id', 'name'] }),
  tableSource({
    entity: 'visit_resources',
    table: 'platform.booking_resource',
    columns: ['id', 'booking_id', 'resource_id', 'created_at'],
  }),
  tableSource({
    entity: 'visit_slots',
    table: 'platform.resource_occupancy',
    columns: [
      'id',
      'resource_id',
      'kind',
      'booking_resource_id',
      'occupied',
      'active',
      'overbooked',
      'overbook_reason',
      'created_at',
    ],
    // the other kind is a hold of some minutes while somebody books
    where: sql<boolean>`t.kind = 'booking'`,
  }),
  tableSource({
    entity: 'service_eligibility',
    table: 'platform.booking_service_eligibility',
    columns: ['id', 'service_id', 'resource_type_id', 'resource_id'],
  }),
  tableSource({
    entity: 'resource_working_hours',
    table: 'platform.resource_working_hours',
    columns: ['id', 'resource_id', 'location_id', 'weekday', 'starts_at', 'ends_at'],
  }),
  tableSource({
    entity: 'resource_breaks',
    table: 'platform.resource_break',
    columns: ['id', 'resource_id', 'weekday', 'starts_at', 'ends_at'],
  }),
  tableSource({
    entity: 'resource_time_off',
    table: 'platform.resource_time_off',
    columns: ['id', 'resource_id', 'first_day', 'last_day', 'category'],
  }),
  tableSource({
    entity: 'location_opening_hours',
    table: 'platform.location_opening_hours',
    columns: ['id', 'location_id', 'weekday', 'opens_at', 'closes_at'],
  }),
  tableSource({
    entity: 'location_closures',
    table: 'platform.location_closure',
    columns: ['id', 'location_id', 'first_day', 'last_day', 'category'],
  }),
  tableSource({
    entity: 'location_booking_rules',
    table: 'platform.location_booking_rule',
    columns: ['location_id', 'slot_granularity_min', 'min_notice_min', 'max_days_ahead', 'updated_at'],
    key: [{ column: 'location_id', type: 'uuid' }],
  }),
];
