// The record types of the change feed and the shape of one entry (PADR-043).

/** Every value the change_entry.entity_type CHECK allows (migrations 000028, 000031, 000034). A new one needs the CHECK widened first. */
export type FeedEntityType =
  | 'contact'
  | 'consent'
  | 'relationship'
  | 'contact_merge'
  | 'company'
  | 'inquiry'
  | 'referrer'
  | 'task'
  | 'deal'
  | 'conversation'
  | 'booking'
  | 'booking_service'
  | 'bookable_resource'
  | 'resource_type'
  | 'location_schedule'
  | 'unite_connection'
  | 'sync_attention_item'
  | 'external_operation';

export interface FeedEntry {
  seq: string;
  entity_type: string;
  entity_id: string;
  entity_version: string;
  op: string;
  origin: string;
  occurred_at: string;
  merged_into: string | null;
}
