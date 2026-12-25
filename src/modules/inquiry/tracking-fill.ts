// Values without a mapping and the fill of older leads (M16-03b part 2; PADR-016, 034, 038, 049, 052, 101).
//
//  * `unmappedValues`: the values of one URL name that no mapping matches, read from inquiry.touch_value at this moment and
//    never copied (erasing the only lead with a value removes it). One value per lead by the intake's rule: the first touch,
//    or the latest when the first has no such value. SQL groups and counts (at most 5,000 groups); `matches` in code removes
//    the mapped ones; a value that looks personal is counted, never shown. The caller decides whose leads count.
//  * The fill: `fillPage` is the ONE function the preview and the work use. It reads the next leads by id that have a value
//    of a mapped URL name, matches them in code by THE mapping rule of the intake (`mappedFields`), and keeps only fields that
//    can be written (`mapWritable`) and that the lead has no value for. A held, erased or merged person's lead is not read.
//    Source rules are never applied to older leads (PADR-101).
//  * `startFill` needs the preview's `settings_tag` (ids and versions of the mappings, and whether their URL names are kept).
//    One fill at a time per business: a per-tenant advisory lock, and the work items themselves (one ordering key). No job
//    table: the place reached travels as the next item's `ref_id` (the last lead id) and the tag as its `ref_type`; each batch
//    fills, enqueues the next item and completes itself in one transaction, so a crash repeats at most the batch it was in,
//    which only fills fields that are still empty. Every batch compares the tag: a mapping changed meanwhile stops the run
//    (`dropped`, `settings_changed`) and the person starts again from a new preview.
//  * Writes go through `fillEmptyFields` (commands.ts): origin `parameter_change`, no business event, no rollup mark, so no
//    automation, message, webhook or report event; the inactivity clock stays.
// A work item carries ids and a hash only. No URL value is logged, audited, put into the feed, an error or an address.
import { createHash } from 'node:crypto';
import { type AuditInput, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { catalogueFor, listFieldDefinitions } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { type PermissionCatalogue, platformPermissions } from '../../platform/policy/index.ts';
import { notHeld } from '../../platform/retention/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { fillEmptyFields, type InquiryCtx } from './commands.ts';
import { mapWritable } from './map-writable.ts';
import { registerInquiryPermissions } from './permissions.ts';
import { isClickName, listUrlValueMaps, loadTracking, mappedFields, matches } from './tracking.ts';
import { looksLikePersonalText } from './visit.ts';

export const TRACKING_FILL_KIND = 'inquiry.tracking_fill';
const ORDERING_KEY = 'inquiry.tracking_fill';
/** `ref_type` of a fill item: this prefix and the settings tag */
const REF_PREFIX = 'tracking_fill:';
/** a per-tenant advisory lock: two starts at once are one */
const FILL_LOCK_SEED = 1605;
/** leads per transaction of the work */
export const TRACKING_FILL_BATCH = 200;
/** leads per page of the preview, and how many it looks at before it answers `complete: false` */
export const TRACKING_PREVIEW_PAGE = 2_000;
export const TRACKING_PREVIEW_MAX = 20_000;
const MAX_ATTEMPTS = 5;
const UNMAPPED_GROUPS_MAX = 5_000;
export const UNMAPPED_SHOWN_MAX = 200;

// ---- values without a mapping ------------------------------------------------------------------------------------------

export interface UnmappedValues {
  /** most leads first, then by value; at most 200 */
  data: { value: string; leads: number }[];
  more: boolean;
  /** values left out because they look like an e-mail address or a long number */
  looksPersonalCount: number;
}

/**
 * The values of `name` no mapping matches, among the leads in `scope` (`all`, or the ids the caller may see: the caller
 * decides, by `visibleInquiryIds`). A click name has no values here (the database keeps click ids out of touch_value).
 */
export async function unmappedValues(
  tx: TenantTx,
  name: string,
  scope: 'all' | readonly string[],
): Promise<UnmappedValues> {
  const empty: UnmappedValues = { data: [], more: false, looksPersonalCount: 0 };
  if (isClickName(name) || (scope !== 'all' && scope.length === 0)) return empty;
  const ids = scope === 'all' ? null : [...scope];
  const r = await sql<{ value: string; leads: number }>`
    select x.value, count(*)::int as leads
      from (select distinct on (v.inquiry_id) v.value
              from inquiry.touch_value v
             where v.name = ${name}
               ${ids === null ? sql`` : sql`and v.inquiry_id = any(${ids}::uuid[])`}
             order by v.inquiry_id, (v.kind = 'first') desc) x
     group by x.value
     order by leads desc, x.value
     limit ${UNMAPPED_GROUPS_MAX + 1}`.execute(tx.db);
  const groups = r.rows.slice(0, UNMAPPED_GROUPS_MAX);
  const maps = (await listUrlValueMaps(tx)).filter((m) => m.urlName === name);
  const open = groups.filter((g) => !maps.some((m) => matches(m, g.value)));
  const shown = open.filter((g) => !looksLikePersonalText(g.value));
  return {
    data: shown.slice(0, UNMAPPED_SHOWN_MAX).map((g) => ({ value: g.value, leads: Number(g.leads) })),
    more: shown.length > UNMAPPED_SHOWN_MAX || r.rows.length > UNMAPPED_GROUPS_MAX,
    looksPersonalCount: open.length - shown.length,
  };
}

// ---- the settings a fill runs with ------------------------------------------------------------------------------------

export interface FillSettings {
  /** every mapping by position (the intake's order: a mapping that cannot be written still takes its field) */
  maps: Awaited<ReturnType<typeof loadTracking>>['maps'];
  /** URL names kept now: a mapping of an ignored name does nothing, as at the intake */
  kept: ReadonlySet<string>;
  /** the mapped names a lead must have a value of */
  names: string[];
  /** a hash of the ids and versions of the mappings and the state of their URL names */
  tag: string;
}

/** The settings tag the preview gives and every batch compares. */
export async function trackingSettingsTag(tx: TenantTx): Promise<string> {
  return (await fillSettings(tx)).tag;
}

async function fillSettings(tx: TenantTx): Promise<FillSettings> {
  const t = await loadTracking(tx);
  const kept = new Set(t.values.filter((v) => v.state === 'kept').map((v) => v.name));
  const rows = await tx.db
    .selectFrom('inquiry.url_value_map')
    .select(['id', 'version'])
    .orderBy('id')
    .execute();
  const mapped = [...new Set(t.maps.map((m) => m.urlName))].sort();
  const tag = createHash('sha256')
    .update(
      JSON.stringify({
        maps: rows.map((r) => `${r.id}:${r.version}`),
        names: mapped.map((n) => `${n}:${kept.has(n) ? 'kept' : 'ignored'}`),
      }),
    )
    .digest('hex')
    .slice(0, 32);
  return { maps: t.maps, kept, names: mapped.filter((n) => kept.has(n) && !isClickName(n)), tag };
}

// ---- one page: the one rule of the preview and the work -----------------------------------------------------------------

export interface FillLead {
  inquiryId: string;
  /** the lead's person when it was read: a batch locks in this order */
  contactId: string;
  /** the empty fields this lead gets, with their options */
  fields: { fieldId: string; optionId: string }[];
}

export interface FillPage {
  /** leads read (each has a value of a mapped name) */
  scanned: number;
  /** the leads that get at least one value */
  leads: FillLead[];
  /** the last lead id read: the next page starts after it */
  last: string | null;
  /** a full page: there may be more */
  more: boolean;
}

const isEmpty = (v: unknown) => v === undefined || v === null;

/**
 * The next `limit` leads by id after `after` that have a value of a mapped URL name, with the empty fields their visit maps
 * to. A held, erased or merged person's lead is not read. Reads only; `fillEmptyFields` looks again under its locks.
 */
export async function fillPage(
  tx: TenantTx,
  s: FillSettings,
  after: string | null,
  limit: number,
): Promise<FillPage> {
  if (s.names.length === 0) return { scanned: 0, leads: [], last: null, more: false };
  let q = tx.db
    .selectFrom('inquiry.inquiry as i')
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.tenant_id', '=', 'i.tenant_id').onRef('c.id', '=', 'i.contact_id'),
    )
    .select(['i.id', 'i.contact_id', 'i.custom_values'])
    .where('c.status', '=', 'active')
    .where(notHeld('contact', 'c.id'))
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('inquiry.touch_value as v')
          .select('v.name')
          .whereRef('v.inquiry_id', '=', 'i.id')
          .where('v.name', 'in', s.names),
      ),
    );
  if (after !== null) q = q.where('i.id', '>', after);
  const rows = await q.orderBy('i.id').limit(limit).execute();
  if (rows.length === 0) return { scanned: 0, leads: [], last: after, more: false };
  const values = await tx.db
    .selectFrom('inquiry.touch_value')
    .select(['inquiry_id', 'kind', 'name', 'value'])
    .where(
      'inquiry_id',
      'in',
      rows.map((r) => r.id),
    )
    .where('name', 'in', s.names)
    .execute();
  const defs = new Map((await listFieldDefinitions(tx, 'inquiry')).map((d) => [d.id, d]));
  const leads: FillLead[] = [];
  for (const r of rows) {
    const mine = values.filter((v) => v.inquiry_id === r.id);
    const first = new Map(mine.filter((v) => v.kind === 'first').map((v) => [v.name, v.value]));
    const latest = new Map(mine.filter((v) => v.kind === 'latest').map((v) => [v.name, v.value]));
    const valueNamed = (name: string) =>
      s.kept.has(name) && !isClickName(name) ? (first.get(name) ?? latest.get(name)) : undefined;
    const custom = (r.custom_values ?? {}) as Record<string, unknown>;
    const fields = mappedFields(s.maps, valueNamed).filter(
      (f) => mapWritable(defs.get(f.fieldId), f.optionId) && isEmpty(custom[f.fieldId]),
    );
    if (fields.length > 0) leads.push({ inquiryId: r.id, contactId: r.contact_id, fields });
  }
  return {
    scanned: rows.length,
    leads,
    last: (rows[rows.length - 1] as { id: string }).id,
    more: rows.length === limit,
  };
}

// ---- preview, start, state ----------------------------------------------------------------------------------------------

export interface FillPreview {
  leadsScanned: number;
  wouldFill: number;
  /** field id -> leads that would get a value for it */
  perField: Map<string, number>;
  /** false: it stopped after `maxLeads` leads and the numbers are a lower estimate */
  complete: boolean;
  settingsTag: string;
}

/** What a start would fill now, by `fillPage` (stores nothing). */
export async function previewFill(
  tx: TenantTx,
  opts: { pageSize?: number; maxLeads?: number } = {},
): Promise<FillPreview> {
  const pageSize = opts.pageSize ?? TRACKING_PREVIEW_PAGE;
  const maxLeads = opts.maxLeads ?? TRACKING_PREVIEW_MAX;
  const s = await fillSettings(tx);
  const perField = new Map<string, number>();
  let scanned = 0;
  let wouldFill = 0;
  let after: string | null = null;
  let more = true;
  while (more && scanned < maxLeads) {
    const page = await fillPage(tx, s, after, Math.min(pageSize, maxLeads - scanned));
    scanned += page.scanned;
    wouldFill += page.leads.length;
    for (const l of page.leads)
      for (const f of l.fields) perField.set(f.fieldId, (perField.get(f.fieldId) ?? 0) + 1);
    after = page.last;
    more = page.more;
  }
  return { leadsScanned: scanned, wouldFill, perField, complete: !more, settingsTag: s.tag };
}

export interface FillState {
  state: 'idle' | 'running' | 'stopped';
  reason: 'settings_changed' | 'failed' | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** The fill's state from its work items: the latest item decides. */
export async function trackingFillState(tx: TenantTx): Promise<FillState> {
  const last = await tx.db
    .selectFrom('platform.work_item')
    .select(['state', 'last_error_code', 'correlation_id', 'finished_at', 'claimed_at'])
    .where('kind', '=', TRACKING_FILL_KIND)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!last) return { state: 'idle', reason: null, startedAt: null, finishedAt: null };
  const first = await tx.db
    .selectFrom('platform.work_item')
    .select((eb) => eb.fn.min('created_at').as('at'))
    .where('kind', '=', TRACKING_FILL_KIND)
    .where('correlation_id', '=', last.correlation_id)
    .executeTakeFirst();
  const startedAt = first?.at ? new Date(first.at as Date) : null;
  if (last.state === 'ready' || last.state === 'claimed')
    return { state: 'running', reason: null, startedAt, finishedAt: null };
  const finishedAt = last.finished_at ?? last.claimed_at;
  const at = finishedAt ? new Date(finishedAt) : null;
  if (last.state === 'done') return { state: 'idle', reason: null, startedAt, finishedAt: at };
  return {
    state: 'stopped',
    reason: last.last_error_code === 'settings_changed' ? 'settings_changed' : 'failed',
    startedAt,
    finishedAt: at,
  };
}

export interface FillStartCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
}

/**
 * Starts the fill with the preview's tag: 409 `preview_stale` when the settings changed since, 409
 * `parameter_change_in_progress` while a fill of this business runs. The item carries no Membership: the fill is the
 * business's, and a person who leaves does not stop it.
 */
export async function startFill(c: FillStartCtx, settingsTag: string): Promise<FillState> {
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, ${FILL_LOCK_SEED}))`.execute(
    c.tx.db,
  );
  if ((await trackingFillState(c.tx)).state === 'running')
    throw new ProblemError('parameter_change_in_progress');
  const s = await fillSettings(c.tx);
  if (s.tag !== settingsTag) throw new ProblemError('preview_stale');
  await enqueue(c.tx, c.registry, c.clock, {
    kind: TRACKING_FILL_KIND,
    orderingKey: ORDERING_KEY,
    refType: `${REF_PREFIX}${s.tag}`,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.fill_started',
    data: { origin: 'parameter_change' },
  });
  return trackingFillState(c.tx);
}

// ---- the work kind ------------------------------------------------------------------------------------------------------

export interface TrackingFillDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** the permission catalogue the field catalogue is built with (default: platform + this module) */
  permissions?: PermissionCatalogue;
  /** tests use a small batch */
  batchSize?: number;
}

export function trackingFillKind(deps: TrackingFillDeps): WorkKind {
  const permissions = deps.permissions ?? registerInquiryPermissions(platformPermissions());
  const batch = deps.batchSize ?? TRACKING_FILL_BATCH;
  return {
    name: TRACKING_FILL_KIND,
    // bulk work in the business's own tables, no vendor call
    pool: 'd',
    priority: 3,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason:
        'a started fill stopped halfway leaves older leads half filled against the preview the business saw',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: MAX_ATTEMPTS, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      const tag = d.refType?.startsWith(REF_PREFIX) ? d.refType.slice(REF_PREFIX.length) : '';
      if (tag === '') return { status: 'dead', errorCode: 'bad_work_item' };
      return ctx.inTenant(async (tx) => {
        const s = await fillSettings(tx);
        // a mapping changed meanwhile: stop; the person starts again from a new preview
        if (s.tag !== tag) return { status: 'dropped' as const, reason: 'settings_changed' };
        const page = await fillPage(tx, s, d.refId, batch);
        const c = {
          tx,
          clock: deps.clock,
          registry: deps.registry,
          actor: { actorType: 'system' as const, actorId: null, correlationId: d.correlationId },
          origin: 'parameter_change' as const,
        } satisfies InquiryCtx;
        const catalogue = await catalogueFor(tx, permissions, 'inquiry');
        // in the order of the person's id, as a merge locks its pair (merge.ts `lockPair`), so a batch and a merge never wait
        // for each other in a circle; the place to go on from stays the last lead id of the page
        const byPerson = [...page.leads].sort((a, b) =>
          a.contactId < b.contactId
            ? -1
            : a.contactId > b.contactId
              ? 1
              : a.inquiryId < b.inquiryId
                ? -1
                : a.inquiryId > b.inquiryId
                  ? 1
                  : 0,
        );
        for (const l of byPerson) await fillEmptyFields(c, l.inquiryId, l.fields, catalogue);
        if (page.more && page.last !== null)
          await enqueue(tx, deps.registry, deps.clock, {
            kind: TRACKING_FILL_KIND,
            orderingKey: ORDERING_KEY,
            refType: `${REF_PREFIX}${tag}`,
            refId: page.last,
            // due at once: the claim's turn by tenant keeps other businesses served between batches
            correlationId: d.correlationId,
          });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
