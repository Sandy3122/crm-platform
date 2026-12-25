// The pure rules of the Incoming webhooks page (M16-07, A4), without React or words so they run in plain node
// (incoming-rules.test.ts). They follow the API of lead sources (api/openapi.yaml, tag Integrations); the server decides.
// Nothing here holds a lead's value: a field path, a count, a code and a time at most.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `?source=` is an id and nothing else: anything else is ignored and the list is shown. */
export const isSourceId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

export const SOURCE_PARAM = 'source';
export const INCOMING_PATH = '/integrations/incoming';
/** The one place of the leads that did not arrive: the Needs attention page, its "leads" tab. */
export const ATTENTION_PATH = '/integrations/attention';
export const LEADS_TAB = 'leads';
export const MAX_SOURCES = 100;
export const MAX_PATH = 200;
export const MAX_MAPPINGS = 300;
/** a test is asked about every 5 seconds while the page waits for it (and not while the tab is hidden) */
export const POLL_MS = 5000;

export type Status = 'testing' | 'active' | 'paused';

export interface SourceFacts {
  status: Status;
  secrets: readonly { expires_at: string | null }[];
  tests_received: number;
  last_received_at: string | null;
  last_refused_at: string | null;
  last_refused_code: string | null;
  warnings?: readonly string[];
}

/** The ETag of a lead source is its version in quotes. */
export const etagOf = (version: number): string => `"${version}"`;

/** The address a tool sends to: this app's own address, then the route and the public id. */
export const addressOf = (origin: string, publicId: string): string =>
  // a repeated create may answer with an empty public id: there is no address to show then
  publicId === '' ? '' : `${origin}/v1/public/lead-sources/${encodeURIComponent(publicId)}`;

export type SourceState =
  | 'waiting_for_test'
  | 'needs_mapping'
  | 'ready'
  | 'active'
  | 'paused'
  | 'paused_no_secret';

/**
 * What the person is told about a source. `testing` with no test yet waits for one; with a test and a warning it needs its
 * map; with a test and no warning it is ready to switch on.
 * A paused source with no secret is one that came back from a restore or a move (they come back paused, without a
 * secret): a new secret is made before it is switched on.
 */
export function sourceState(s: SourceFacts): SourceState {
  if (s.status === 'active') return 'active';
  if (s.status === 'paused') return s.secrets.length === 0 ? 'paused_no_secret' : 'paused';
  if (s.tests_received === 0) return 'waiting_for_test';
  return (s.warnings ?? []).length === 0 ? 'ready' : 'needs_mapping';
}

export type Refusal = 'wrong_secret' | 'paused' | 'too_large' | 'other';

/**
 * The last refusal to show, or null. It is shown while it is newer than the last proven delivery: once a good delivery
 * arrives after it, the page no longer calls the source failing.
 */
export function lastRefusal(s: SourceFacts): { code: Refusal; at: string } | null {
  if (!s.last_refused_at) return null;
  if (s.last_received_at && Date.parse(s.last_received_at) >= Date.parse(s.last_refused_at)) return null;
  const code: Refusal =
    s.last_refused_code === 'wrong_secret' ||
    s.last_refused_code === 'paused' ||
    s.last_refused_code === 'too_large'
      ? s.last_refused_code
      : 'other';
  return { code, at: s.last_refused_at };
}

/** A replaced secret that still works (it has an end time), and the current one. */
export function secretsOf<T extends { expires_at: string | null }>(
  secrets: readonly T[],
): {
  current: T | null;
  replaced: T | null;
} {
  return {
    current: secrets.find((x) => x.expires_at === null) ?? null,
    replaced: secrets.find((x) => x.expires_at !== null) ?? null,
  };
}

/** The warnings the server names; a code this version does not know is still counted, worded in general. */
export const KNOWN_WARNINGS = [
  'no_contact_field',
  'id_field_is_contact',
  'id_field_not_in_test',
  'no_test_received',
] as const;
export type KnownWarning = (typeof KNOWN_WARNINGS)[number];
export const warningKind = (code: string): KnownWarning | 'other' =>
  KNOWN_WARNINGS.find((k) => k === code) ?? 'other';

/** A path the person typed for a field name that is hidden. */
export type PathCheck = 'ok' | 'required' | 'tooLong';
export function checkPath(text: string): PathCheck {
  const p = text.trim();
  if (p === '') return 'required';
  return p.length > MAX_PATH ? 'tooLong' : 'ok';
}

export type Kind = 'contact' | 'inquiry_field' | 'location' | 'consent' | 'ignore' | 'visit';
export interface Mapping {
  path: string;
  kind: Kind;
  target: unknown;
}
export interface TestField {
  path: string;
  type: string;
  values: readonly string[] | null;
  mapping: { kind: Kind; target: unknown } | null;
  automatic: string | null;
}

export interface FieldRow {
  path: string;
  /** the type of the last test's value; null for a path that only the map names (typed by hand, or from an old test) */
  type: string | null;
  values: readonly string[] | null;
  mapping: { kind: Kind; target: unknown } | null;
  automatic: string | null;
}

/**
 * The rows of the field step: every path of the last test, then the paths only the saved map names (a path typed by hand
 * is one). The saved map decides a row's mapping, because the test is read through the map of its moment.
 */
export function fieldRows(test: readonly TestField[], map: readonly Mapping[]): FieldRow[] {
  const mapped = new Map(map.map((m) => [m.path, m]));
  const rows: FieldRow[] = test.map((f) => {
    const m = mapped.get(f.path);
    return {
      path: f.path,
      type: f.type,
      values: f.values,
      mapping: m ? { kind: m.kind, target: m.target } : f.mapping,
      automatic: f.automatic,
    };
  });
  const seen = new Set(test.map((f) => f.path));
  for (const m of map) {
    if (seen.has(m.path)) continue;
    rows.push({
      path: m.path,
      type: null,
      values: null,
      mapping: { kind: m.kind, target: m.target },
      automatic: null,
    });
  }
  return rows;
}

/** The whole map after one path is set (`next`) or taken out (null). The API replaces the map, so every other path is sent again. */
export function mappingsAfter(
  map: readonly Mapping[],
  path: string,
  next: { kind: Kind; target: Record<string, unknown> } | null,
): { path: string; kind: Kind; target: Record<string, unknown> }[] {
  const others = map
    .filter((m) => m.path !== path)
    .map((m) => ({ path: m.path, kind: m.kind, target: (m.target ?? {}) as Record<string, unknown> }));
  return next ? [...others, { path, kind: next.kind, target: next.target }] : others;
}

export type BodyState = 'kept' | 'unreadable' | 'deleted';

export type EntryStatus = 'needs_action' | 'waiting' | 'in_progress' | 'unknown';
export const ENTRY_STATUSES: readonly EntryStatus[] = ['needs_action', 'waiting', 'in_progress', 'unknown'];
export const entryStatus = (value: string, reason?: string | null): EntryStatus =>
  // a repeat with other content waits for a person's decision: it is "Needs you", whatever the queue calls it
  reason === 'repeat_with_other_content'
    ? 'needs_action'
    : (ENTRY_STATUSES.find((s) => s === value) ?? 'unknown');

/** The days left before a kept delivery is deleted (rounded up), 0 when it is today, null when it is gone. */
export function daysKept(keptUntil: string | null, now: number): number | null {
  if (keptUntil === null) return null;
  const left = Date.parse(keptUntil) - now;
  return left <= 0 ? 0 : Math.ceil(left / 86_400_000);
}

/** Only the entries of one source (the detail page), or all of them (the list's tab). */
export function ofSource<T extends { lead_source_id: string | null }>(
  rows: readonly T[],
  sourceId: string | null,
): T[] {
  return sourceId === null ? [...rows] : rows.filter((r) => r.lead_source_id === sourceId);
}

/** More deliveries wait than the list read (the API gives at most 100 over all incoming webhooks): one source's may be missing. */
export const isTruncated = (list: { data: readonly unknown[]; total: number } | undefined): boolean =>
  list !== undefined && list.total > list.data.length;

/** The key part of the last test's read: a new test makes a new read of its fields and of the map. */
export const testStamp = (s: { tests_received: number; last_test_at: string | null }): string =>
  `${s.tests_received}:${s.last_test_at ?? ''}`;

/** The first-test refresh stops after this long (30 minutes) and offers "Check again". */
export const POLL_STOP_MS = 30 * 60_000;

/** How long until the next ask for a first test: every POLL_MS while it waits and the window is open, else never. */
export const pollDelay = (waiting: boolean, sinceMs: number): number | false =>
  waiting && sinceMs < POLL_STOP_MS ? POLL_MS : false;

/**
 * A refused whole-map save names the mapping it is about by its place in the list that was sent (`mappings/3/target`):
 * the path of that mapping, or null when the field does not point into the list.
 */
export function pathOfRefusal(field: string, sent: readonly { path: string }[]): string | null {
  const m = /^mappings\/(\d+)(?:\/|$)/.exec(field);
  if (!m) return null;
  return sent[Number(m[1])]?.path ?? null;
}
