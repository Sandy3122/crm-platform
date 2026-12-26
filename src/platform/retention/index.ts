// Retention hold and erasure ledger (PADR-029, 042; 05e §2.3; PADR-067 option b). The one place that writes
// platform.retention_hold, platform.erasure_ledger and platform.erasure_fingerprint.
//
// Rules stated here (tested in test/retention.test.ts):
//  * A hold names one record (entity type + id), a reason CODE and a review date; never free text. One open hold
//    per record. Releasing needs a reason code; a released hold stays released (database trigger).
//  * A held record cannot be erased. Placing a hold and recording an erasure take the same per-record lock, so
//    the two can never both succeed.
//  * The ledger holds ids only. Each entry is kept for the erasure lag (35 days, the life of the longest-lived
//    copy); while it is kept, restores skip the id and the API answers 410.
//  * The fingerprint is HMAC-SHA-256 of "<kind>:<normalized value>" under a key derived per tenant from one root
//    key (HKDF, the tenant id as context). It is used only to block re-import. It does not expire with the lag:
//    blocking re-import is for as long as the tenant keeps the setting on (owner-confirm item, TASKS-M1 M1-08).
//  * A clinic that was moved holds the old tenant's rows too, each with whose key made it (M12-02f, copied.ts). They are
//    looked up like its own, and are never a count of people.
//  * The caller normalizes: phones in E.164 (locale component), e-mails trimmed and lower case. The caller also
//    decides which values belong to the person alone (a shared family phone is never fingerprinted).
// Every write records an audit row (ids and codes only). Feed entries and search flags belong to the module that
// owns the record (it knows the record's version).
import { createHmac, hkdfSync } from 'node:crypto';
import type { AuditInput } from '../audit/index.ts';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { HoldReason, HoldReleaseReason } from '../db/schema.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid } from '../ids.ts';

export type { HoldReason, HoldReleaseReason } from '../db/schema.ts';

export const ERASURE_LAG_DAYS = 35;
/** The job that ends the erasure of a Contact (src/modules/contact/erasure.ts); named here because a move asks for it. */
export const CONTACT_ERASURE_KIND = 'contact.erasure';

/**
 * M12-02f: an erasure of this tenant has not deleted everything yet: its job waits, is held, or failed for good. In a clinic that was
 * moved out it would never run, so a move is refused before that.
 */
export async function erasureUnfinished(tx: TenantTx): Promise<boolean> {
  const r = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('kind', '=', CONTACT_ERASURE_KIND)
    .where('state', '<>', 'done')
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}
export const HOLD_REASONS: readonly HoldReason[] = ['dispute', 'legal_request', 'crm_duty', 'other'];
export const RELEASE_REASONS: readonly HoldReleaseReason[] = [
  'resolved',
  'duty_ended',
  'placed_in_error',
  'other',
];

export interface RetentionCtx {
  tx: TenantTx;
  clock: Clock;
  actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
}

export interface Hold {
  id: string;
  entityType: string;
  recordId: string;
  reason: HoldReason;
  /** YYYY-MM-DD */
  reviewOn: string;
  placedBy: string | null;
  placedAt: Date;
  releasedBy: string | null;
  releasedAt: Date | null;
  releaseReason: HoldReleaseReason | null;
  version: number;
}

export interface LedgerEntry {
  id: string;
  entityType: string;
  recordId: string;
  relatedIds: string[];
  erasedAt: Date;
  keepUntil: Date;
}

const ENTITY = /^[a-z][a-z_]{1,39}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const dateText = (d: string | Date): string => {
  if (typeof d === 'string') return d;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
};

interface HoldRow {
  id: string;
  entity_type: string;
  record_id: string;
  reason: HoldReason;
  review_on: string | Date;
  placed_by: string | null;
  placed_at: Date;
  released_by: string | null;
  released_at: Date | null;
  release_reason: HoldReleaseReason | null;
  version: number;
}

const toHold = (r: HoldRow): Hold => ({
  id: r.id,
  entityType: r.entity_type,
  recordId: r.record_id,
  reason: r.reason,
  reviewOn: dateText(r.review_on),
  placedBy: r.placed_by,
  placedAt: r.placed_at,
  releasedBy: r.released_by,
  releasedAt: r.released_at,
  releaseReason: r.release_reason,
  version: r.version,
});

function checkSubject(entityType: string, recordId: string): void {
  if (!ENTITY.test(entityType)) throw new Error('entity type must be a code');
  if (!isUuid(recordId)) throw new Error('record id must be a uuid');
}

/**
 * The per-record lock that makes "is it held?" and "erase it" one step (and two holds one step). Transaction
 * scoped; a key collision between different records only makes one wait for the other.
 */
async function lockSubject(tx: TenantTx, entityType: string, recordId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`retention:${tx.tenantId}:${entityType}:${recordId}`}, 0))`.execute(
    tx.db,
  );
}

// ---------------------------------------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------------------------------------

/** The open hold on a record, if any. */
export async function activeHold(
  tx: TenantTx,
  entityType: string,
  recordId: string,
): Promise<Hold | undefined> {
  if (!isUuid(recordId)) return undefined;
  const r = await tx.db
    .selectFrom('platform.retention_hold')
    .selectAll()
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .where('released_at', 'is', null)
    .executeTakeFirst();
  return r ? toHold(r as HoldRow) : undefined;
}

/** Which of these records are under an open hold. */
export async function heldAmong(tx: TenantTx, entityType: string, recordIds: string[]): Promise<Set<string>> {
  const ids = recordIds.filter(isUuid);
  if (ids.length === 0) return new Set();
  // one array parameter, not one bind parameter per id (PostgreSQL's 65535-parameter limit per statement; a
  // caller with a large candidate set, e.g. a tenant-wide viewer, could otherwise 500 instead of query)
  const rows = await tx.db
    .selectFrom('platform.retention_hold')
    .select('record_id')
    .where('entity_type', '=', entityType)
    .where(sql<boolean>`record_id = any(${ids}::uuid[])`)
    .where('released_at', 'is', null)
    .execute();
  return new Set(rows.map((r) => r.record_id));
}

/** A SQL condition "this record has no open hold", for list queries (`idColumn` is the record id column). */
export function notHeld(entityType: string, idColumn: string) {
  return sql<boolean>`not exists (select 1 from platform.retention_hold h where h.entity_type = ${entityType} and h.record_id = ${sql.ref(idColumn)} and h.released_at is null)`;
}

export interface PlaceHoldInput {
  entityType: string;
  recordId: string;
  reason: HoldReason;
  /** YYYY-MM-DD, today or later in the platform clock's UTC date */
  reviewOn: string;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/**
 * Place a hold. The caller has already checked that the record exists, is visible and is not erased, and holds
 * retention.manage. A second open hold on the same record is refused (409 retention_hold_exists).
 */
export async function placeHold(c: RetentionCtx, i: PlaceHoldInput): Promise<Hold> {
  checkSubject(i.entityType, i.recordId);
  if (!HOLD_REASONS.includes(i.reason)) bad('reason', 'invalid');
  const day = new Date(`${i.reviewOn}T00:00:00Z`);
  if (!DATE.test(i.reviewOn) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== i.reviewOn)
    bad('review_on', 'invalid');
  if (i.reviewOn < c.clock.now().toISOString().slice(0, 10)) bad('review_on', 'in_the_past');

  await lockSubject(c.tx, i.entityType, i.recordId);
  if (await erasedEntry(c.tx, i.entityType, i.recordId)) throw new ProblemError('record_erased');
  if (await activeHold(c.tx, i.entityType, i.recordId)) throw new ProblemError('retention_hold_exists');
  const r = await c.tx.db
    .insertInto('platform.retention_hold')
    .values({
      entity_type: i.entityType,
      record_id: i.recordId,
      reason: i.reason,
      review_on: i.reviewOn,
      placed_by: c.actor.actorId,
      placed_at: c.clock.now(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'retention.hold_placed',
    entityType: i.entityType,
    entityId: i.recordId,
    data: { hold_id: r.id, reason: i.reason },
  });
  return toHold(r as HoldRow);
}

export interface ReleaseHoldInput {
  entityType: string;
  recordId: string;
  reason: HoldReleaseReason;
}

/** Release the open hold on a record (409 retention_hold_not_open when there is none). */
export async function releaseHold(c: RetentionCtx, i: ReleaseHoldInput): Promise<Hold> {
  checkSubject(i.entityType, i.recordId);
  if (!RELEASE_REASONS.includes(i.reason)) bad('reason', 'invalid');
  await lockSubject(c.tx, i.entityType, i.recordId);
  const open = await activeHold(c.tx, i.entityType, i.recordId);
  if (!open) throw new ProblemError('retention_hold_not_open');
  const r = await c.tx.db
    .updateTable('platform.retention_hold')
    .set({
      released_by: c.actor.actorId,
      released_at: c.clock.now(),
      release_reason: i.reason,
      version: open.version + 1,
    })
    .where('id', '=', open.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'retention.hold_released',
    entityType: i.entityType,
    entityId: i.recordId,
    data: { hold_id: open.id, reason: i.reason },
  });
  return toHold(r as HoldRow);
}

/** Every hold of a record, newest first (the history). */
export async function holdHistory(tx: TenantTx, entityType: string, recordId: string): Promise<Hold[]> {
  if (!isUuid(recordId)) return [];
  const rows = await tx.db
    .selectFrom('platform.retention_hold')
    .selectAll()
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .orderBy('placed_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return rows.map((r) => toHold(r as HoldRow));
}

// ---------------------------------------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------------------------------------

/**
 * Per-tenant fingerprint keys derived from versioned root keys (PADR-041 keeps the real roots in the key service).
 * New fingerprints use the current version; lookups try every configured version, so rotating the root never
 * silently lets an erased person's phone back in. Dropping an old root is safe only after re-keying its rows.
 */
export interface FingerprintKeys {
  /** the version new fingerprints are written with */
  readonly current: number;
  /** every configured version, current first */
  readonly versions: readonly number[];
  forTenant(tenantId: string, version?: number): Buffer;
}

export function fingerprintKeys(
  root: Buffer,
  version = 1,
  older: Record<number, Buffer> = {},
): FingerprintKeys {
  const roots = new Map<number, Buffer>([[version, root]]);
  for (const [v, r] of Object.entries(older)) roots.set(Number(v), r);
  for (const [v, r] of roots) {
    if (!Number.isInteger(v) || v < 1 || v > 999) throw new Error('a fingerprint key version is 1 to 999');
    if (r.length < 32) throw new Error('a fingerprint root key must be at least 32 bytes');
  }
  const cache = new Map<string, Buffer>();
  return {
    current: version,
    versions: [version, ...[...roots.keys()].filter((v) => v !== version).sort((a, b) => b - a)],
    forTenant(tenantId: string, v = version): Buffer {
      if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
      const r = roots.get(v);
      if (!r) throw new Error('unknown fingerprint key version');
      const id = `${v}:${tenantId}`;
      let k = cache.get(id);
      if (!k) {
        k = Buffer.from(hkdfSync('sha256', r, 'crm.erasure_fingerprint.v1', tenantId, 32));
        cache.set(id, k);
      }
      return k;
    },
  };
}

export type FingerprintKind = 'phone' | 'email';

/** The keyed fingerprint of an already-normalized value (E.164 phone, lower-case e-mail). */
export function fingerprint(key: Buffer, kind: FingerprintKind, normalized: string): Buffer {
  if (normalized.length === 0) throw new Error('nothing to fingerprint');
  return createHmac('sha256', key).update(`${kind}:${normalized}`).digest();
}

/**
 * Whose keys the fingerprints of the caller's tenant were made with (M12-02f): its own first, then those of the tenants its clinic was
 * moved from. Every look-up of a value goes through this: with the own key alone, a person erased before a move comes back in
 * silence. One index step per owner, however many rows were copied; asked for every new patient, lead and message.
 */
async function keyOwners(tx: TenantTx): Promise<string[]> {
  const r = await sql<{ id: string }>`
    with recursive o(id) as (
      (select key_owner from platform.erasure_fingerprint where key_owner is not null order by key_owner limit 1)
      union all
      select (select f.key_owner from platform.erasure_fingerprint f where f.key_owner > o.id order by f.key_owner limit 1)
        from o where o.id is not null
    )
    select id from o where id is not null`.execute(tx.db);
  return [tx.tenantId, ...r.rows.map((x) => x.id)];
}
/** A row counts only together with the key that made it. */
const madeBy = (tx: TenantTx, owner: string) =>
  sql<boolean>`f.key_owner is not distinct from ${owner === tx.tenantId ? null : owner}::uuid`;

/** No key is configured but somebody was erased here: nobody can tell whose value this is. The caller holds its work (M12-02f). */
export class ErasureKeyMissing extends Error {
  readonly code = 'fingerprint_key_missing';
  /** the latest erasure: what is known to be younger cannot be from before it */
  readonly lastErasedAt: Date;
  constructor(lastErasedAt: Date) {
    super('no erasure fingerprint key configured');
    this.lastErasedAt = lastErasedAt;
  }
}
/**
 * An erasure refused because no erasure key is configured (M12-20-F2). The answer is 500 `internal_error` with the detail
 * `fingerprint_key_missing` (the server's setting is missing; the caller can do nothing about it), and the API logs that reason
 * code. Production does not start without the key, so it is seen only where the key was left out on purpose.
 */
export class ErasureRefusedWithoutKey extends ProblemError {
  constructor() {
    super('internal_error', { detail: 'fingerprint_key_missing' });
    this.message = 'no fingerprint key configured; erasure refused';
  }
}
/** The latest erasure in the caller's tenant that left a fingerprint; undefined when there is none. */
async function lastErasedAt(tx: TenantTx): Promise<Date | undefined> {
  const r = await sql<{ at: Date | null }>`
    select max(l.erased_at) as at from platform.erasure_ledger l
     where exists (select 1 from platform.erasure_fingerprint f where f.ledger_id = l.id)`.execute(tx.db);
  const at = r.rows[0]?.at;
  return at ? new Date(at) : undefined;
}
async function refuseWithoutKey(tx: TenantTx): Promise<void> {
  const at = await lastErasedAt(tx);
  if (at) throw new ErasureKeyMissing(at);
}

/**
 * Would a look-up in the caller's tenant be refused with `ErasureKeyMissing`? Then new people from outside wait. With a key: no,
 * without a query.
 */
export async function erasureKeyMissing(tx: TenantTx, keys: FingerprintKeys | undefined): Promise<boolean> {
  return !keys && (await lastErasedAt(tx)) !== undefined;
}

/**
 * Was this normalized phone or e-mail erased in the caller's tenant, or in one its clinic was moved from? (Imports ask this.)
 * Without a key: no, as long as nobody was erased here; else `ErasureKeyMissing`.
 */
export async function isErasedValue(
  tx: TenantTx,
  keys: FingerprintKeys | undefined,
  kind: FingerprintKind,
  normalized: string,
): Promise<boolean> {
  if (!keys) {
    await refuseWithoutKey(tx);
    return false;
  }
  for (const owner of await keyOwners(tx))
    for (const v of keys.versions) {
      const r = await tx.db
        .selectFrom('platform.erasure_fingerprint as f')
        .select('f.ledger_id')
        .where('f.kind', '=', kind)
        .where('f.key_version', '=', v)
        .where('f.fingerprint', '=', fingerprint(keys.forTenant(owner, v), kind, normalized))
        .where(madeBy(tx, owner))
        .executeTakeFirst();
      if (r) return true;
    }
  return false;
}

/** A value erased again gets a further row, so its latest date is known (the first row alone blocks re-import). */
const nth = (value: string, n: number): string => (n === 1 ? value : `${value}#again:${n}`);

/**
 * When this value was LAST erased in the caller's tenant, or undefined when it never was. Used to tell a message sent
 * before the erasure from one the person wrote afterwards. (Erasures repeated before M12-21 kept only the first date.)
 */
export async function erasedValueAt(
  tx: TenantTx,
  keys: FingerprintKeys | undefined,
  kind: FingerprintKind,
  normalized: string,
): Promise<Date | undefined> {
  return (await erasedValuesAt(tx, keys, kind, [normalized])).get(normalized);
}

/**
 * `erasedValueAt` for many values at once (M12-04: a restore asks it per batch): value -> when it was last erased. A value
 * never erased is absent. Without a key: as `isErasedValue`.
 */
export async function erasedValuesAt(
  tx: TenantTx,
  keys: FingerprintKeys | undefined,
  kind: FingerprintKind,
  normalized: readonly string[],
): Promise<Map<string, Date>> {
  const latest = new Map<string, Date>();
  if (!keys) {
    await refuseWithoutKey(tx);
    return latest;
  }
  for (const owner of await keyOwners(tx))
    for (const v of keys.versions) {
      const key = keys.forTenant(owner, v);
      // the further rows of a value are numbered per key
      let open = [...new Set(normalized)];
      for (let n = 1; open.length > 0; n++) {
        const byPrint = new Map(open.map((x) => [fingerprint(key, kind, nth(x, n)).toString('hex'), x]));
        const r = await sql<{ print: string; erased_at: Date }>`
          select encode(f.fingerprint, 'hex') as print, l.erased_at
            from platform.erasure_fingerprint f
            join platform.erasure_ledger l on l.id = f.ledger_id
           where f.kind = ${kind} and f.key_version = ${v} and ${madeBy(tx, owner)}
             and f.fingerprint in (select decode(x, 'hex') from unnest(${[...byPrint.keys()]}::text[]) x)`.execute(
          tx.db,
        );
        open = [];
        for (const row of r.rows) {
          const value = byPrint.get(row.print) as string;
          const so = latest.get(value);
          if (so === undefined || row.erased_at > so) latest.set(value, row.erased_at);
          open.push(value);
        }
      }
    }
  return latest;
}

/**
 * The check row of one erasure (M12-04): its own ledger id, fingerprinted with the key that wrote the erasure's other rows.
 * Kept as a `phone` value with a prefix no phone number and no provider sender has, so no lookup of an address meets it.
 */
export const keyCheckValue = (ledgerId: string): string => `key-check:${ledgerId}`;

/**
 * Can these keys recognise every value erased in the caller's tenant? Asked before a restore trusts "never erased".
 *  - `none`: no fingerprint here, nothing to recognise;
 *  - `missing`: no key, or rows of a key version these keys do not have;
 *  - `wrong`: an erasure whose check row these keys do not reproduce (another key under the same version, or an erasure
 *    from before M12-04, which has no check row: nobody can prove that one).
 * Per erasure and key owner (M12-02f: a copied row is proven with the key of the tenant that made it), not once per tenant, so a single erasure written with a wrong key is found as well.
 */
export async function fingerprintKeysFit(
  tx: TenantTx,
  keys: FingerprintKeys | undefined,
  o: { latestPerKey?: number } = {},
): Promise<'none' | 'fit' | 'missing' | 'wrong'> {
  // `latestPerKey` (the hourly check of the worker, M12-20-F2 review M3): only the newest erasures of each key version and key
  // owner, so the work stays bounded; a key that does not fit fails on any of them. A restore checks every erasure.
  const r = o.latestPerKey
    ? await sql<{ ledger_id: string; key_version: number; key_owner: string | null }>`
        select ledger_id, key_version, key_owner from (
          select d.*, row_number() over (partition by key_version, key_owner order by ledger_id desc) as n
            from (select distinct ledger_id, key_version, key_owner from platform.erasure_fingerprint) d) x
         where n <= ${o.latestPerKey}`.execute(tx.db)
    : await sql<{ ledger_id: string; key_version: number; key_owner: string | null }>`
        select distinct ledger_id, key_version, key_owner from platform.erasure_fingerprint`.execute(tx.db);
  if (r.rows.length === 0) return 'none';
  if (!keys || r.rows.some((x) => !keys.versions.includes(x.key_version))) return 'missing';
  const checks = r.rows.map((x) => ({
    ledger: x.ledger_id,
    version: x.key_version,
    owner: x.key_owner,
    print: fingerprint(
      keys.forTenant(x.key_owner ?? tx.tenantId, x.key_version),
      'phone',
      keyCheckValue(x.ledger_id),
    ).toString('hex'),
  }));
  const unproven = await sql<{ n: number }>`
    select count(*)::int as n from jsonb_to_recordset(${JSON.stringify(checks)}::jsonb)
             as c(ledger uuid, version smallint, owner uuid, print text)
     where not exists (select 1 from platform.erasure_fingerprint f
                        where f.kind = 'phone' and f.key_version = c.version and f.ledger_id = c.ledger
                          and f.key_owner is not distinct from c.owner
                          and f.fingerprint = decode(c.print, 'hex'))`.execute(tx.db);
  return unproven.rows[0]?.n === 0 ? 'fit' : 'wrong';
}

/**
 * Per erasure (M12-20-F2, re-check of the rights audit): of the newest `latestPerKey` erasures of each configured key version and
 * key owner in the caller's tenant, how many these keys prove (`fit`) and how many they do not (`unfit`); and the key versions
 * erasures were written with that these keys do not have (they cannot be checked, so they count in neither). An erasure from
 * before M12-04 has no check row and cannot be told from a wrong key: it counts as unfit (none exists in production).
 */
export async function erasureKeyFitCounts(
  tx: TenantTx,
  keys: FingerprintKeys,
  latestPerKey: number,
): Promise<{ fit: number; unfit: number; missingVersions: number[] }> {
  const used = await erasureKeyVersionsUsed(tx);
  const missingVersions = used.filter((v) => !keys.versions.includes(v));
  const groups = await sql<{ ledger_id: string; key_version: number; key_owner: string | null }>`
    select ledger_id, key_version, key_owner from (
      select d.*, row_number() over (partition by key_version, key_owner order by ledger_id desc) as n
        from (select distinct ledger_id, key_version, key_owner from platform.erasure_fingerprint
               where key_version = any(${[...keys.versions]}::smallint[])) d) x
     where n <= ${latestPerKey}`.execute(tx.db);
  if (groups.rows.length === 0) return { fit: 0, unfit: 0, missingVersions };
  const checks = groups.rows.map((x) => ({
    ledger: x.ledger_id,
    version: x.key_version,
    owner: x.key_owner,
    print: fingerprint(
      keys.forTenant(x.key_owner ?? tx.tenantId, x.key_version),
      'phone',
      keyCheckValue(x.ledger_id),
    ).toString('hex'),
  }));
  const r = await sql<{ fit: number; total: number }>`
    select count(*) filter (where exists (select 1 from platform.erasure_fingerprint f
                                           where f.kind = 'phone' and f.key_version = c.version and f.ledger_id = c.ledger
                                             and f.key_owner is not distinct from c.owner
                                             and f.fingerprint = decode(c.print, 'hex')))::int as fit,
           count(*)::int as total
      from jsonb_to_recordset(${JSON.stringify(checks)}::jsonb) as c(ledger uuid, version smallint, owner uuid, print text)`.execute(
    tx.db,
  );
  const fit = r.rows[0]?.fit ?? 0;
  return { fit, unfit: (r.rows[0]?.total ?? 0) - fit, missingVersions };
}

/** The key versions the erasures of the caller's tenant were written with (M12-20-F2: a dropped version is named at start). */
export async function erasureKeyVersionsUsed(tx: TenantTx): Promise<number[]> {
  const r = await sql<{ v: number }>`
    select distinct key_version as v from platform.erasure_fingerprint order by 1`.execute(tx.db);
  return r.rows.map((x) => x.v);
}

async function addFingerprints(
  tx: TenantTx,
  keys: FingerprintKeys,
  ledgerId: string,
  now: Date,
  values: readonly { kind: FingerprintKind; value: string }[],
): Promise<void> {
  if (values.length === 0) return;
  const key = keys.forTenant(tx.tenantId);
  await tx.db
    .insertInto('platform.erasure_fingerprint')
    .values({
      kind: 'phone',
      fingerprint: fingerprint(key, 'phone', keyCheckValue(ledgerId)),
      key_version: keys.current,
      ledger_id: ledgerId,
      created_at: now,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
  for (const v of values)
    for (let n = 1; ; n++) {
      const r = await tx.db
        .insertInto('platform.erasure_fingerprint')
        .values({
          kind: v.kind,
          fingerprint: fingerprint(key, v.kind, nth(v.value, n)),
          key_version: keys.current,
          ledger_id: ledgerId,
          created_at: now,
        })
        // the same value erased before (the first row already blocks re-import): the next free one keeps this date
        .onConflict((oc) => oc.doNothing())
        .executeTakeFirst();
      if (r.numInsertedOrUpdatedRows === 1n) break;
    }
}

/**
 * A WhatsApp sender with no phone number (the provider's user id only) in the fingerprint table: kept as a `phone` value
 * with a prefix no phone number has, so it can never match one. Written with the erasure of the person it was linked to.
 */
export const providerSenderValue = (id: string): string => `wa-user:${id}`;

/** Adds the erased person's senders without a phone to the erasure already recorded for this Contact (M12-21). */
export async function recordErasedProviderSenders(
  c: Pick<RetentionCtx, 'tx' | 'clock'>,
  keys: FingerprintKeys,
  contactId: string,
  providerIds: readonly string[],
): Promise<void> {
  if (providerIds.length === 0) return;
  const ledger = await c.tx.db
    .selectFrom('platform.erasure_ledger')
    .select('id')
    .where('entity_type', '=', 'contact')
    .where('record_id', '=', contactId)
    .executeTakeFirstOrThrow();
  await addFingerprints(
    c.tx,
    keys,
    ledger.id,
    c.clock.now(),
    providerIds.map((id) => ({ kind: 'phone', value: providerSenderValue(id) })),
  );
}

// ---------------------------------------------------------------------------------------------------------
// Erasure ledger
// ---------------------------------------------------------------------------------------------------------

/** The ledger entry for a record, kept or not (for the restore copy-back and the 410/404 decision). */
async function erasedEntry(
  tx: TenantTx,
  entityType: string,
  recordId: string,
): Promise<LedgerEntry | undefined> {
  if (!isUuid(recordId)) return undefined;
  const r = await tx.db
    .selectFrom('platform.erasure_ledger')
    .select(['id', 'entity_type', 'record_id', 'related_ids', 'erased_at', 'keep_until'])
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .executeTakeFirst();
  return r
    ? {
        id: r.id,
        entityType: r.entity_type,
        recordId: r.record_id,
        relatedIds: r.related_ids,
        erasedAt: r.erased_at,
        keepUntil: r.keep_until,
      }
    : undefined;
}

/** The ledger entry while it is kept (the erasure lag); after that the id answers like an unknown one. */
export async function ledgerEntry(
  tx: TenantTx,
  clock: Clock,
  entityType: string,
  recordId: string,
): Promise<LedgerEntry | undefined> {
  const e = await erasedEntry(tx, entityType, recordId);
  return e && e.keepUntil > clock.now() ? e : undefined;
}

/** Which of these ids are in the ledger (any age): the restore copy-back skips them (PADR-021 step 4). */
export async function erasedAmong(tx: TenantTx, ids: string[]): Promise<Set<string>> {
  return new Set((await erasedRootsAmong(tx, ids)).keys());
}

/**
 * Which of these ids are in the ledger (any age), each with the erased record it belongs to (the ledger entry's own
 * record id: the id itself, or the record it was erased with). The restore counts erased people, not their rows.
 */
export async function erasedRootsAmong(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
  const list = ids.filter(isUuid);
  if (list.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('platform.erasure_ledger')
    .select(['record_id', 'related_ids'])
    .where(sql<boolean>`(record_id = any(${list}::uuid[]) or related_ids && ${list}::uuid[])`)
    .execute();
  const wanted = new Set(list);
  const out = new Map<string, string>();
  for (const r of rows) {
    if (wanted.has(r.record_id)) out.set(r.record_id, r.record_id);
    for (const id of r.related_ids) if (wanted.has(id) && !out.has(id)) out.set(id, r.record_id);
  }
  return out;
}

export interface RecordErasureInput {
  entityType: string;
  recordId: string;
  /** ids of the records erased with it (ids only) */
  relatedIds?: string[];
  /** normalized values that belonged to this person alone (the caller leaves shared points out) */
  phones?: string[];
  emails?: string[];
}

/**
 * Write the ledger entry (and the fingerprints) for an erasure, in the erasure's own transaction. Refused while the
 * record is held (409 record_held); a second erasure of the same record is refused (410 record_erased).
 * `keys` may be undefined only when there is nothing to fingerprint; otherwise it fails closed.
 */
export async function recordErasure(
  c: RetentionCtx,
  keys: FingerprintKeys | undefined,
  i: RecordErasureInput,
): Promise<LedgerEntry> {
  checkSubject(i.entityType, i.recordId);
  const related = [...new Set(i.relatedIds ?? [])];
  if (!related.every(isUuid)) throw new Error('related ids must be uuids');
  const values: { kind: FingerprintKind; value: string }[] = [...new Set(i.phones ?? [])].map((value) => ({
    kind: 'phone' as const,
    value,
  }));
  for (const value of new Set(i.emails ?? [])) values.push({ kind: 'email', value });
  if (values.length > 0 && !keys) throw new ErasureRefusedWithoutKey();

  await lockSubject(c.tx, i.entityType, i.recordId);
  if (await activeHold(c.tx, i.entityType, i.recordId)) throw new ProblemError('record_held');
  if (await erasedEntry(c.tx, i.entityType, i.recordId)) throw new ProblemError('record_erased');

  const now = c.clock.now();
  const keepUntil = new Date(now.getTime() + ERASURE_LAG_DAYS * 86_400_000);
  const r = await c.tx.db
    .insertInto('platform.erasure_ledger')
    .values({
      entity_type: i.entityType,
      record_id: i.recordId,
      related_ids: related,
      erased_by: c.actor.actorId,
      erased_at: now,
      keep_until: keepUntil,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  if (values.length > 0 && keys) await addFingerprints(c.tx, keys, r.id, now, values);
  await audit(c.tx, {
    ...c.actor,
    action: 'retention.erasure_recorded',
    entityType: i.entityType,
    entityId: i.recordId,
    data: { ledger_id: r.id, related: related.length, fingerprints: values.length },
  });
  return {
    id: r.id,
    entityType: i.entityType,
    recordId: i.recordId,
    relatedIds: related,
    erasedAt: now,
    keepUntil,
  };
}
