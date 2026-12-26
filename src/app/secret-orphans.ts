// The operator's removal of orphaned secrets (M15 re-audit, decision B): what the daily report (src/platform/secrets/orphans.ts)
// counts, removed only by a person who looked. tools/ops/secret-orphans.ts is the command; this is its logic, so it is tested.
//  * Lists by default (a dry run). `--delete` only with the count typed as confirmation: a list that changed between the look and
//    the deletion is refused.
//  * Only secrets made at least ORPHAN_MIN_AGE_MS ago (7 days: the daily report has said so for a week), only of a purpose this
//    program makes (KNOWN_SECRET_PURPOSES), only of this tenant and this deployment (both tags, checked again before each).
//  * Fails closed: a reference column in the live catalogue that this program does not know refuses the whole run.
//  * Deletes WITH a recovery window of ORPHAN_RECOVERY_DAYS (RestoreSecret brings one back). Normal removals stay immediate.
//  * Per secret, never the whole business: a copy restored from an older backup has a hole (nothing happened in it between the
//    backup and the restore), and production's secrets of those days look like orphans there. So a secret is offered only when
//    this database has an audit entry of the business, from the secret's making until SEEN_WINDOW_MS after it, of an action that
//    makes or rotates a secret of that purpose (SECRET_MADE_ACTIONS), written by the business's own people or service clients.
//    Logins, system and operator rows do not count: a restored copy writes those itself. Otherwise the secret is kept and counted
//    apart ("this database knows nothing of that day") and never deleted; the others go on. When in doubt, keep.
//    The look-up uses the primary key of platform.audit_log: its ids are uuidv7, so they sort by the time they were written, and
//    a range of ids is a range of time (`at` is checked as well).
//  * One audit entry before anything is deleted (what is planned) and one after (what was really deleted, also after a failure
//    half way, which is then thrown as OrphanRemovalStopped with both numbers). The counts, the operator and the ticket; never
//    a name.

import { audit } from '../platform/audit/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Database, sql, type TenantTx } from '../platform/db/index.ts';
import { ORPHAN_RECOVERY_DAYS } from '../platform/secrets/aws.ts';
import type { SecretRef, SecretStore } from '../platform/secrets/index.ts';
import { findSecretOrphans, REFERENCE_UNKNOWN } from '../platform/secrets/orphans.ts';
import {
  KNOWN_SECRET_PURPOSES,
  purposeOf,
  SECRET_MADE_ACTIONS,
  secretReferenceCensus,
} from './secret-references.ts';

export const ORPHAN_MIN_AGE_MS = 7 * 86_400_000;
export const SEEN_WINDOW_MS = 86_400_000;
/** an id is made a moment after its `at` (statement time, not transaction start): the id range is wider, `at` decides */
const ID_SLACK_MS = 3_600_000;

/** The smallest uuidv7 of this millisecond: ids of entries written from then on are greater or equal. */
function uuidv7Floor(ms: number): string {
  const h = Math.max(0, Math.floor(ms)).toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7000-8000-000000000000`;
}

/**
 * Whether this database has an audit entry of the transaction's business in [from, from + SEEN_WINDOW_MS] of one of `actions`,
 * written by its own people or service clients.
 */
export async function auditSeenAfter(tx: TenantTx, from: Date, actions: readonly string[]): Promise<boolean> {
  if (actions.length === 0) return false;
  const to = new Date(from.getTime() + SEEN_WINDOW_MS);
  const r = await sql<{ seen: boolean }>`
    select exists (
      select 1 from platform.audit_log
       where id >= ${uuidv7Floor(from.getTime())}::uuid and id < ${uuidv7Floor(to.getTime() + ID_SLACK_MS)}::uuid
         and at >= ${from} and at <= ${to}
         and actor_type in ('membership', 'service_client')
         and action = any(${[...actions]}::text[])) as seen`.execute(tx.db);
  return r.rows[0]?.seen === true;
}

/** A deletion that failed half way: how many were really deleted before it, of how many (said by the command, audited). */
export class OrphanRemovalStopped extends Error {
  readonly deleted: number;
  readonly planned: number;
  readonly code: string;
  constructor(deleted: number, planned: number, code: string) {
    super('secret orphans: the removal stopped half way');
    this.name = 'OrphanRemovalStopped';
    this.deleted = deleted;
    this.planned = planned;
    this.code = code;
  }
}

export interface SecretOrphansInput {
  tenantId: string;
  operator: string;
  ticket: string;
  correlationId: string;
  /** absent = list only. Given = delete, and it must be the number of removable secrets the list shows */
  deleteCount?: number | undefined;
}

export type SecretOrphansResult =
  | {
      outcome: 'refused';
      reason: typeof REFERENCE_UNKNOWN | 'store_cannot_list' | 'count_mismatch';
      removable?: number;
    }
  | {
      outcome: 'listed' | 'deleted';
      removable: { ref: SecretRef; purpose: string; createdAt: Date }[];
      /** old orphans of a purpose this program does not make: never deleted here */
      unknownPurpose: number;
      /** old orphans made on a day this database has no audit entry of: kept, never deleted here */
      keptUnknownDay: number;
      deleted: number;
    };

export async function secretOrphans(
  d: { db: Database; secrets: SecretStore; clock: Clock },
  i: SecretOrphansInput,
): Promise<SecretOrphansResult> {
  const store = d.secrets;
  const removeRecoverable = store.removeRecoverable;
  if (!store.listOwn || !removeRecoverable) return { outcome: 'refused', reason: 'store_cannot_list' };
  const found = await findSecretOrphans({
    secrets: store,
    tenantId: i.tenantId,
    before: new Date(d.clock.now().getTime() - ORPHAN_MIN_AGE_MS),
    census: secretReferenceCensus,
    inTenant: (fn) => d.db.withTenant(i.tenantId, fn),
  });
  if (found.kind === 'unknown_column') return { outcome: 'refused', reason: REFERENCE_UNKNOWN };
  const removable: { ref: SecretRef; purpose: string; createdAt: Date }[] = [];
  let unknownPurpose = 0;
  let keptUnknownDay = 0;
  for (const o of found.orphans) {
    const purpose = purposeOf(o.ref);
    if (purpose === undefined || !KNOWN_SECRET_PURPOSES.has(purpose)) unknownPurpose++;
    else if (
      !(await d.db.withTenant(i.tenantId, (tx) =>
        auditSeenAfter(tx, o.createdAt, SECRET_MADE_ACTIONS[purpose] ?? []),
      ))
    )
      keptUnknownDay++;
    else removable.push({ ...o, purpose });
  }
  if (i.deleteCount === undefined)
    return { outcome: 'listed', removable, unknownPurpose, keptUnknownDay, deleted: 0 };
  if (i.deleteCount !== removable.length)
    return { outcome: 'refused', reason: 'count_mismatch', removable: removable.length };
  if (removable.length === 0)
    return { outcome: 'deleted', removable, unknownPurpose, keptUnknownDay, deleted: 0 };
  const entry = (action: string, data: Record<string, string | number>) =>
    d.db.withTenant(i.tenantId, (tx) =>
      audit(tx, {
        actorType: 'operator',
        actorId: null,
        action,
        entityType: 'tenant',
        entityId: i.tenantId,
        correlationId: i.correlationId,
        data: { ...data, operator: i.operator, ticket: i.ticket },
      }),
    );
  await entry('secrets.orphans_removal_started', {
    count: removable.length,
    unknown_purpose_kept: unknownPurpose,
    unknown_day_kept: keptUnknownDay,
    recovery_days: ORPHAN_RECOVERY_DAYS,
  });
  let deleted = 0;
  let stoppedBy: string | undefined;
  for (const o of removable) {
    try {
      if (await removeRecoverable.call(store, i.tenantId, o.ref)) deleted++;
    } catch (e) {
      const c = (e as { code?: unknown } | null)?.code;
      stoppedBy = typeof c === 'string' && /^[a-z_]{1,40}$/.test(c) ? c : 'unknown';
      break;
    }
  }
  await entry('secrets.orphans_removed', {
    count: deleted,
    planned: removable.length,
    ...(stoppedBy ? { stopped_by: stoppedBy } : {}),
  });
  if (stoppedBy) throw new OrphanRemovalStopped(deleted, removable.length, stoppedBy);
  return { outcome: 'deleted', removable, unknownPurpose, keptUnknownDay, deleted };
}
