// A business's websites for the tracking script (M16-03a; PADR-018, 045, 101). A website is a public key that the script on
// its pages names, the origins allowed to use it, and whether the script waits for the visitor's consent. Routes and the
// settings screen come with M16-03b, the script and its public settings route with M16-04.
//
// Rules (as hosted forms, hosted-forms.ts):
//   * The key is made here, never chosen by a caller: 32 random base64url characters (192 bits).
//   * Every staff call runs in the caller's tenant transaction (RLS): another tenant's website is not found, like an unknown
//     one. Each change writes an audit row with ids and codes only (never a name, an origin or the key).
//   * Origins: `scheme://host[:port]` exactly, https (http only for localhost), at most 20 (isAllowedOrigin).
//   * The public look-up reads through the router role alone (five columns). A key that two tenants hold is answered only
//     for the business of a move that takes entries (public-key.ts); any other second row makes it unknown.
// Nothing here logs: the key is a credential and an origin names the business.
import { randomBytes } from 'node:crypto';
import { type AuditInput, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { tryLifecycleLockShared } from '../tenancy/lifecycle-lock.ts';
import { isAllowedOrigin, MAX_ORIGINS } from './hosted-forms.ts';
import { MAX_COPIES, standingOf, theOneThatTakesEntries } from './public-key.ts';
import {
  type CompiledSiteIdPattern,
  compileSiteIdPattern,
  isSiteIdName,
  isWhatsappNumber,
  SITE_ID_SOURCES,
  type SiteIdSource,
  WHATSAPP_NUMBERS_MAX,
} from './site-id-pattern.ts';

export type ConsentMode = 'immediate' | 'wait';
export type WebsiteStatus = 'active' | 'paused';
export const CONSENT_MODES: readonly ConsentMode[] = ['immediate', 'wait'];
export const WEBSITE_STATUSES: readonly WebsiteStatus[] = ['active', 'paused'];

/**
 * M15-S7 (PADR-105): how the tracking script treats WhatsApp on a website. `marked` (the default): only links marked
 * `data-crm-whatsapp`. `auto`: every WhatsApp link with a number (of `numbers` when any are listed). `site_id`: the website
 * puts its own visitor id in the message; the script reads it from `siteId` and changes no link.
 */
export type WhatsappMode = 'marked' | 'auto' | 'site_id';
export const WHATSAPP_MODES: readonly WhatsappMode[] = ['marked', 'auto', 'site_id'];
export interface SiteIdPlace {
  readonly source: SiteIdSource;
  readonly name: string;
  /** as the business wrote it (site-id-pattern.ts checks it) */
  readonly pattern: string;
}
export interface WebsiteWhatsapp {
  readonly mode: WhatsappMode;
  readonly numbers: readonly string[];
  /** kept when the mode changes; needed for `site_id` */
  readonly siteId: SiteIdPlace | null;
}
/** What a website has before it is set, and on a schema-107 database. */
export const WHATSAPP_DEFAULT: WebsiteWhatsapp = { mode: 'marked', numbers: [], siteId: null };
/** A change of the WhatsApp settings: what is left out stays. `siteId: null` clears the place. */
export interface WebsiteWhatsappChange {
  readonly mode?: WhatsappMode;
  readonly numbers?: readonly string[];
  readonly siteId?: SiteIdPlace | null;
}
const NAME_MAX = 120;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{32}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export interface WebsiteView {
  readonly id: string;
  readonly name: string;
  readonly publicKey: string;
  readonly allowedOrigins: readonly string[];
  readonly consentMode: ConsentMode;
  readonly status: WebsiteStatus;
  readonly lastSeenAt: Date | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** M15-S7 */
  readonly whatsapp: WebsiteWhatsapp;
  readonly lastWhatsappClickAt: Date | null;
  readonly lastWhatsappMatchAt: Date | null;
  /** review L6: the last click refused because the id did not match the website's pattern (the page warns) */
  readonly lastWhatsappRefusedAt: Date | null;
}

export interface WebsiteSettings {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly consentMode?: ConsentMode;
  /** M15-S7: applied over the stored settings (over WHATSAPP_DEFAULT for a new website) */
  readonly whatsapp?: WebsiteWhatsappChange;
}

/** Who changes a website: the audit row's actor. */
export interface WebsiteCtx {
  readonly tx: TenantTx;
  readonly clock: Clock;
  readonly actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
}

/** The first setting that is not allowed (a field name), or undefined when all are. */
export function websiteSettingsProblem(s: WebsiteSettings & { status?: string }): string | undefined {
  const name = typeof s.name === 'string' ? s.name.trim() : '';
  if (name.length < 1 || [...name].length > NAME_MAX || CONTROL.test(name)) return 'name';
  const origins = Array.isArray(s.allowedOrigins) ? s.allowedOrigins : [];
  if (origins.length < 1 || origins.length > MAX_ORIGINS) return 'allowed_origins';
  if (new Set(origins).size !== origins.length) return 'allowed_origins';
  if (!origins.every((o) => typeof o === 'string' && isAllowedOrigin(o))) return 'allowed_origins';
  if (s.consentMode !== undefined && !CONSENT_MODES.includes(s.consentMode)) return 'consent_mode';
  if (s.status !== undefined && !WEBSITE_STATUSES.includes(s.status as WebsiteStatus)) return 'status';
  return undefined;
}

/**
 * The first WhatsApp setting that is not allowed (a field path as the body names it, `whatsapp/...`), or undefined. Checks the
 * settings as they will be stored (the change applied over the stored ones), so `site_id` without a place is refused.
 */
export function websiteWhatsappProblem(w: WebsiteWhatsapp): string | undefined {
  if (!WHATSAPP_MODES.includes(w.mode)) return 'whatsapp/mode';
  const numbers = Array.isArray(w.numbers) ? w.numbers : [];
  if (numbers.length > WHATSAPP_NUMBERS_MAX || new Set(numbers).size !== numbers.length)
    return 'whatsapp/numbers';
  if (!numbers.every(isWhatsappNumber)) return 'whatsapp/numbers';
  if (w.siteId !== null) {
    if (!SITE_ID_SOURCES.includes(w.siteId.source)) return 'whatsapp/site_id/source';
    if (!isSiteIdName(w.siteId.source, w.siteId.name)) return 'whatsapp/site_id/name';
    if (!compileSiteIdPattern(w.siteId.pattern).ok) return 'whatsapp/site_id/pattern';
  }
  if (w.mode === 'site_id' && w.siteId === null) return 'whatsapp/site_id';
  return undefined;
}

/** The stored WhatsApp settings with a change applied. */
export const withWhatsappChange = (
  cur: WebsiteWhatsapp,
  c: WebsiteWhatsappChange | undefined,
): WebsiteWhatsapp => ({
  mode: c?.mode ?? cur.mode,
  numbers: c?.numbers !== undefined ? [...c.numbers] : [...cur.numbers],
  siteId: c?.siteId !== undefined ? c.siteId : cur.siteId,
});

/** Whether the change says anything that differs from what a schema-107 database can hold (WHATSAPP_DEFAULT). */
const changesWhatsapp = (c: WebsiteWhatsappChange | undefined): boolean =>
  c !== undefined &&
  ((c.mode !== undefined && c.mode !== 'marked') ||
    (c.numbers !== undefined && c.numbers.length > 0) ||
    (c.siteId !== undefined && c.siteId !== null));

/**
 * Whether the database holds the WhatsApp columns (schema 108, M15-S7). Read once per process until it answers yes (the
 * schema only grows); on 107 every read falls back to WHATSAPP_DEFAULT and a WhatsApp change is refused (503).
 */
let whatsappColumns = false;
export async function websiteWhatsappReady(tx: TenantTx): Promise<boolean> {
  if (whatsappColumns) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  whatsappColumns = (r.rows[0]?.v ?? 0) >= 108;
  return whatsappColumns;
}
/** The same question for code outside the website settings (the erasure, the inbox): does the database hold schema 108? */
export const whatsappTrackingReady = websiteWhatsappReady;

const refuse = (field: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code: 'invalid' }] });
};

const COLUMNS = [
  'id',
  'name',
  'public_key',
  'allowed_origins',
  'consent_mode',
  'status',
  'last_seen_at',
  'version',
  'created_at',
  'updated_at',
] as const;
/** M15-S7 (schema 108); read only when websiteWhatsappReady */
const WHATSAPP_COLUMNS = [
  'whatsapp_mode',
  'whatsapp_numbers',
  'site_id_source',
  'site_id_name',
  'site_id_pattern',
  'last_whatsapp_click_at',
  'last_whatsapp_match_at',
  'last_whatsapp_refused_at',
] as const;
const columnsFor = (ready: boolean) => (ready ? [...COLUMNS, ...WHATSAPP_COLUMNS] : [...COLUMNS]);

type Row = {
  id: string;
  name: string;
  public_key: string;
  allowed_origins: string[];
  consent_mode: ConsentMode;
  status: WebsiteStatus;
  last_seen_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  whatsapp_mode?: WhatsappMode;
  whatsapp_numbers?: string[];
  site_id_source?: SiteIdSource | null;
  site_id_name?: string | null;
  site_id_pattern?: string | null;
  last_whatsapp_click_at?: Date | null;
  last_whatsapp_match_at?: Date | null;
  last_whatsapp_refused_at?: Date | null;
};

const whatsappOf = (r: Row): WebsiteWhatsapp =>
  r.whatsapp_mode === undefined
    ? WHATSAPP_DEFAULT
    : {
        mode: r.whatsapp_mode,
        numbers: [...(r.whatsapp_numbers ?? [])],
        siteId:
          r.site_id_source && r.site_id_name && r.site_id_pattern
            ? { source: r.site_id_source, name: r.site_id_name, pattern: r.site_id_pattern }
            : null,
      };
const at = (d: Date | null | undefined): Date | null => (d ? new Date(d) : null);

/** The columns a WhatsApp setting is stored in. */
const whatsappRow = (w: WebsiteWhatsapp) => ({
  whatsapp_mode: w.mode,
  whatsapp_numbers: [...w.numbers],
  site_id_source: w.siteId?.source ?? null,
  site_id_name: w.siteId?.name ?? null,
  site_id_pattern: w.siteId?.pattern ?? null,
});

const view = (r: Row): WebsiteView => ({
  id: r.id,
  name: r.name,
  publicKey: r.public_key,
  allowedOrigins: [...r.allowed_origins],
  consentMode: r.consent_mode,
  status: r.status,
  lastSeenAt: r.last_seen_at === null ? null : new Date(r.last_seen_at),
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
  whatsapp: whatsappOf(r),
  lastWhatsappClickAt: at(r.last_whatsapp_click_at),
  lastWhatsappMatchAt: at(r.last_whatsapp_match_at),
  lastWhatsappRefusedAt: at(r.last_whatsapp_refused_at),
});

export async function listWebsites(tx: TenantTx): Promise<WebsiteView[]> {
  const rows = await tx.db
    .selectFrom('inbound.website')
    .select(columnsFor(await websiteWhatsappReady(tx)))
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map(view);
}

/** One website by its id (any status); undefined for an unknown id or another tenant's. */
export async function getWebsite(
  tx: TenantTx,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<WebsiteView | undefined> {
  if (!isUuid(id)) return undefined;
  let q = tx.db
    .selectFrom('inbound.website')
    .select(columnsFor(await websiteWhatsappReady(tx)))
    .where('id', '=', id);
  if (opts.lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r && view(r);
}

/** A new website with a key made here; a setting that is not allowed is refused (400 with the field). */
export async function addWebsite(c: WebsiteCtx, s: WebsiteSettings): Promise<WebsiteView> {
  const problem = websiteSettingsProblem(s);
  if (problem) refuse(problem);
  const ready = await websiteWhatsappReady(c.tx);
  const whatsapp = withWhatsappChange(WHATSAPP_DEFAULT, s.whatsapp);
  const waProblem = websiteWhatsappProblem(whatsapp);
  if (waProblem) refuse(waProblem);
  if (!ready && changesWhatsapp(s.whatsapp)) throw new ProblemError('database_unavailable');
  const now = c.clock.now();
  const r = await c.tx.db
    .insertInto('inbound.website')
    .values({
      id: uuidv7(),
      name: s.name.trim(),
      public_key: randomBytes(24).toString('base64url'),
      allowed_origins: [...s.allowedOrigins],
      consent_mode: s.consentMode ?? 'immediate',
      created_at: now,
      updated_at: now,
      ...(ready ? whatsappRow(whatsapp) : {}),
    })
    .returning(columnsFor(ready))
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.website_created',
    entityType: 'website',
    entityId: r.id,
    // codes only: never a number, a storage name or a pattern
    data: { consent_mode: r.consent_mode, ...(ready ? { whatsapp_mode: whatsapp.mode } : {}) },
  });
  return view(r);
}

/**
 * Replaces a website's settings and status. Unknown or another tenant's: 404; `expectedVersion` not the current one: 412.
 * The key never changes (a new key is a new website).
 */
export async function updateWebsite(
  c: WebsiteCtx,
  id: string,
  s: WebsiteSettings & { status: WebsiteStatus; expectedVersion?: number },
): Promise<WebsiteView> {
  const cur = await getWebsite(c.tx, id, { lock: true });
  if (!cur) throw new ProblemError('not_found');
  if (s.expectedVersion !== undefined && s.expectedVersion !== cur.version)
    throw new ProblemError('precondition_failed');
  const problem = websiteSettingsProblem(s);
  if (problem) refuse(problem);
  const ready = await websiteWhatsappReady(c.tx);
  const whatsapp = withWhatsappChange(cur.whatsapp, s.whatsapp);
  const waProblem = websiteWhatsappProblem(whatsapp);
  if (waProblem) refuse(waProblem);
  if (!ready && changesWhatsapp(s.whatsapp)) throw new ProblemError('database_unavailable');
  const r = await c.tx.db
    .updateTable('inbound.website')
    .set({
      name: s.name.trim(),
      allowed_origins: [...s.allowedOrigins],
      consent_mode: s.consentMode ?? cur.consentMode,
      status: s.status,
      version: cur.version + 1,
      updated_at: c.clock.now(),
      ...(ready ? whatsappRow(whatsapp) : {}),
    })
    .where('id', '=', cur.id)
    .returning(columnsFor(ready))
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.website_updated',
    entityType: 'website',
    entityId: r.id,
    // codes only: never a number, a storage name or a pattern
    data: {
      status: r.status,
      consent_mode: r.consent_mode,
      version: r.version,
      ...(ready ? { whatsapp_mode: whatsapp.mode } : {}),
    },
  });
  return view(r);
}

export interface PublicWebsite {
  readonly tenantId: string;
  readonly websiteId: string;
  readonly status: WebsiteStatus;
  readonly allowedOrigins: readonly string[];
}

/**
 * The website a public key names, or undefined for an unknown, malformed or ambiguous key. A paused website is returned with
 * its status (the route answers it like an unknown key). Reads through the router role alone.
 */
export async function lookupWebsiteByKey(db: Database, key: string): Promise<PublicWebsite | undefined> {
  if (!PUBLIC_KEY.test(key)) return undefined;
  const rows = await db.withRouter((tx) =>
    tx.db
      .selectFrom('inbound.website')
      .select(['id', 'tenant_id', 'public_key', 'status', 'allowed_origins'])
      .where('public_key', '=', key)
      .limit(MAX_COPIES + 1)
      .execute(),
  );
  const row = rows.length <= 1 ? rows[0] : await theOneThatTakesEntries(db, rows);
  if (!row || row.public_key !== key) return undefined;
  return {
    tenantId: row.tenant_id,
    websiteId: row.id,
    status: row.status,
    allowedOrigins: [...row.allowed_origins],
  };
}

/** The website a public key names while its business takes entries (not marked as moved out), or undefined. */
export async function openWebsiteByKey(db: Database, key: string): Promise<PublicWebsite | undefined> {
  const site = await lookupWebsiteByKey(db, key);
  if (!site) return undefined;
  return (await db.withTenant(site.tenantId, standingOf)).takesEntries ? site : undefined;
}

// ------------------------------------------------------------------------------------------------------------------------
// The public settings route (M16-04)
// ------------------------------------------------------------------------------------------------------------------------

/** `last_seen_at` moves at most this often: a page view writes nothing in between. */
export const WEBSITE_SEEN_EVERY_MS = 3_600_000;

/** The WhatsApp part the script receives (M15-S7): the pattern as JavaScript reads it, never as the business wrote it. */
export interface WhatsappForScript {
  readonly mode: WhatsappMode;
  readonly numbers: readonly string[];
  /** null also when a stored pattern no longer passes the check: the script then reads no id and changes nothing */
  readonly siteId: { readonly source: SiteIdSource; readonly name: string; readonly pattern: string } | null;
}

/** The WhatsApp settings as the script receives them. */
export function whatsappForScript(w: WebsiteWhatsapp): WhatsappForScript {
  const c = w.siteId ? compileSiteIdPattern(w.siteId.pattern) : undefined;
  return {
    mode: w.mode,
    numbers: [...w.numbers],
    siteId:
      w.siteId && c?.ok ? { source: w.siteId.source, name: w.siteId.name, pattern: c.compiled.source } : null,
  };
}

/** What the script asks of one website, read as its tenant (the router role may not read the mode); undefined: unknown. */
export async function readWebsiteTracking(
  tx: TenantTx,
  websiteId: string,
): Promise<{ status: WebsiteStatus; consentMode: ConsentMode; whatsapp: WebsiteWhatsapp } | undefined> {
  if (!isUuid(websiteId)) return undefined;
  const ready = await websiteWhatsappReady(tx);
  const r = (await tx.db
    .selectFrom('inbound.website')
    .select(
      ready
        ? [
            'status',
            'consent_mode',
            'whatsapp_mode',
            'whatsapp_numbers',
            'site_id_source',
            'site_id_name',
            'site_id_pattern',
          ]
        : ['status', 'consent_mode'],
    )
    .where('id', '=', websiteId)
    .executeTakeFirst()) as (Partial<Row> & Pick<Row, 'status' | 'consent_mode'>) | undefined;
  return r && { status: r.status, consentMode: r.consent_mode, whatsapp: whatsappOf(r as Row) };
}

/**
 * The websites of this business whose messages carry the site's own visitor id (mode `site_id`, active, with a pattern that
 * still passes the check), for the inbox (M15-S7, S7-3). Empty on schema 107.
 */
export async function siteIdWebsites(
  tx: TenantTx,
): Promise<{ readonly websiteId: string; readonly pattern: CompiledSiteIdPattern }[]> {
  if (!(await websiteWhatsappReady(tx))) return [];
  const rows = await tx.db
    .selectFrom('inbound.website')
    .select(['id', 'site_id_pattern'])
    .where('whatsapp_mode', '=', 'site_id')
    .where('status', '=', 'active')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const out: { websiteId: string; pattern: CompiledSiteIdPattern }[] = [];
  for (const r of rows) {
    const c = compileSiteIdPattern(r.site_id_pattern);
    if (c.ok) out.push({ websiteId: r.id, pattern: c.compiled });
  }
  return out;
}

/** How often the live check's times move (a click or a match writes nothing more often). */
export const WHATSAPP_CHECK_EVERY_MS = 60_000;

/**
 * The live check (M15-S7, S7-3): the last WhatsApp click stored, or the last chat matched, of a website, at most once a minute
 * (a condition in the update). Raises no version and writes no audit row: it is not a change of the settings. Nothing on 107.
 */
export async function markWebsiteWhatsapp(
  tx: TenantTx,
  now: Date,
  websiteId: string,
  what: 'click' | 'match' | 'refused',
): Promise<boolean> {
  if (!isUuid(websiteId) || !(await websiteWhatsappReady(tx))) return false;
  const before = new Date(now.getTime() - WHATSAPP_CHECK_EVERY_MS);
  const col =
    what === 'click'
      ? 'last_whatsapp_click_at'
      : what === 'match'
        ? 'last_whatsapp_match_at'
        : 'last_whatsapp_refused_at';
  const r = await tx.db
    .updateTable('inbound.website')
    .set({ [col]: now })
    .where('id', '=', websiteId)
    .where((eb) => eb.or([eb(col, 'is', null), eb(col, '<', before)]))
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}

/**
 * Notes that the script of a website was seen: `last_seen_at` moves only when it is older than an hour (a condition in the
 * update, so two copies of the API write once), under the shared lifecycle lock and only while the business takes entries.
 * The lock is only tried: while a lifecycle command holds or waits for it, nothing is written and nothing waits. It raises
 * no version and writes no audit row: it is not a change of the settings. True when the row was written.
 */
export async function markWebsiteSeen(tx: TenantTx, now: Date, websiteId: string): Promise<boolean> {
  if (!isUuid(websiteId)) return false;
  if (!(await tryLifecycleLockShared(tx, tx.tenantId))) return false;
  if (!(await standingOf(tx)).takesEntries) return false;
  const before = new Date(now.getTime() - WEBSITE_SEEN_EVERY_MS);
  const r = await tx.db
    .updateTable('inbound.website')
    .set({ last_seen_at: now })
    .where('id', '=', websiteId)
    .where('status', '=', 'active')
    .where((eb) => eb.or([eb('last_seen_at', 'is', null), eb('last_seen_at', '<', before)]))
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}
