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
import type { Database, TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { tryLifecycleLockShared } from '../tenancy/lifecycle-lock.ts';
import { isAllowedOrigin, MAX_ORIGINS } from './hosted-forms.ts';
import { MAX_COPIES, standingOf, theOneThatTakesEntries } from './public-key.ts';

export type ConsentMode = 'immediate' | 'wait';
export type WebsiteStatus = 'active' | 'paused';
export const CONSENT_MODES: readonly ConsentMode[] = ['immediate', 'wait'];
export const WEBSITE_STATUSES: readonly WebsiteStatus[] = ['active', 'paused'];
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
}

export interface WebsiteSettings {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly consentMode?: ConsentMode;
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
};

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
});

export async function listWebsites(tx: TenantTx): Promise<WebsiteView[]> {
  const rows = await tx.db
    .selectFrom('inbound.website')
    .select([...COLUMNS])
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
    .select([...COLUMNS])
    .where('id', '=', id);
  if (opts.lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r && view(r);
}

/** A new website with a key made here; a setting that is not allowed is refused (400 with the field). */
export async function addWebsite(c: WebsiteCtx, s: WebsiteSettings): Promise<WebsiteView> {
  const problem = websiteSettingsProblem(s);
  if (problem) refuse(problem);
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
    })
    .returning([...COLUMNS])
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.website_created',
    entityType: 'website',
    entityId: r.id,
    data: { consent_mode: r.consent_mode },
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
  const r = await c.tx.db
    .updateTable('inbound.website')
    .set({
      name: s.name.trim(),
      allowed_origins: [...s.allowedOrigins],
      consent_mode: s.consentMode ?? cur.consentMode,
      status: s.status,
      version: cur.version + 1,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .returning([...COLUMNS])
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.website_updated',
    entityType: 'website',
    entityId: r.id,
    data: { status: r.status, consent_mode: r.consent_mode, version: r.version },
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

/** What the script asks of one website, read as its tenant (the router role may not read the mode); undefined: unknown. */
export async function readWebsiteTracking(
  tx: TenantTx,
  websiteId: string,
): Promise<{ status: WebsiteStatus; consentMode: ConsentMode } | undefined> {
  if (!isUuid(websiteId)) return undefined;
  const r = await tx.db
    .selectFrom('inbound.website')
    .select(['status', 'consent_mode'])
    .where('id', '=', websiteId)
    .executeTakeFirst();
  return r && { status: r.status, consentMode: r.consent_mode };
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
