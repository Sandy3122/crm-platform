// The lead sources of a business: its incoming webhooks (M16-05 part 05a; PADR-037, 043, 045, 101). A website builder, a form
// tool or a booking tool sends its leads to `/v1/public/lead-sources/{public id}` and proves itself with a secret (part 05b).
//
// Rules:
//   * The public id is made here, never chosen by a caller: 32 random base64url characters (192 bits). It only selects the
//     source; the secret proves the sender (PADR-101 point 3).
//   * The secret is a row of platform.webhook_key with the source as its owner: reserve, bind, rotate with a 24-hour overlap,
//     "stop the old one now" and the sweep are the outgoing webhooks' own code (src/platform/webhooks/key-rows.ts).
//   * A new source starts in `testing`. `removed` is the way out: every key ends at once and the row stays, so maps and history
//     keep it; a removed source answers like an unknown one.
//   * Every call runs in the caller's tenant transaction (RLS): another tenant's source is not found, like an unknown one.
//   * Audit rows hold ids and codes only: never the public id, the name, a path, a value or a secret reference.
import { randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { LeadSourceCategory, LeadSourceStatus } from '../db/schema.ts';
import { isUuid } from '../ids.ts';
import { bindKey, endKeysOf, endOverlapOf, rotateKeyOf } from '../webhooks/key-rows.ts';
import type { WorkRegistry } from '../work/index.ts';
import { CLICK_ID_NAMES } from './click-ids.ts';
import {
  clearUnmappedOfField,
  listFieldMappings,
  type MapTarget,
  parseTarget,
  removeFieldMapping,
  setFieldMapping,
} from './form-map-store.ts';
import { STANDARD_FIELDS } from './form-mapping.ts';
import { readLeadSourceBody } from './lead-source-body.ts';
import { looksPersonal } from './lead-source-names.ts';
import { keepableUnmapped, leafName } from './lead-source-processing.ts';

/** Against runaway creation (the plan's "Privacy and abuse"); removed sources do not count. */
export const MAX_LEAD_SOURCES = 100;
export const DEFAULT_LEAD_SOURCE_RATE = 600;
export const MAX_LEAD_SOURCE_RATE = 6_000;
/** The last test's values are shown at most this long, even when their deletion is late. */
export const TEST_VALUES_KEPT_MS = 24 * 3_600_000;

export const LEAD_SOURCE_CATEGORIES: readonly LeadSourceCategory[] = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
];

export interface LeadSourceDeps {
  clock: Clock;
  registry: WorkRegistry;
}

export interface LeadSourceActor {
  kind: 'membership' | 'service_client';
  id: string;
  correlationId: string;
}

export interface LeadSourceKeyView {
  id: string;
  created_at: string;
  /** null: the current secret; else the replaced one, which works until then */
  expires_at: string | null;
}

export interface LeadSourceView {
  id: string;
  name: string;
  /** the id in the address; for staff with the right to manage integrations only */
  public_id: string;
  location_id: string;
  source_category: LeadSourceCategory;
  status: Exclude<LeadSourceStatus, 'removed'>;
  id_path: string | null;
  rate_limit_per_minute: number;
  keys: LeadSourceKeyView[];
  tests_received: number;
  last_test_at: string | null;
  last_received_at: string | null;
  last_refused_at: string | null;
  last_refused_code: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

/** Why a command was not done. `not_found` is never used for another tenant's source: that is a plain null. */
export type LeadSourceRefusal = 'limit_reached' | 'location_not_found' | 'key_overlap_active';
export class LeadSourceRefused extends Error {
  readonly code: LeadSourceRefusal;
  constructor(code: LeadSourceRefusal) {
    super(`lead source: ${code}`);
    this.code = code;
  }
}

const iso = (d: Date | string) => new Date(d).toISOString();

const COLUMNS = [
  'id',
  'name',
  'public_id',
  'location_id',
  'source_category',
  'status',
  'id_path',
  'rate_limit_per_minute',
  'tests_received',
  'test_at',
  'last_received_at',
  'last_refused_at',
  'last_refused_code',
  'version',
  'created_at',
  'updated_at',
] as const;

async function views(tx: TenantTx, now: Date, id?: string): Promise<LeadSourceView[]> {
  const rows = await tx.db
    .selectFrom('inbound.lead_source')
    .select([...COLUMNS])
    .where('status', '<>', 'removed')
    .$if(id !== undefined, (q) => q.where('id', '=', id as string))
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  if (rows.length === 0) return [];
  const keys = await tx.db
    .selectFrom('platform.webhook_key')
    .select(['id', 'lead_source_id', 'created_at', 'retire_at'])
    .where(
      'lead_source_id',
      'in',
      rows.map((r) => r.id),
    )
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .orderBy(sql`retire_at desc nulls first`)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    public_id: r.public_id,
    location_id: r.location_id,
    source_category: r.source_category,
    status: r.status as LeadSourceView['status'],
    id_path: r.id_path,
    rate_limit_per_minute: r.rate_limit_per_minute,
    keys: keys
      .filter((k) => k.lead_source_id === r.id)
      .map((k) => ({
        id: k.id,
        created_at: iso(k.created_at),
        expires_at: k.retire_at === null ? null : iso(k.retire_at),
      })),
    tests_received: r.tests_received,
    last_test_at: r.test_at === null ? null : iso(r.test_at),
    last_received_at: r.last_received_at === null ? null : iso(r.last_received_at),
    last_refused_at: r.last_refused_at === null ? null : iso(r.last_refused_at),
    last_refused_code: r.last_refused_code,
    version: r.version,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  }));
}

/** Oldest first; removed sources are not listed. */
export const listLeadSources = (tx: TenantTx, now: Date): Promise<LeadSourceView[]> => views(tx, now);

/** Null for an unknown, malformed, removed or another tenant's id. */
export async function getLeadSource(tx: TenantTx, id: string, now: Date): Promise<LeadSourceView | null> {
  return isUuid(id) ? ((await views(tx, now, id))[0] ?? null) : null;
}

/** The source locked for this change (a second writer waits, then sees the first one's version); null as `getLeadSource`. */
export async function lockLeadSource(tx: TenantTx, id: string, now: Date): Promise<LeadSourceView | null> {
  if (!isUuid(id)) return null;
  const row = await tx.db
    .selectFrom('inbound.lead_source')
    .select('id')
    .where('id', '=', id)
    .where('status', '<>', 'removed')
    .forNoKeyUpdate()
    .executeTakeFirst();
  return row ? getLeadSource(tx, id, now) : null;
}

const auditAs = (
  tx: TenantTx,
  actor: LeadSourceActor,
  action: string,
  id: string,
  data?: Record<string, string | number | boolean | null | string[]>,
) =>
  audit(tx, {
    actorType: actor.kind,
    actorId: actor.id,
    action: `lead_source.${action}`,
    entityType: 'lead_source',
    entityId: id,
    correlationId: actor.correlationId,
    ...(data ? { data } : {}),
  });

async function written(tx: TenantTx, id: string, now: Date): Promise<LeadSourceView> {
  const view = await getLeadSource(tx, id, now);
  if (!view) throw new Error('lead source: not readable after its own write');
  return view;
}

/** One of this tenant's Locations. */
async function locationHere(tx: TenantTx, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const r = await tx.db.selectFrom('platform.location').select('id').where('id', '=', id).executeTakeFirst();
  return r !== undefined;
}

export interface NewLeadSource {
  name: string;
  locationId: string;
  /** the reserved key (`reserveKey`, its secret stored) that becomes the source's first secret */
  keyId: string;
  sourceCategory?: LeadSourceCategory | undefined;
  idPath?: string | null | undefined;
  rateLimitPerMinute?: number | undefined;
}

/** The checks of `createLeadSource` without its write: run before a secret is made, so a refused request leaves nothing behind. */
export async function checkNewLeadSource(tx: TenantTx, locationId: string): Promise<void> {
  if (!(await locationHere(tx, locationId))) throw new LeadSourceRefused('location_not_found');
  const used = await tx.db
    .selectFrom('inbound.lead_source')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('status', '<>', 'removed')
    .executeTakeFirstOrThrow();
  if (Number(used.n) >= MAX_LEAD_SOURCES) throw new LeadSourceRefused('limit_reached');
}

/**
 * A new source in `testing`, with a public id made here and the reserved key as its secret. At most MAX_LEAD_SOURCES that are
 * not removed, counted under one lock per tenant held to the commit: of two requests at once the second counts the first.
 */
export async function createLeadSource(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  input: NewLeadSource,
): Promise<LeadSourceView> {
  if (!(await locationHere(tx, input.locationId))) throw new LeadSourceRefused('location_not_found');
  await sql`select pg_advisory_xact_lock(hashtextextended('lead-sources:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
  const used = await tx.db
    .selectFrom('inbound.lead_source')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('status', '<>', 'removed')
    .executeTakeFirstOrThrow();
  if (Number(used.n) >= MAX_LEAD_SOURCES) throw new LeadSourceRefused('limit_reached');
  const now = deps.clock.now();
  const row = await tx.db
    .insertInto('inbound.lead_source')
    .values({
      name: input.name,
      public_id: randomBytes(24).toString('base64url'),
      location_id: input.locationId,
      ...(input.sourceCategory ? { source_category: input.sourceCategory } : {}),
      status: 'testing',
      id_path: input.idPath ?? null,
      rate_limit_per_minute: input.rateLimitPerMinute ?? DEFAULT_LEAD_SOURCE_RATE,
      test_fields: null,
      test_values: null,
      test_at: null,
      last_received_at: null,
      last_refused_at: null,
      last_refused_code: null,
      created_at: now,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await bindKey(tx, input.keyId, { leadSourceId: row.id }, 'v1', now);
  await auditAs(tx, actor, 'created', row.id, {
    location_id: input.locationId,
    source_category: input.sourceCategory ?? 'website',
    key_id: input.keyId,
  });
  return written(tx, row.id, now);
}

export interface LeadSourceChange {
  name?: string | undefined;
  locationId?: string | undefined;
  sourceCategory?: LeadSourceCategory | undefined;
  idPath?: string | null | undefined;
  rateLimitPerMinute?: number | undefined;
  /** `testing`, `active` (switched on) or `paused`; removal is `removeLeadSource` */
  status?: Exclude<LeadSourceStatus, 'removed'> | undefined;
}

/** `cur` from `lockLeadSource`. What is already so is no change: no new version and no audit row. */
export async function changeLeadSource(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  cur: LeadSourceView,
  change: LeadSourceChange,
): Promise<LeadSourceView> {
  const now = deps.clock.now();
  const set: {
    name?: string;
    location_id?: string;
    source_category?: LeadSourceCategory;
    id_path?: string | null;
    rate_limit_per_minute?: number;
    status?: LeadSourceStatus;
  } = {};
  if (change.name !== undefined && change.name !== cur.name) set.name = change.name;
  if (change.locationId !== undefined && change.locationId !== cur.location_id) {
    if (!(await locationHere(tx, change.locationId))) throw new LeadSourceRefused('location_not_found');
    set.location_id = change.locationId;
  }
  if (change.sourceCategory !== undefined && change.sourceCategory !== cur.source_category)
    set.source_category = change.sourceCategory;
  if (change.idPath !== undefined && change.idPath !== cur.id_path) set.id_path = change.idPath;
  if (change.rateLimitPerMinute !== undefined && change.rateLimitPerMinute !== cur.rate_limit_per_minute)
    set.rate_limit_per_minute = change.rateLimitPerMinute;
  if (change.status !== undefined && change.status !== cur.status) set.status = change.status;
  const changed = Object.keys(set);
  if (changed.length === 0) return cur;
  await tx.db
    .updateTable('inbound.lead_source')
    .set((eb) => ({ ...set, updated_at: now, version: eb('version', '+', 1) }))
    .where('id', '=', cur.id)
    .execute();
  await auditAs(tx, actor, 'changed', cur.id, {
    changed,
    ...(set.status ? { status: set.status, was: cur.status } : {}),
    ...(set.location_id ? { location_id: set.location_id } : {}),
    ...(set.source_category ? { source_category: set.source_category } : {}),
  });
  return written(tx, cur.id, now);
}

const bump = (tx: TenantTx, id: string, now: Date) =>
  tx.db
    .updateTable('inbound.lead_source')
    .set((eb) => ({ updated_at: now, version: eb('version', '+', 1) }))
    .where('id', '=', id)
    .execute();

/**
 * The reserved key becomes the current secret at once; the one it replaces works 24 hours more. Null for a source that is not
 * this tenant's (or removed); refused while a replaced key still works ("stop the old one now" first).
 */
export async function rotateLeadSourceKey(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  sourceId: string,
  keyId: string,
): Promise<LeadSourceView | null> {
  const now = deps.clock.now();
  const cur = await lockLeadSource(tx, sourceId, now);
  if (!cur) return null;
  if (cur.keys.some((k) => k.expires_at !== null)) throw new LeadSourceRefused('key_overlap_active');
  const previous = await rotateKeyOf(tx, deps, { leadSourceId: cur.id }, keyId, 'v1', actor.correlationId);
  await bump(tx, cur.id, now);
  await auditAs(tx, actor, 'key_rotated', cur.id, { key_id: keyId, previous_key_id: previous });
  return written(tx, cur.id, now);
}

/** The replaced secret stops now (a leak). Without one the source is unchanged. Null as `rotateLeadSourceKey`. */
export async function endLeadSourceOverlap(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  sourceId: string,
): Promise<LeadSourceView | null> {
  const now = deps.clock.now();
  const cur = await lockLeadSource(tx, sourceId, now);
  if (!cur) return null;
  const ended = await endOverlapOf(tx, deps, { leadSourceId: cur.id }, actor.correlationId);
  if (ended.length === 0) return cur;
  await bump(tx, cur.id, now);
  await auditAs(tx, actor, 'overlap_ended', cur.id, { previous_key_id: ended[0] ?? null });
  return written(tx, cur.id, now);
}

/**
 * Gone for every caller at the commit: `removed`, every secret ends now and the sweep removes them right after. The row, its
 * map and its history stay. False for a source that is not this tenant's (or already removed).
 */
export async function removeLeadSource(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  sourceId: string,
): Promise<boolean> {
  const now = deps.clock.now();
  const cur = await lockLeadSource(tx, sourceId, now);
  if (!cur) return false;
  await tx.db
    .updateTable('inbound.lead_source')
    .set((eb) => ({
      status: 'removed' as const,
      test_fields: null,
      test_values: null,
      test_at: null,
      updated_at: now,
      version: eb('version', '+', 1),
    }))
    .where('id', '=', cur.id)
    .execute();
  await endKeysOf(tx, deps, { leadSourceId: cur.id }, actor.correlationId);
  await auditAs(tx, actor, 'removed', cur.id, { was: cur.status });
  return true;
}

// ---------- the last test ----------

export interface LeadSourceTestView {
  /** field paths and their types, as the last test came */
  fields: unknown;
  /** its values: null once the map was saved, after 24 hours (even when the deletion is late), or when there were none */
  values: unknown;
  at: string;
}

/** The last test of a source; null when none came or the source is not here. */
export async function lastLeadSourceTest(
  tx: TenantTx,
  sourceId: string,
  now: Date,
): Promise<LeadSourceTestView | null> {
  if (!isUuid(sourceId)) return null;
  const r = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['test_fields', 'test_values', 'test_at'])
    .where('id', '=', sourceId)
    .where('status', '<>', 'removed')
    .executeTakeFirst();
  if (!r || r.test_at === null) return null;
  const fresh = now.getTime() - new Date(r.test_at).getTime() < TEST_VALUES_KEPT_MS;
  return { fields: r.test_fields, values: fresh ? r.test_values : null, at: iso(r.test_at) };
}

/** The values of the last test go (the map was saved, or their 24 hours are over); the field names stay. */
export async function forgetLeadSourceTestValues(tx: TenantTx, sourceId: string): Promise<void> {
  await tx.db
    .updateTable('inbound.lead_source')
    .set({ test_values: null })
    .where('id', '=', sourceId)
    .where('test_values', 'is not', null)
    .execute();
}

// ---- part 05c: the settings (the last test read through the map, the whole map, warnings) ----------------------------

/** One field of the last test as the settings show it. */
export interface LeadSourceTestField {
  path: string;
  type: string;
  /** null: not shown (gone, older than 24 hours, the caller may not read Contacts, or a value that may hold a click id) */
  values: string[] | null;
  /** the business's mapping of this path, if any */
  mapping: MapTarget | null;
  /** without a mapping: what the platform does with it by itself (`contact`: a standard key; `visit`: a URL value or click id) */
  automatic: 'contact' | 'visit' | null;
}

export interface LeadSourceTestRead {
  at: string | null;
  fields: LeadSourceTestField[];
  /** names left out because they look like a phone number or an e-mail address (their path can be typed by hand) */
  hidden: number;
  valuesShown: boolean;
}

const STANDARD_KEYS = new Set(Object.keys(STANDARD_FIELDS));
const URL_VALUE = /^utm_[a-z0-9_]{1,59}$/;

/** What the platform does with a path that has no mapping. */
function automaticOf(path: string): LeadSourceTestField['automatic'] {
  if (STANDARD_KEYS.has(path.trim().toLowerCase())) return 'contact';
  const leaf = leafName(path);
  return CLICK_ID_NAMES.has(leaf) || URL_VALUE.test(leaf) ? 'visit' : null;
}

/** The stored test fields (lead-source-accept.ts `testCapture`): the paths, and the count of the names left out. */
function storedTestFields(raw: unknown): { fields: { path: string; type: string }[]; hidden: number } {
  const fields: { path: string; type: string }[] = [];
  let hidden = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== 'object' || item === null) continue;
    const { path, type, hidden: n } = item as { path?: unknown; type?: unknown; hidden?: unknown };
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) hidden += n;
    else if (typeof path === 'string' && path !== '') {
      // read again with today's rule: a name kept before it was tightened is left out here too
      if (looksPersonal(path)) hidden += 1;
      else fields.push({ path, type: typeof type === 'string' ? type : 'text' });
    }
  }
  return { fields, hidden };
}

/** The current mappings of a source, by path. */
async function mappingsByPath(tx: TenantTx, sourceId: string): Promise<Map<string, MapTarget>> {
  const rows = await listFieldMappings(tx, { leadSourceId: sourceId }, sourceId);
  return new Map(rows.map((m) => [m.fieldKey, m.target]));
}

/**
 * The last test of a source read through its map: each path with its type, its mapping and, for a caller who may read Contacts,
 * its values while they are kept (until the map is saved, at most 24 hours). Values that may carry a click id are never shown.
 * Null for a source that is not this tenant's (or removed).
 */
export async function readLeadSourceTest(
  tx: TenantTx,
  sourceId: string,
  now: Date,
  opts: { withValues: boolean },
): Promise<LeadSourceTestRead | null> {
  if (!isUuid(sourceId)) return null;
  const r = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['test_fields', 'test_values', 'test_at'])
    .where('id', '=', sourceId)
    .where('status', '<>', 'removed')
    .executeTakeFirst();
  if (!r) return null;
  if (r.test_at === null) return { at: null, fields: [], hidden: 0, valuesShown: false };
  const stored = storedTestFields(r.test_fields);
  const fresh = now.getTime() - new Date(r.test_at).getTime() < TEST_VALUES_KEPT_MS;
  const rawValues = opts.withValues && fresh && r.test_values !== null ? (r.test_values as unknown) : null;
  const values =
    typeof rawValues === 'object' && rawValues !== null ? (rawValues as Record<string, unknown>) : null;
  const fields = throughMap(await mappingsByPath(tx, sourceId), stored.fields, values);
  return { at: iso(r.test_at), fields, hidden: stored.hidden, valuesShown: values !== null };
}

/**
 * Field paths as the settings show them, with the source's mapping of each. `values` null: none shown; a value that may hold a
 * click id is never shown. The caller has left out the names that look like a phone number or an e-mail address.
 */
function throughMap(
  maps: Map<string, MapTarget>,
  fields: readonly { path: string; type: string }[],
  values: Record<string, unknown> | null,
): LeadSourceTestField[] {
  return fields.map((f): LeadSourceTestField => {
    const own = values && Object.hasOwn(values, f.path) ? values[f.path] : undefined;
    const list = Array.isArray(own) ? own.filter((v): v is string => typeof v === 'string') : null;
    const clickId = CLICK_ID_NAMES.has(leafName(f.path));
    return {
      path: f.path,
      type: f.type,
      values: values === null || clickId ? null : (list ?? []).filter(keepableUnmapped),
      mapping: maps.get(f.path) ?? null,
      automatic: maps.has(f.path) ? null : automaticOf(f.path),
    };
  });
}

/** What a stuck webhook lead holds, for staff who repair the map (M16-05 part 05c). */
export interface StuckLeadFields {
  /** `kept`: read now; `unreadable`: kept but cannot be read; `deleted`: gone (made into records, dismissed, or day 30) */
  body: 'kept' | 'unreadable' | 'deleted';
  fields: LeadSourceTestField[];
  hidden: number;
  valuesShown: boolean;
}

/**
 * The kept delivery of a webhook entry, read now through its source's map as it is now: paths, types, mappings and, only when
 * `withValues`, its values. Names that look like a phone number or an e-mail address are left out and counted. In the caller's
 * tenant transaction; the entry was found there. Nothing is logged: the values are a person's data.
 */
export async function readStuckLeadFields(
  tx: TenantTx,
  entry: { inboxId: string; leadSourceId: string | null },
  opts: { withValues: boolean },
): Promise<StuckLeadFields> {
  const row = await tx.db
    .selectFrom('inbound.hosted_submission')
    .select(['raw_body', 'content_type'])
    .where('inbox_id', '=', entry.inboxId)
    .executeTakeFirst();
  if (!row?.raw_body) return { body: 'deleted', fields: [], hidden: 0, valuesShown: false };
  const read = await readLeadSourceBody(Buffer.from(row.raw_body), row.content_type);
  if (read.kind !== 'read') return { body: 'unreadable', fields: [], hidden: 0, valuesShown: false };
  const kept = read.fields.filter((f) => !looksPersonal(f.path));
  const values: Record<string, string[]> | null = opts.withValues ? Object.create(null) : null;
  if (values) for (const f of kept) values[f.path] = [...f.values];
  const maps = entry.leadSourceId
    ? await mappingsByPath(tx, entry.leadSourceId)
    : new Map<string, MapTarget>();
  return {
    body: 'kept',
    fields: throughMap(maps, kept, values),
    hidden: read.fields.length - kept.length,
    valuesShown: values !== null,
  };
}

export interface LeadSourceMapEntry {
  path: string;
  target: MapTarget;
}

/** The map of a source, oldest key order (by path). */
export const listLeadSourceMap = (tx: TenantTx, sourceId: string) =>
  listFieldMappings(tx, { leadSourceId: sourceId }, sourceId);

/**
 * The whole map of a source is replaced (`cur` from `lockLeadSource`): paths not named lose their mapping, named ones get theirs,
 * their listed answers go, and the values of the last test go too (they are shown only until the map is saved). A new version
 * of the source and one audit row with counts only (never a path). The targets were checked by the caller (Locations, fields).
 */
export async function saveLeadSourceMap(
  tx: TenantTx,
  deps: LeadSourceDeps,
  actor: LeadSourceActor,
  cur: LeadSourceView,
  entries: readonly LeadSourceMapEntry[],
): Promise<LeadSourceView> {
  const now = deps.clock.now();
  const source = { leadSourceId: cur.id };
  const wanted = new Set(entries.map((e) => e.path));
  let removed = 0;
  for (const m of await listFieldMappings(tx, source, cur.id))
    if (!wanted.has(m.fieldKey) && (await removeFieldMapping(tx, source, cur.id, m.fieldKey))) removed += 1;
  for (const e of entries) {
    await setFieldMapping(tx, source, cur.id, e.path, e.target, now);
    await clearUnmappedOfField(tx, source, cur.id, e.path);
  }
  await forgetLeadSourceTestValues(tx, cur.id);
  await bump(tx, cur.id, now);
  await auditAs(tx, actor, 'map_saved', cur.id, { mapped: entries.length, removed });
  return written(tx, cur.id, now);
}

/** Never a refusal: what may surprise the business, shown beside the source (product rule: warnings, no locks). */
export type LeadSourceWarning =
  /** no path is mapped to a phone or an e-mail, and the last test had no standard key for one: leads may not be made */
  | 'no_contact_field'
  /** the id field is a phone or an e-mail: two leads of one person count as one */
  | 'id_field_is_contact'
  /** the id field was not in the last test: every delivery may count as new */
  | 'id_field_not_in_test'
  /** switched on without a test */
  | 'no_test_received'
  /**
   * M16-08f F2a: no path is mapped as "submitted at": every delivery is dated by its arrival, so leads a tool sends late or in
   * bulk count as new requests (an automatic answer may go to them)
   */
  | 'submitted_at_not_mapped';

const CONTACT_POINTS = new Set(['phone', 'email']);
const isContactPoint = (t: MapTarget | undefined) =>
  t?.kind === 'contact' && CONTACT_POINTS.has(t.field as string);
const standardPoint = (path: string) => {
  const f = (STANDARD_FIELDS as Record<string, string>)[path.trim().toLowerCase()];
  return f !== undefined && CONTACT_POINTS.has(f);
};

/** The warnings of each source, read in two queries for the whole list. */
export async function leadSourceWarnings(
  tx: TenantTx,
  sources: readonly LeadSourceView[],
): Promise<Map<string, LeadSourceWarning[]>> {
  const out = new Map<string, LeadSourceWarning[]>();
  if (sources.length === 0) return out;
  const ids = sources.map((s) => s.id);
  const maps = await tx.db
    .selectFrom('inbound.form_field_map')
    .select(['lead_source_id', 'field_key', 'kind', 'target'])
    .where('lead_source_id', 'in', ids)
    .execute();
  const tests = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['id', 'test_fields'])
    .where('id', 'in', ids)
    .execute();
  for (const s of sources) {
    const own = new Map<string, MapTarget>();
    for (const m of maps) {
      if (m.lead_source_id !== s.id) continue;
      const t = parseTarget(m.kind, m.target);
      if (t) own.set(m.field_key, t);
    }
    const tested = storedTestFields(tests.find((t) => t.id === s.id)?.test_fields).fields.map((f) => f.path);
    const w: LeadSourceWarning[] = [];
    const mappedPoint = [...own.values()].some(isContactPoint);
    const standard = tested.some((p) => !own.has(p) && standardPoint(p));
    if (!mappedPoint && !standard) w.push('no_contact_field');
    if (s.id_path !== null) {
      const t = own.get(s.id_path);
      if (isContactPoint(t) || (t === undefined && standardPoint(s.id_path))) w.push('id_field_is_contact');
      if (s.last_test_at !== null && tested.length > 0 && !tested.includes(s.id_path))
        w.push('id_field_not_in_test');
    }
    if (s.status === 'active' && s.tests_received === 0 && s.last_test_at === null)
      w.push('no_test_received');
    if (![...own.values()].some((t) => t.kind === 'visit' && t.part === 'submitted_at'))
      w.push('submitted_at_not_mapped');
    out.set(s.id, w);
  }
  return out;
}
