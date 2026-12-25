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
