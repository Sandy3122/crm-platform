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

/** One entry as others see it: in the answer of `GET /v1/changes` and in a webhook. Ids, codes, a version and a time only. */
export interface PublicFeedEntry {
  resource_type: string;
  id: string;
  change_type: string;
  version: string;
  occurred_at: string;
  origin: string;
  merged_into?: string | null;
}

/** Give it an entry that came out of `visibleEntries`, never one that went in. */
export const publicEntry = (e: Omit<FeedEntry, 'seq'>): PublicFeedEntry => ({
  resource_type: e.entity_type,
  id: e.entity_id,
  change_type: e.op,
  version: e.entity_version,
  occurred_at: new Date(e.occurred_at).toISOString(),
  origin: e.origin,
  // only a merge entry carries the field; one written before the column existed says null
  ...(e.op === 'merged' ? { merged_into: e.merged_into } : {}),
});
