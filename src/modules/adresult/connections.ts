// M16 C0 (plan m16-12b-14 section 4, changes 2 to 5): a business's connections to Meta and Google. Storage and life cycle only: no
// route, no screen and no call to Meta or Google (those come with 12b, 13a and 14a). The token is kept in the secret store; this
// table holds only its reference, and no token, dataset id or account id goes into a log, an audit row, the change feed, an
// error or a work item.
//
// Names for the tests (settled; the test-writer uses these):
//   AD_CONNECTION_PURPOSES ['results', 'test', 'whatsapp'] (Google: only 'results'), AD_CONNECTION_STATUSES ['pending', 'active',
//   'needs_token', 'removed'], AD_CONNECTION_HEALTHS ['ok', 'access_expired', 'blocked'], AD_CONNECTION_SECRET_PURPOSE
//   { meta: 'meta_events_token', google: 'google_ads_refresh' }, AD_CONNECTION_PENDING_MS = 1 hour, AD_GOOGLE_SIGN_INS_OPEN = 5,
//   AD_CONNECTION_STORE_DEADLINE_MS = 1 minute (the most one putAt may take before the save gives up)
//   types AdConnection (never the reference; `hasSecret`), AdConnectionInput, AdConnectionPurpose, AdConnectionStatus,
//   AdConnectionHealth, ConnectionRun, ConnectionDeps, AdConnectionNotStored (the error of a token that could not be kept)
//   reads:    listAdConnections(tx, { platform?, withRemoved? }), getAdConnection(tx, id),
//             activeAdConnection(tx, platform, purpose) -> { connection, secretRef } | undefined   (for the senders, 12a/13a/14b)
//             adConnectionAccount(tx, platform, id) -> AdConnectionAccount | undefined   (M16-13a part 2: the adapter's account of a
//             turn's connection, one active row: purpose, account, login account, WhatsApp account, secret reference)
//   steps:    reserveAdConnection(c, input) -> { id, secretRef }      a `pending` row with a new reference, committed first
//             storeAdConnectionToken(d, { id, secretRef }, token)       putAt, then the row is checked again (gone: secret removed)
//             activateAdConnection(c, id) -> { connection, replaced }   the swap, one transaction, no gap (M16-14a part 2: a Google
//                                                                        swap to other account numbers ends the `checking` results
//                                                                        `unknown`, reason no_answer: Google's status question needs
//                                                                        the same accounts)
//             endAdConnectionBeingMade(tx, clock, id)                    a `pending` row ends `removed` (a Google sign-in that failed)
//             connectAdPlatform(d, input, token) -> AdConnection         the whole order: reserve, store, check, swap, forget old
//             removeAdConnection(c, id) -> { removed, resultsEnded }    `removed` (+ mode off for results), its rows end
//             disconnectAdPlatform(d, id)                                remove, then delete its secret
//             setAdConnectionHealth(tx, now, id, health, code?)
//   clean-up: forgetAdConnectionSecrets(d) -> { secretsRemoved, pendingEnded }   secret first, then the reference (a row that was
//             never active keeps its reference until its hour is over, see below)
//             cleanUpAdConnections(d) -> { secretsRemoved, pendingEnded, signInsDeleted }   the hourly check
//             purgeGoogleSignIns(tx, now) -> number
//             endEveryAdConnection(d) -> number   the offboarding step `ad_result_connections` (secret first, then the reference)
//   restore:  adConnectionExportSource, adConnectionRestoreSink (export-sources.ts; both are in the module's lists)
//   The hourly check's log code in the worker: 'ad_results.connection_cleanup_failed'. The offboarding step is AD_RESULT_CONNECTIONS
//   = 'ad_result_connections' (src/platform/tenancy/offboarding.ts, run from src/app/offboarding.ts).
//
// The order of a connection (change 2): reserve a `pending` row with a new reference and commit it; store the token at that
// reference; check the row is still there (if not, remove the secret again); then swap in one transaction: the old `active` row
// and any `needs_token` row of the same platform and purpose become `removed` (keeping their reference), the new one becomes
// `active`. Only then are the old secrets deleted; the reference is emptied after the store said they are gone ("not found" counts
// as gone). A crash between any two steps leaves a row that names the secret, never a secret without a row: the hourly clean-up
// ends `pending` rows older than an hour and deletes the secret of every row that is not `active` and still has a reference.
// A save can be slow: its putAt may land after a second save ended its row and deleted "its" secret. So the reference of a row
// that was NEVER active (health_changed_at is null) is emptied only once the hour of its putAt is over (created_at older than
// AD_CONNECTION_PENDING_MS); the store may delete earlier and again, only the emptying waits. Every putAt has its own deadline of
// AD_CONNECTION_STORE_DEADLINE_MS, far below the hour: the secret stores of today (in memory, local file) have none of their own,
// and a store client of later (AWS) must set its own request timeout below the hour as well. A connection is never deleted: it
// ends `removed`.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { newSecretRef, SecretError, type SecretRef, type SecretStore } from '../../platform/secrets/index.ts';
import { getAdResultSetting, lockAdResultSettingRow, setAdResultMode } from './settings.ts';
import {
  type AdChannel,
  type AdMode,
  type AdPlatform,
  type AdResultCtx,
  type AdResultWake,
  isAdPlatform,
} from './types.ts';

export const AD_CONNECTION_PURPOSES = ['results', 'test', 'whatsapp'] as const;
export type AdConnectionPurpose = (typeof AD_CONNECTION_PURPOSES)[number];
export const AD_CONNECTION_STATUSES = ['pending', 'active', 'needs_token', 'removed'] as const;
export type AdConnectionStatus = (typeof AD_CONNECTION_STATUSES)[number];
export const AD_CONNECTION_HEALTHS = ['ok', 'access_expired', 'blocked'] as const;
export type AdConnectionHealth = (typeof AD_CONNECTION_HEALTHS)[number];
/** the secret store's purpose code of each platform's token (a name of the use, never of the value) */
export const AD_CONNECTION_SECRET_PURPOSE: Readonly<Record<AdPlatform, string>> = {
  meta: 'meta_events_token',
  google: 'google_ads_refresh',
};
/** a connection being made for longer than this is ended by the hourly clean-up */
export const AD_CONNECTION_PENDING_MS = 3_600_000;
/** the most one putAt of a save may take; far below AD_CONNECTION_PENDING_MS, the time a never-active row keeps its reference */
export const AD_CONNECTION_STORE_DEADLINE_MS = 60_000;
/** at most this many Google sign-ins open per business (M16-14a starts them) */
export const AD_GOOGLE_SIGN_INS_OPEN = 5;

/** A connection as every reader sees it: never the reference of its secret, only whether it has one. */
export interface AdConnection {
  id: string;
  platform: AdPlatform;
  purpose: AdConnectionPurpose;
  /** a Meta dataset id, or a Google customer number (10 digits); never logged */
  accountId: string;
  loginAccountId: string | null;
  waAccountId: string | null;
  status: AdConnectionStatus;
  hasSecret: boolean;
  health: AdConnectionHealth;
  healthCode: string | null;
  healthChangedAt: Date | null;
  checkedAt: Date | null;
  connectedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdConnectionInput {
  platform: AdPlatform;
  purpose: AdConnectionPurpose;
  accountId: string;
  loginAccountId?: string | null;
  waAccountId?: string | null;
  /** the staff member who connects (a Membership id) */
  connectedBy?: string | null;
}

/** Runs a function in a transaction of the business (one per call; the secret store is never called inside one). */
export type ConnectionRun = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
export interface ConnectionDeps {
  tenantId: string;
  run: ConnectionRun;
  secrets: Pick<SecretStore, 'putAt' | 'remove'>;
  clock: Clock;
  actor: AdResultCtx['actor'];
  /** M16-12a: wakes the sender once a connection works (sender.ts `adResultWakeOf`) */
  wake?: AdResultWake | undefined;
}

/** The token could not be kept: nothing is connected. Its message names no reference and no value. */
export class AdConnectionNotStored extends Error {
  constructor() {
    super('ad connection: the token could not be stored');
    this.name = 'AdConnectionNotStored';
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
const date = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

const COLUMNS = [
  'id',
  'platform',
  'purpose',
  'account_id',
  'login_account_id',
  'wa_account_id',
  'secret_ref',
  'status',
  'health',
  'health_code',
  'health_changed_at',
  'checked_at',
  'connected_by',
  'version',
  'created_at',
  'updated_at',
] as const;
// biome-ignore lint/suspicious/noExplicitAny: a row of COLUMNS as the driver gives it
const toConnection = (r: any): AdConnection => ({
  id: r.id,
  platform: r.platform,
  purpose: r.purpose,
  accountId: r.account_id,
  loginAccountId: r.login_account_id,
  waAccountId: r.wa_account_id,
  status: r.status,
  hasSecret: r.secret_ref !== null,
  health: r.health,
  healthCode: r.health_code,
  healthChangedAt: date(r.health_changed_at),
  checkedAt: date(r.checked_at),
  connectedBy: r.connected_by,
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

/** The connections of the business, oldest first; removed ones only when asked. */
export async function listAdConnections(
  tx: TenantTx,
  q: { platform?: AdPlatform; withRemoved?: boolean } = {},
): Promise<AdConnection[]> {
  let query = tx.db.selectFrom('adresult.connection').select(COLUMNS).orderBy('created_at').orderBy('id');
  if (q.platform) query = query.where('platform', '=', q.platform);
  if (!q.withRemoved) query = query.where('status', '<>', 'removed');
  return (await query.execute()).map(toConnection);
}

/** One connection; another business's answers like an unknown one. */
export async function getAdConnection(tx: TenantTx, id: string): Promise<AdConnection | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('adresult.connection')
    .select(COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toConnection(r) : undefined;
}

/** The connection a channel of a platform sends over in a mode: the sender, the log and the warnings ask here. */
export function purposeOf(
  platform: AdPlatform,
  channel: AdChannel,
  mode: Exclude<AdMode, 'off'>,
): AdConnectionPurpose {
  if (channel === 'whatsapp') return 'whatsapp';
  return platform === 'meta' && mode === 'test' ? 'test' : 'results';
}

/**
 * M16-12b: the connection people see for a platform and purpose, the one a Swap replaces: the working one, or one that waits for
 * its token to be entered again (`needs_token`). At most one (a swap removes both kinds).
 */
export async function currentAdConnection(
  tx: TenantTx,
  platform: AdPlatform,
  purpose: AdConnectionPurpose,
): Promise<AdConnection | undefined> {
  const r = await tx.db
    .selectFrom('adresult.connection')
    .select(COLUMNS)
    .where('platform', '=', platform)
    .where('purpose', '=', purpose)
    .where('status', 'in', ['active', 'needs_token'])
    .orderBy('updated_at', 'desc')
    .executeTakeFirst();
  return r ? toConnection(r) : undefined;
}

/** The working connection of a platform and purpose, with the reference of its token, for the sender only. */
export async function activeAdConnection(
  tx: TenantTx,
  platform: AdPlatform,
  purpose: AdConnectionPurpose,
): Promise<{ connection: AdConnection; secretRef: SecretRef } | undefined> {
  const r = await tx.db
    .selectFrom('adresult.connection')
    .select(COLUMNS)
    .where('platform', '=', platform)
    .where('purpose', '=', purpose)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return r?.secret_ref ? { connection: toConnection(r), secretRef: r.secret_ref as SecretRef } : undefined;
}

/**
 * M16-12b: an id as people type it: spaces and dashes go (a Google customer id is shown as 123-456-7890), then the form of C0 (a
 * Meta dataset or WhatsApp account 1 to 20 digits, a Google customer or login id exactly 10). A wrong one names the field, never
 * the value.
 */
export function typedAdId(field: string, platform: AdPlatform, text: unknown): string {
  const v = typeof text === 'string' ? text.replace(/[\s-]/g, '') : '';
  if (!(platform === 'google' ? /^[0-9]{10}$/ : /^[0-9]{1,20}$/).test(v)) bad(field, 'invalid');
  return v;
}

/**
 * M16-12a: the token reference of the connection a sender turn was given, while that connection is still active (a swap, a
 * Disconnect or a restore since: undefined, and no request goes).
 */
export async function turnAdConnection(
  tx: TenantTx,
  id: string,
): Promise<{ id: string; secretRef: SecretRef } | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('adresult.connection')
    .select(['id', 'secret_ref'])
    .where('id', '=', id)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return r?.secret_ref ? { id: r.id, secretRef: r.secret_ref as SecretRef } : undefined;
}

/** M16-13a part 2: what an adapter needs of the connection a turn goes over (ids and a reference; never logged). */
export interface AdConnectionAccount {
  purpose: AdConnectionPurpose;
  accountId: string;
  loginAccountId: string | null;
  waAccountId: string | null;
  secretRef: SecretRef;
}

/**
 * M16-13a part 2: the account of ONE connection for an adapter, all from the same row: the platform asked for, `active` only, with
 * a secret reference. Pending, needs_token, removed, another platform, another business's id (RLS) or a malformed id: undefined.
 * Run it in the turn's own business (the work item's tenant), never in another transaction of the caller's.
 */
export async function adConnectionAccount(
  tx: TenantTx,
  platform: AdPlatform,
  id: string,
): Promise<AdConnectionAccount | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('adresult.connection')
    .select(['purpose', 'account_id', 'login_account_id', 'wa_account_id', 'secret_ref'])
    .where('id', '=', id)
    .where('platform', '=', platform)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!r?.secret_ref) return undefined;
  return {
    purpose: r.purpose as AdConnectionPurpose,
    accountId: r.account_id,
    loginAccountId: r.login_account_id,
    waAccountId: r.wa_account_id,
    secretRef: r.secret_ref as SecretRef,
  };
}

const DIGITS = (max: number) => new RegExp(`^[0-9]{1,${max}}$`);
const TEN = /^[0-9]{10}$/;

/** The row as it is stored; throws bad_request naming the field only (never its value). */
function checked(i: AdConnectionInput): Required<AdConnectionInput> {
  if (!isAdPlatform(i.platform)) bad('platform', 'invalid');
  if (!AD_CONNECTION_PURPOSES.includes(i.purpose)) bad('purpose', 'invalid');
  if (i.platform === 'google' && i.purpose !== 'results') bad('purpose', 'meta_only');
  const account = typeof i.accountId === 'string' ? i.accountId.trim() : '';
  if (!(i.platform === 'google' ? TEN : DIGITS(20)).test(account)) bad('account_id', 'invalid');
  const login = i.loginAccountId ?? null;
  if (login !== null && (i.platform !== 'google' || !TEN.test(login))) bad('login_account_id', 'invalid');
  const wa = i.waAccountId ?? null;
  if ((i.purpose === 'whatsapp') !== (wa !== null))
    bad('wa_account_id', i.purpose === 'whatsapp' ? 'required' : 'invalid');
  if (wa !== null && !DIGITS(20).test(wa)) bad('wa_account_id', 'invalid');
  const by = i.connectedBy ?? null;
  if (by !== null && !isUuid(by)) bad('connected_by', 'invalid');
  return {
    platform: i.platform,
    purpose: i.purpose,
    accountId: account,
    loginAccountId: login,
    waAccountId: wa,
    connectedBy: by,
  };
}

/**
 * Step 1: a `pending` row with a new reference, in the caller's transaction (commit it before the token is stored). A connection
 * still being made for the same platform and purpose is ended (`removed`, its reference kept for the clean-up), so a second try
 * never waits for the first.
 */
export async function reserveAdConnection(
  c: AdResultCtx,
  input: AdConnectionInput,
): Promise<{ id: string; secretRef: SecretRef }> {
  const i = checked(input);
  const now = c.clock.now();
  await lockAdResultSettingRow(c.tx, now, i.platform); // the one lock order: setting, connections, results
  await c.tx.db
    .updateTable('adresult.connection')
    .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
    .where('platform', '=', i.platform)
    .where('purpose', '=', i.purpose)
    .where('status', '=', 'pending')
    .execute();
  const secretRef = newSecretRef(AD_CONNECTION_SECRET_PURPOSE[i.platform]);
  const r = await c.tx.db
    .insertInto('adresult.connection')
    .values({
      platform: i.platform,
      purpose: i.purpose,
      account_id: i.accountId,
      login_account_id: i.loginAccountId,
      wa_account_id: i.waAccountId,
      secret_ref: secretRef,
      status: 'pending',
      connected_by: i.connectedBy,
      created_at: now,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id: r.id, secretRef };
}

/**
 * M16-12b: after a Connect whose token was not kept, whether somebody else connected the same platform and purpose meanwhile:
 * another row is being made, or the working connection is not the one the person saw (then their view is old, 412).
 */
export async function adConnectionMovedOn(
  tx: TenantTx,
  platform: AdPlatform,
  purpose: AdConnectionPurpose,
  ownId: string,
  seen: Pick<AdConnection, 'id' | 'version'> | undefined,
): Promise<boolean> {
  const other = await tx.db
    .selectFrom('adresult.connection')
    .select('id')
    .where('platform', '=', platform)
    .where('purpose', '=', purpose)
    .where('status', '=', 'pending')
    .where('id', '!=', ownId)
    .executeTakeFirst();
  if (other) return true;
  const now = await currentAdConnection(tx, platform, purpose);
  return now?.id !== seen?.id || now?.version !== seen?.version;
}

/** Is the reserved row still being made, with this reference? */
async function reservationStands(tx: TenantTx, id: string, ref: SecretRef): Promise<boolean> {
  return !!(await tx.db
    .selectFrom('adresult.connection')
    .select('id')
    .where('id', '=', id)
    .where('secret_ref', '=', ref)
    .where('status', '=', 'pending')
    .executeTakeFirst());
}

/** Removes one secret; one that is already gone is fine. Any other failure is thrown (the reference then stays). */
async function removeSecret(
  secrets: Pick<SecretStore, 'remove'>,
  ref: string,
  tenantId?: string,
): Promise<void> {
  // another deployment's or business's secret is not "gone": thrown with its code, so the reference stays
  try {
    await secrets.remove(ref as SecretRef, tenantId);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}

/** true when the putAt finished in time; false when it failed or passed its deadline (its error is not passed on) */
async function withinDeadline(put: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), AD_CONNECTION_STORE_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    // not passed on: a store's own message could name the reference
    return await Promise.race([
      put.then(
        () => true,
        () => false,
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Step 2, outside any transaction: the token goes to the reserved reference; then the row is checked again. A row that was ended
 * meanwhile (a second try, the clean-up) gets its secret removed again, and nothing is connected (`AdConnectionNotStored`).
 */
export async function storeAdConnectionToken(
  d: Pick<ConnectionDeps, 'tenantId' | 'run' | 'secrets'>,
  reserved: { id: string; secretRef: SecretRef },
  token: string,
): Promise<void> {
  const stored = await withinDeadline(d.secrets.putAt(d.tenantId, reserved.secretRef, token));
  if (!(await d.run((tx) => reservationStands(tx, reserved.id, reserved.secretRef)))) {
    // if this fails, the clean-up removes it: the row still names it, because a row that was never active keeps its reference
    // for the hour (forgetAdConnectionSecrets), and this putAt ended within its deadline, far inside that hour
    await removeSecret(d.secrets, reserved.secretRef, d.tenantId).catch(() => undefined);
    throw new AdConnectionNotStored();
  }
  if (!stored) {
    // a putAt past its deadline may still land: the row names the reference, and the clean-up deletes it after its hour
    await removeSecret(d.secrets, reserved.secretRef, d.tenantId).catch(() => undefined);
    throw new AdConnectionNotStored();
  }
}

/**
 * Step 3, the swap, in the caller's transaction: the old working connection and any `needs_token` one of the same platform and
 * purpose become `removed` (their references stay until their secrets are gone), and this one becomes `active` with health `ok`.
 * Refused with 412 and the field code `connection: connect_ended` when the row is not being made any more (the hourly clean-up or
 * another Connect ended it): the person enters the token again.
 */
export async function activateAdConnection(
  c: AdResultCtx,
  id: string,
  o: { replaces?: { id: string; version: number } | null } = {},
): Promise<{ connection: AdConnection; replaced: string[] }> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const cur = await lockConnection(c, id);
  if (!cur) throw new ProblemError('not_found');
  if (cur.status !== 'pending')
    throw new ProblemError('precondition_failed', {
      errors: [{ field: 'connection', code: 'connect_ended' }],
    });
  if (o.replaces !== undefined) {
    // M16-12b: a Swap replaces exactly the connection the person saw, working or waiting for its token (412 when another was made
    // or changed meanwhile); a first Connect (`null`) finds none
    const active = await c.tx.db
      .selectFrom('adresult.connection')
      .select(['id', 'version'])
      .where('platform', '=', cur.platform)
      .where('purpose', '=', cur.purpose)
      .where('status', 'in', ['active', 'needs_token'])
      .forUpdate()
      .executeTakeFirst();
    const same =
      o.replaces === null
        ? active === undefined
        : active !== undefined && active.id === o.replaces.id && active.version === o.replaces.version;
    if (!same) throw new ProblemError('precondition_failed');
  }
  const now = c.clock.now();
  const replaced = await c.tx.db
    .updateTable('adresult.connection')
    .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
    .where('platform', '=', cur.platform)
    .where('purpose', '=', cur.purpose)
    .where('status', 'in', ['active', 'needs_token'])
    .returning(['id', 'version', 'account_id', 'login_account_id'])
    .execute();
  // M16-14a part 2 (decision 12): Google answers its status question only for the accounts that sent; other numbers end what waits
  // for an answer, in this transaction. The same numbers keep being asked.
  if (
    cur.platform === 'google' &&
    replaced.some((x) => x.account_id !== cur.account_id || x.login_account_id !== cur.login_account_id)
  )
    await sql`
      update adresult.ad_result
         set state = 'unknown', reason = 'no_answer', finished_at = ${now}, lease_until = null, next_attempt_at = null
       where platform = 'google' and state = 'checking'`.execute(c.tx.db);
  // M16-12b: the new connection's version is above the one it replaced, so its ETag never equals one a person read before
  const above = Math.max(0, ...replaced.map((x) => x.version));
  const r = await c.tx.db
    .updateTable('adresult.connection')
    .set((eb) => ({
      status: 'active',
      health: 'ok',
      health_code: null,
      health_changed_at: now,
      checked_at: now,
      version: sql<number>`greatest(${eb.ref('version')} + 1, ${above + 1})`,
      updated_at: now,
    }))
    .where('id', '=', id)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result_connection.connected',
    entityType: 'ad_result_connection',
    entityId: id,
    data: { platform: cur.platform, purpose: cur.purpose, replaced: replaced.length },
  });
  // M16-12a: results that waited for a working connection go now
  await c.wake?.(c.tx, cur.platform, now);
  return { connection: toConnection(r), replaced: replaced.map((x) => x.id) };
}

/**
 * The connection row, locked FOR UPDATE after its platform's setting row (the one lock order: setting, connections, results).
 * The platform is read first without a lock; it never changes.
 */
async function lockConnection(
  c: Pick<AdResultCtx, 'tx' | 'clock'>,
  id: string,
): Promise<
  | {
      id: string;
      platform: AdPlatform;
      purpose: AdConnectionPurpose;
      status: string;
      version: number;
      account_id: string;
      login_account_id: string | null;
    }
  | undefined
> {
  const seen = await c.tx.db
    .selectFrom('adresult.connection')
    .select('platform')
    .where('id', '=', id)
    .executeTakeFirst();
  if (!seen) return undefined;
  await lockAdResultSettingRow(c.tx, c.clock.now(), seen.platform as AdPlatform);
  const cur = await c.tx.db
    .selectFrom('adresult.connection')
    .select(['id', 'platform', 'purpose', 'status', 'version', 'account_id', 'login_account_id'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  return cur
    ? { ...cur, platform: cur.platform as AdPlatform, purpose: cur.purpose as AdConnectionPurpose }
    : undefined;
}

/**
 * M16-14a part 2: a row still being made ends `removed` (its reference stays for the hourly clean-up, as every row never active).
 * The platform's setting row first (the one lock order). Anything but a `pending` row is left as it is.
 */
export async function endAdConnectionBeingMade(tx: TenantTx, clock: Clock, id: string): Promise<void> {
  if (!isUuid(id)) return;
  const cur = await lockConnection({ tx, clock }, id);
  const now = clock.now();
  if (cur?.status !== 'pending') return;
  await tx.db
    .updateTable('adresult.connection')
    .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
    .where('id', '=', id)
    .where('status', '=', 'pending')
    .execute();
}

/**
 * The whole order of a connection with a token the caller already has (Meta: typed; Google: from the sign-in): reserve, store,
 * check, swap, then delete the secrets of what it replaced. A failure after the reservation leaves a row the clean-up ends.
 */
export async function connectAdPlatform(
  d: ConnectionDeps,
  input: AdConnectionInput,
  token: string,
): Promise<AdConnection> {
  const ctx = (tx: TenantTx): AdResultCtx => ({ tx, clock: d.clock, actor: d.actor, wake: d.wake });
  const reserved = await d.run((tx) => reserveAdConnection(ctx(tx), input));
  await storeAdConnectionToken(d, reserved, token);
  const { connection } = await d.run((tx) => activateAdConnection(ctx(tx), reserved.id));
  // the old secrets: now, or by the hourly clean-up when the store fails here
  await forgetAdConnectionSecrets(d).catch(() => undefined);
  return connection;
}

/** The channel of the send rows a connection serves. */
const channelOf = (purpose: AdConnectionPurpose): AdChannel => (purpose === 'whatsapp' ? 'whatsapp' : 'main');

/**
 * Remove, in the caller's transaction: the row becomes `removed` (its reference stays until the secret is gone). Removing the
 * connection the main way sends over in the platform's mode switches the platform off (`results`, or Meta's `test` one in test
 * mode); removing Meta's `results` one in test mode leaves test mode on. Answers the mode after it. The send
 * rows that connection would send end, all `switched_off`: waiting ones never tried `not_sent`; waiting ones tried before, rows
 * being sent (their lease ends) and rows the platform still checks `unknown`. A request in the air at that moment can still arrive. Another business's connection answers like an unknown one.
 */
export async function removeAdConnection(
  c: AdResultCtx,
  id: string,
  o: { expectedVersion?: number } = {},
): Promise<{ removed: boolean; resultsEnded: number; mode: AdMode }> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const cur = await lockConnection(c, id);
  if (!cur) throw new ProblemError('not_found');
  // M16-12b: a connection somebody changed since it was read is not removed (412)
  if (o.expectedVersion !== undefined && cur.version !== o.expectedVersion)
    throw new ProblemError('precondition_failed');
  if (cur.status === 'removed')
    return { removed: false, resultsEnded: 0, mode: (await getAdResultSetting(c.tx, cur.platform)).mode };
  const now = c.clock.now();
  await c.tx.db
    .updateTable('adresult.connection')
    .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
    .where('id', '=', id)
    .execute();
  // only a working connection sends, and only the one its way sends over in the mode now: the main way's -> the platform goes off
  // (and its rows end); WhatsApp's -> its own rows end. With the platform off, the rows of `results` and `whatsapp` still end.
  let ends = false;
  // the setting's row is locked since `lockConnection`: a mode changed at the same moment is seen here, or waits for this
  let mode = (await getAdResultSetting(c.tx, cur.platform)).mode;
  if (cur.status === 'active') {
    const channel = channelOf(cur.purpose);
    ends = mode === 'off' ? cur.purpose !== 'test' : purposeOf(cur.platform, channel, mode) === cur.purpose;
  }
  let resultsEnded = 0;
  if (ends) {
    const r = await sql<{ id: string }>`
      update adresult.ad_result
         set state = case when state = 'waiting' and attempts = 0 then 'not_sent' else 'unknown' end,
             reason = 'switched_off', finished_at = ${now}, lease_until = null, next_attempt_at = null,
             first_attempt_at = case when state = 'sending' then coalesce(first_attempt_at, last_attempt_at)
                                     else first_attempt_at end
       where platform = ${cur.platform} and channel = ${channelOf(cur.purpose)}
         and state in ('waiting', 'sending', 'checking')
      returning id`.execute(c.tx.db);
    resultsEnded = r.rows.length;
    // after the rows: switching off would end the checked ones itself and they would not be counted here
    if (channelOf(cur.purpose) === 'main' && mode !== 'off') {
      await setAdResultMode(c, cur.platform, 'off');
      mode = 'off';
    }
  }
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result_connection.removed',
    entityType: 'ad_result_connection',
    entityId: id,
    data: { platform: cur.platform, purpose: cur.purpose, results_ended: resultsEnded },
  });
  return { removed: true, resultsEnded, mode };
}

/** Remove, then delete its secret (or leave that to the hourly clean-up when the store fails now). */
export async function disconnectAdPlatform(
  d: ConnectionDeps,
  id: string,
): Promise<{ removed: boolean; resultsEnded: number; mode: AdMode }> {
  const out = await d.run((tx) => removeAdConnection({ tx, clock: d.clock, actor: d.actor }, id));
  await forgetAdConnectionSecrets(d).catch(() => undefined);
  return out;
}

/**
 * What the platform answered about a connection, in the caller's transaction; a short code only. Locks the platform's setting row
 * first (the one lock order). A connection that becomes healthy again wakes the sender (`wake`, when given).
 */
export async function setAdConnectionHealth(
  tx: TenantTx,
  now: Date,
  id: string,
  health: AdConnectionHealth,
  code: string | null = null,
  wake?: AdResultWake,
): Promise<boolean> {
  if (!isUuid(id) || !AD_CONNECTION_HEALTHS.includes(health)) return false;
  if (code !== null && !/^[a-z0-9_]{1,64}$/.test(code)) code = 'unknown';
  const seen = await tx.db
    .selectFrom('adresult.connection')
    .select(['platform', 'health'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!seen) return false;
  await lockAdResultSettingRow(tx, now, seen.platform as AdPlatform);
  const r = await sql<{ was: string }>`
    update adresult.connection c
       set health = ${health}, health_code = ${code}, checked_at = ${now},
           health_changed_at = case when c.health is distinct from ${health} then ${now} else c.health_changed_at end
      from (select health as was from adresult.connection where id = ${id}) o
     where c.id = ${id} and c.status = 'active'
    returning o.was`.execute(tx.db);
  const was = r.rows[0]?.was;
  if (was === undefined) return false;
  if (health === 'ok' && was !== 'ok') await wake?.(tx, seen.platform as AdPlatform, now);
  return true;
}

/**
 * The clean-up of secrets nobody uses (change 2): a connection still being made after an hour is ended first (so it can never
 * become active without its secret); then every row that is not `active` and still names a secret gets the secret deleted, and
 * only then its reference emptied. "Not found" in the store counts as deleted. A failure leaves the reference for the next run.
 * A row that was never active keeps its reference until its hour is over (a slow putAt may still land): its secret is deleted
 * on every run until then, and the reference emptied on the first run after.
 */
export async function forgetAdConnectionSecrets(
  d: Pick<ConnectionDeps, 'run' | 'secrets' | 'clock'>,
): Promise<{ secretsRemoved: number; pendingEnded: number }> {
  const now = d.clock.now();
  const windowStart = new Date(now.getTime() - AD_CONNECTION_PENDING_MS);
  const pendingEnded = await d.run(async (tx) => {
    const r = await tx.db
      .updateTable('adresult.connection')
      .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
      .where('status', '=', 'pending')
      .where('created_at', '<', windowStart)
      .returning('id')
      .execute();
    return r.length;
  });
  const left = await d.run((tx) =>
    tx.db
      .selectFrom('adresult.connection')
      .select(['id', 'secret_ref'])
      .where('status', 'in', ['removed', 'needs_token'])
      .where('secret_ref', 'is not', null)
      .orderBy('id')
      .execute(),
  );
  let secretsRemoved = 0;
  for (const row of left) {
    await removeSecret(d.secrets, row.secret_ref as string);
    await d.run((tx) =>
      tx.db
        .updateTable('adresult.connection')
        .set({ secret_ref: null })
        .where('id', '=', row.id)
        .where('secret_ref', '=', row.secret_ref)
        .where('status', '<>', 'active')
        // was active once (its putAt is long over), or its hour is over
        .where((eb) => eb.or([eb('health_changed_at', 'is not', null), eb('created_at', '<', windowStart)]))
        .execute(),
    );
    secretsRemoved++;
  }
  return { secretsRemoved, pendingEnded };
}

/**
 * Google sign-ins whose 10 minutes are over go (used or not); in the caller's transaction. M16-14c: never a pick that holds a
 * secret (google-pick.ts `finishGooglePicks` removes the secret first, then its row).
 */
export async function purgeGoogleSignIns(tx: TenantTx, now: Date): Promise<number> {
  const r = await tx.db
    .deleteFrom('adresult.google_sign_in')
    .where('expires_at', '<=', now)
    .where('secret_ref', 'is', null)
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** The hourly check of one business: the secrets nobody uses, and the sign-ins that are over. */
export async function cleanUpAdConnections(
  d: Pick<ConnectionDeps, 'run' | 'clock'> & { secrets?: Pick<SecretStore, 'remove' | 'putAt'> | undefined },
): Promise<{ secretsRemoved: number; pendingEnded: number; signInsDeleted: number }> {
  const signInsDeleted = await d.run((tx) => purgeGoogleSignIns(tx, d.clock.now()));
  if (!d.secrets) {
    // without the store nothing can be deleted; say so only when something waits for it
    const waiting = await d.run((tx) =>
      tx.db
        .selectFrom('adresult.connection')
        .select('id')
        .where('status', '<>', 'active')
        .where('secret_ref', 'is not', null)
        .limit(1)
        .execute(),
    );
    if (waiting.length > 0)
      throw Object.assign(new Error('ad connections: no secret store'), { code: 'secrets_unavailable' });
    return { secretsRemoved: 0, pendingEnded: 0, signInsDeleted };
  }
  return { ...(await forgetAdConnectionSecrets({ ...d, secrets: d.secrets })), signInsDeleted };
}

/**
 * Offboarding (step `ad_result_connections`): every connection that names a secret, working or not, ends `removed`; then its
 * secret is deleted and only after that its reference emptied. No call to Meta or Google: the business ends the access there itself.
 * Safe to run again. Answers how many secrets it deleted.
 */
export async function endEveryAdConnection(
  d: Pick<ConnectionDeps, 'run' | 'secrets' | 'clock'>,
): Promise<number> {
  const now = d.clock.now();
  await d.run((tx) =>
    tx.db
      .updateTable('adresult.connection')
      .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
      .where('status', '<>', 'removed')
      .where('secret_ref', 'is not', null)
      .execute(),
  );
  // a row made after the update above is `pending`: the clean-up's rule would wait an hour, the deletion does not
  const rows = await d.run((tx) =>
    tx.db
      .selectFrom('adresult.connection')
      .select(['id', 'secret_ref', 'status'])
      .where('secret_ref', 'is not', null)
      .orderBy('id')
      .execute(),
  );
  let removed = 0;
  for (const row of rows) {
    if (row.status !== 'removed')
      await d.run((tx) =>
        tx.db
          .updateTable('adresult.connection')
          .set((eb) => ({ status: 'removed', version: eb('version', '+', 1), updated_at: now }))
          .where('id', '=', row.id)
          .execute(),
      );
    await removeSecret(d.secrets, row.secret_ref as string);
    await d.run((tx) =>
      tx.db
        .updateTable('adresult.connection')
        .set({ secret_ref: null })
        .where('id', '=', row.id)
        .where('secret_ref', '=', row.secret_ref)
        .execute(),
    );
    removed++;
  }
  return removed;
}
