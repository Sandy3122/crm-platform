// The generic default words for the core records (05f §7.1 #24): Inquiry shows as "Lead", Task as "Activity".
// API and entity names stay the core names (PADR-013/014); only the words on screen change. A vertical or a
// tenant can later replace them through the seam in labels.ts. Pure data (no i18n, no DOM) so the navigation
// config and its tests can import it in plain node.

/** A message descriptor: a stable catalogue id plus the English default. Resolved at render time (labels.ts). */
export interface Msg {
  id: string;
  message: string;
}

export type EntityKey = 'contact' | 'company' | 'inquiry' | 'deal' | 'task' | 'booking';

export interface EntityLabels {
  one: Msg;
  many: Msg;
}

export const ENTITY_DEFAULTS: Record<EntityKey, EntityLabels> = {
  contact: {
    one: { id: 'entity.contact.one', message: 'Contact' },
    many: { id: 'entity.contact.many', message: 'Contacts' },
  },
  company: {
    one: { id: 'entity.company.one', message: 'Company' },
    many: { id: 'entity.company.many', message: 'Companies' },
  },
  inquiry: {
    one: { id: 'entity.inquiry.one', message: 'Lead' },
    many: { id: 'entity.inquiry.many', message: 'Leads' },
  },
  deal: {
    one: { id: 'entity.deal.one', message: 'Deal' },
    many: { id: 'entity.deal.many', message: 'Deals' },
  },
  task: {
    one: { id: 'entity.task.one', message: 'Activity' },
    many: { id: 'entity.task.many', message: 'Activities' },
  },
  booking: {
    one: { id: 'entity.booking.one', message: 'Booking' },
    many: { id: 'entity.booking.many', message: 'Bookings' },
  },
};
