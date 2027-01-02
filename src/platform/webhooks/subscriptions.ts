// What a webhook endpoint can subscribe to (PADR-043: change types per resource type; M12-12b). The names are those of
// `GET /v1/changes`. The database checks only their shape, so a new record type needs no migration here; the list is closed
// in this file, and a new FeedEntityType or ChangeOp that is missing here does not compile.
import type { ChangeOp } from '../db/schema.ts';
import type { FeedEntityType } from '../feed/index.ts';

const RESOURCE_TYPES = {
  contact: true,
  consent: true,
  relationship: true,
  contact_merge: true,
  company: true,
  inquiry: true,
  referrer: true,
  task: true,
  deal: true,
  conversation: true,
  booking: true,
  booking_service: true,
  bookable_resource: true,
  resource_type: true,
  location_schedule: true,
  unite_connection: true,
  sync_attention_item: true,
  // nothing writes it and no client may see it: a subscription would never fire
  external_operation: false,
} as const satisfies Record<FeedEntityType, boolean>;

const CHANGE_TYPES = {
  created: true,
  updated: true,
  merged: true,
  erased: true,
  removed_from_scope: true,
  // a deleted setting (a Referrer, a booking service, resource or resource type: PADR-107 point 12), the id only
  deleted: true,
} as const satisfies Record<ChangeOp, boolean>;

const offered = (all: Record<string, boolean>) => Object.keys(all).filter((k) => all[k] === true);
export const WEBHOOK_RESOURCE_TYPES: readonly string[] = offered(RESOURCE_TYPES);
export const WEBHOOK_CHANGE_TYPES: readonly string[] = offered(CHANGE_TYPES);

export interface WebhookSubscription {
  resource_type: string;
  change_types: string[];
}

export type SubscriptionRefusal = 'empty' | 'unknown_resource_type' | 'unknown_change_type';

/** One entry per record type, both levels sorted and without repeats; or why it is refused. */
export function readSubscriptions(
  asked: readonly { resource_type: string; change_types: readonly string[] }[],
): { ok: true; subscriptions: WebhookSubscription[] } | { ok: false; code: SubscriptionRefusal } {
  const merged = new Map<string, Set<string>>();
  for (const { resource_type, change_types } of asked) {
    if (!WEBHOOK_RESOURCE_TYPES.includes(resource_type)) return { ok: false, code: 'unknown_resource_type' };
    if (change_types.length === 0) return { ok: false, code: 'empty' };
    if (!change_types.every((c) => WEBHOOK_CHANGE_TYPES.includes(c)))
      return { ok: false, code: 'unknown_change_type' };
    merged.set(resource_type, new Set([...(merged.get(resource_type) ?? []), ...change_types]));
  }
  if (merged.size === 0) return { ok: false, code: 'empty' };
  const subscriptions = [...merged]
    .map(([resource_type, types]) => ({ resource_type, change_types: [...types].sort() }))
    .sort((a, b) => (a.resource_type < b.resource_type ? -1 : 1));
  return { ok: true, subscriptions };
}
