// The rules of the Webhooks screen (M12-15), as plain functions so they can be checked in plain node. The server stays
// the one enforcement point (permissions, limits, the address check): these only decide what the screen offers and how it
// reads what the API answered. Nothing here touches a secret, an address or a name beyond what it is handed.
import type { components } from '@/api/schema.gen';

export type Endpoint = components['schemas']['WebhookEndpoint'];
export type Health = components['schemas']['WebhookEndpointHealth'];
export type Delivery = components['schemas']['WebhookDelivery'];
export type Subscription = components['schemas']['WebhookSubscription'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `?endpoint=` value is an id and nothing else: anything else is ignored and the list is shown. */
export const isEndpointId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

/** The contract's record types (`x-extensible-enum`: a type added later is still shown, in plain words). */
export const RESOURCE_TYPES = [
  'contact',
  'consent',
  'relationship',
  'contact_merge',
  'company',
  'inquiry',
  'referrer',
  'task',
  'deal',
  'conversation',
  'booking',
  'booking_service',
  'bookable_resource',
  'resource_type',
  'location_schedule',
  'unite_connection',
  'sync_attention_item',
] as const;

/** The change types, in the order people read them. */
export const CHANGE_TYPES = ['created', 'updated', 'merged', 'erased', 'removed_from_scope'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** The ones a receiver that keeps copies needs, or it is never told to delete them (the contract says so). */
export const KEEP_COPY_TYPES: readonly ChangeType[] = ['merged', 'erased', 'removed_from_scope'];

/** At most 50 subscriptions (the contract). */
export const MAX_SUBSCRIPTIONS = 50;
export const NAME_MAX = 100;
export const URL_MAX = 2048;
/** Deliveries stay readable, and replayable, for this many days (the change feed's window). */
export const FEED_DAYS = 30;
/** The longest a failing endpoint is tried before it is paused (M12-14: ten attempts over at most 91 hours). */
export const PAUSE_AFTER_HOURS = 91;
/** A replaced key keeps signing for this long (M12-12b). */
export const OVERLAP_HOURS = 24;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What the screen shows for an endpoint. A disabled client comes first: nothing is sent for it, whatever `state` says. */
export type Shown = 'healthy' | 'failing' | 'paused' | 'disabled' | 'client_disabled';

export const shownState = (e: Pick<Endpoint, 'state' | 'service_client_status'>): Shown =>
  e.service_client_status === 'disabled' ? 'client_disabled' : e.state;

/** The `If-Match` value: the API's `etag` field is the bare value, the header needs it quoted. */
export const ifMatchOf = (e: Pick<Endpoint, 'etag'>): string => `"${e.etag}"`;

/** Enable again is for an endpoint that stopped by itself (paused or turned off by a 410), and only while its client lives. */
export const canEnable = (e: Pick<Endpoint, 'state' | 'service_client_status'>): boolean => {
  const s = shownState(e);
  return s === 'paused' || s === 'disabled';
};

/** A test message and a replay go out only while the endpoint takes messages (the API says 400 otherwise). */
export const takesMessages = (e: Pick<Endpoint, 'state' | 'service_client_status'>): boolean => {
  const s = shownState(e);
  return s === 'healthy' || s === 'failing';
};

/** A replay is offered for a change that was not delivered, while the endpoint takes messages and the change is in the feed. */
export function canReplay(
  endpoint: Pick<Endpoint, 'state' | 'service_client_status'>,
  delivery: Pick<Delivery, 'kind' | 'state' | 'created_at'>,
  now: number,
): boolean {
  if (delivery.kind !== 'change' || delivery.state !== 'dead' || !takesMessages(endpoint)) return false;
  const made = Date.parse(delivery.created_at);
  return Number.isFinite(made) && now - made < FEED_DAYS * DAY;
}

/** Dead deliveries that cannot be replayed only because the endpoint is off: the page says to enable it first. */
export const replayNeedsEnable = (
  endpoint: Pick<Endpoint, 'state' | 'service_client_status'>,
  deliveries: readonly Pick<Delivery, 'kind' | 'state'>[],
): boolean => canEnable(endpoint) && deliveries.some((d) => d.kind === 'change' && d.state === 'dead');

/** The latest moment a failing endpoint is paused, if nothing succeeds. Null when nothing is owed. */
export function pausedAtLatest(health: Pick<Health, 'state' | 'failing_since'>): number | null {
  if (health.state !== 'failing' || !health.failing_since) return null;
  const since = Date.parse(health.failing_since);
  return Number.isFinite(since) ? since + PAUSE_AFTER_HOURS * HOUR : null;
}

/** A replaced key that still signs: the second key, and only until its time is over. */
export function replacedKey(endpoint: Pick<Endpoint, 'keys'>, now: number) {
  const key = endpoint.keys[1];
  if (!key?.expires_at) return null;
  return Date.parse(key.expires_at) > now ? key : null;
}

/* ---- the answer time ---- */

/** Under 20 answers the contract gives the slowest of them, not the 95th percentile: the screen says so. */
export const SMALL_SAMPLE = 20;

export type AnswerTime =
  | { kind: 'none' }
  | { kind: 'slowest'; ms: number; sample: number }
  | { kind: 'p95'; ms: number; sample: number };

export function answerTime(
  health: Pick<Health, 'response_time_p95_ms' | 'response_time_sample'>,
): AnswerTime {
  const ms = health.response_time_p95_ms;
  if (ms === null || health.response_time_sample === 0) return { kind: 'none' };
  return health.response_time_sample < SMALL_SAMPLE
    ? { kind: 'slowest', ms, sample: health.response_time_sample }
    : { kind: 'p95', ms, sample: health.response_time_sample };
}

/** A receiver that takes 5 seconds or longer is held to one request at a time (M12-13): the screen marks it slow. */
export const SLOW_MS = 5000;
export const isSlow = (ms: number): boolean => ms >= SLOW_MS;

/** 850 ms, 1.2 s: milliseconds under a second, seconds with one decimal above. Plain digits; the screen formats the number. */
export function splitDuration(ms: number): { unit: 'ms' | 's'; value: number } {
  return ms < 1000 ? { unit: 'ms', value: Math.round(ms) } : { unit: 's', value: Math.round(ms / 100) / 10 };
}

/* ---- the form ---- */

/** The record types the form has chosen, each with its change types. A type that is not chosen is not in it. */
export type Picked = Record<string, ChangeType[]>;

export function pickedFrom(subscriptions: readonly Subscription[]): Picked {
  const picked: Picked = {};
  for (const s of subscriptions) {
    const known = CHANGE_TYPES.filter((c) => s.change_types.includes(c));
    // a change type this screen does not know is kept as it came, so editing never drops what it cannot name
    const extra = s.change_types.filter((c) => !(CHANGE_TYPES as readonly string[]).includes(c));
    picked[s.resource_type] = [...known, ...extra] as ChangeType[];
  }
  return picked;
}

/** Choosing a record type starts with every change type: a receiver that keeps copies must hear of a merge or an erasure. */
export const withType = (picked: Picked, type: string, on: boolean): Picked => {
  const { [type]: _gone, ...rest } = picked;
  return on ? { ...rest, [type]: [...CHANGE_TYPES] } : rest;
};

export function withChange(picked: Picked, type: string, change: ChangeType, on: boolean): Picked {
  const current = picked[type];
  if (!current) return picked;
  const next = CHANGE_TYPES.filter((c) => (c === change ? on : current.includes(c)));
  const extra = current.filter((c) => !(CHANGE_TYPES as readonly string[]).includes(c));
  return { ...picked, [type]: [...next, ...extra] as ChangeType[] };
}

export type SubscriptionProblem = 'none' | 'empty_type';

/** At least one record type, and each chosen one needs at least one change type. */
export function checkPicked(picked: Picked): SubscriptionProblem | null {
  const types = Object.keys(picked);
  if (types.length === 0) return 'none';
  return types.some((t) => (picked[t]?.length ?? 0) === 0) ? 'empty_type' : null;
}

/** The body for the API: the contract's order of record types first, then any other type that came with the endpoint. */
export function toSubscriptions(picked: Picked): Subscription[] {
  const known = (RESOURCE_TYPES as readonly string[]).filter((r) => r in picked);
  const rest = Object.keys(picked).filter((r) => !(RESOURCE_TYPES as readonly string[]).includes(r));
  return [...known, ...rest].map((resource_type) => ({
    resource_type,
    change_types: [...(picked[resource_type] ?? [])],
  }));
}

export const sameSubscriptions = (a: Picked, b: Picked): boolean =>
  JSON.stringify(toSubscriptions(a)) === JSON.stringify(toSubscriptions(b));

export type NameProblem = 'required' | 'too_long';
export const checkName = (name: string): NameProblem | null => {
  const n = name.trim();
  if (n.length === 0) return 'required';
  return n.length > NAME_MAX ? 'too_long' : null;
};

export type AddressProblem = 'required' | 'too_long' | 'not_https';

/**
 * An early check, only for the plain mistakes (empty, no https). The server owns the real rule (port 443, a host name
 * with public addresses, no user info) and its answer is what the person reads.
 */
export function checkAddress(text: string): AddressProblem | null {
  const u = text.trim();
  if (u.length === 0) return 'required';
  if (u.length > URL_MAX) return 'too_long';
  return /^https:\/\//i.test(u) ? null : 'not_https';
}

/** The address was changed on an edit: the screen then says what a new address does. */
export const addressChanged = (before: string, now: string): boolean => before.trim() !== now.trim();

/** A cap read from GET /v1/usage: how many endpoints exist and how many the plan allows. Null when unknown. */
export interface Cap {
  current: number;
  max: number;
}

export function capOf(
  limits: readonly { name: string; current?: number | null; effective: number }[],
): Cap | null {
  const l = limits.find((x) => x.name === 'webhook_endpoints');
  if (!l || l.current === null || l.current === undefined) return null;
  return { current: l.current, max: l.effective };
}

export const capReached = (cap: Cap | null): boolean => cap !== null && cap.current >= cap.max;

/** The client choices of the add form: active clients only (a disabled client cannot take an endpoint). */
export const activeClients = <T extends { status: string }>(clients: readonly T[]): T[] =>
  clients.filter((c) => c.status === 'active');
