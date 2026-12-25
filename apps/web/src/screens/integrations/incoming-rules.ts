// The pure rules of the Incoming webhooks page (M16-07, A4), without React or words so they run in plain node
// (incoming-rules.test.ts). They follow the API of lead sources (api/openapi.yaml, tag Integrations); the server decides.
// Nothing here holds a lead's value: a field path, a count, a code and a time at most.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `?source=` is an id and nothing else: anything else is ignored and the list is shown. */
export const isSourceId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

export const SOURCE_PARAM = 'source';
export const TAB_PARAM = 'tab';
export const INCOMING_PATH = '/integrations/incoming';
export const ATTENTION_TAB = 'attention';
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
}

/** The ETag of a lead source is its version in quotes. */
export const etagOf = (version: number): string => `"${version}"`;

/** The address a tool sends to: this app's own address, then the route and the public id. */
export const addressOf = (origin: string, publicId: string): string =>
  `${origin}/v1/public/lead-sources/${encodeURIComponent(publicId)}`;

export type SourceState = 'waiting_for_test' | 'needs_mapping' | 'active' | 'paused' | 'paused_no_secret';

/**
 * What the person is told about a source. `testing` with no test yet waits for one; with a test it needs its map.
 * A paused source with no secret is one that came back from a restore or a move (they come back paused, without a
 * secret): a new secret is made before it is switched on.
 */
export function sourceState(s: SourceFacts): SourceState {
  if (s.status === 'active') return 'active';
  if (s.status === 'paused') return s.secrets.length === 0 ? 'paused_no_secret' : 'paused';
  return s.tests_received === 0 ? 'waiting_for_test' : 'needs_mapping';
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
export const entryStatus = (value: string): EntryStatus =>
  ENTRY_STATUSES.find((s) => s === value) ?? 'unknown';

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
