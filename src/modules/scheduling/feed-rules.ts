// Which scheduling and booking change feed entries a caller may see (M12-11, PADR-043), for many ids at once, as each GET
// decides: a booking and a Location's schedule in their Location; a person at the Locations they work at; services and
// resource types are the tenant's, for every holder of scheduling.view. A booking does not hide with a held Contact: its GET
// answers and leaves the attendee's id out.
import type { FeedRule } from '../../platform/feed/index.ts';
import { visibleResourceIds } from './config.ts';
import { BOOKINGS_VIEW, SCHEDULING_VIEW } from './permissions.ts';

const booking: FeedRule = {
  permissions: [BOOKINGS_VIEW],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny(BOOKINGS_VIEW)) return new Set();
    const rows = await tx.db
      .selectFrom('platform.booking')
      .select(['id', 'location_id'])
      .where('id', 'in', ids)
      .execute();
    return new Set(rows.filter((r) => grants.has(BOOKINGS_VIEW, r.location_id)).map((r) => r.id));
  },
};

const tenantConfig = (table: 'platform.booking_service' | 'platform.resource_type'): FeedRule => ({
  permissions: [SCHEDULING_VIEW],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny(SCHEDULING_VIEW)) return new Set();
    const rows = await tx.db.selectFrom(table).select('id').where('id', 'in', ids).execute();
    return new Set(rows.map((r) => r.id));
  },
});

const resource: FeedRule = {
  permissions: [SCHEDULING_VIEW],
  readable: async (tx, { grants }, ids) => {
    const scope = grants.locations(SCHEDULING_VIEW);
    return scope === 'none' ? new Set() : visibleResourceIds(tx, ids, scope);
  },
};

/** The entry's id is the Location's. */
const locationSchedule: FeedRule = {
  permissions: [SCHEDULING_VIEW],
  readable: async (tx, { grants }, ids) => {
    const mine = ids.filter((id) => grants.has(SCHEDULING_VIEW, id));
    if (mine.length === 0) return new Set();
    const rows = await tx.db.selectFrom('platform.location').select('id').where('id', 'in', mine).execute();
    return new Set(rows.map((r) => r.id));
  },
};

export const schedulingFeedRules = {
  booking,
  booking_service: tenantConfig('platform.booking_service'),
  resource_type: tenantConfig('platform.resource_type'),
  bookable_resource: resource,
  location_schedule: locationSchedule,
};
