// Break-glass access (M2-09; PADR-007, 033): time-limited, reasoned, audited access to ONE Contact the grantee does not
// otherwise see (a temporary grant on the existing Membership, kept in iam.break_glass_grant). This file owns the table.
// A grant is compared with the platform clock AT ACCESS TIME (`expires_at > now`, not revoked): there is no expiry job.
// The note is staff free text: it is stored here and nowhere else; it never leaves this table (not in an answer, a log
// line, an audit row, the change feed or the idempotency store). Alerts carry ids and codes only.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { FIELD_VISIBILITY_PERMISSIONS } from './catalogue.ts';
import type { Grants } from './grants.ts';

export const BREAK_GLASS_REASONS = ['emergency', 'covering_colleague', 'referral', 'other'] as const;
export type BreakGlassReason = (typeof BREAK_GLASS_REASONS)[number];
export const BREAK_GLASS_DEFAULT_MINUTES = 60;
export const BREAK_GLASS_MAX_MINUTES = 240;
/** One alert per grant per this long for reads through it; every read is still audited. */
export const BREAK_GLASS_ALERT_INTERVAL_MS = 10 * 60_000;
export const BREAK_GLASS_NOTE_MAX = 300;

/**
 * May this person use break-glass at all? `break_glass.use` counts in ANY scope (owner decision 2026-12-21, M10-21):
 * the Doctor role is usually given at the treating-doctor or a Location scope (PADR-033), and the grant it allows is
 * already narrow (one named Contact, at most four hours, a reason, an alert, every read audited). Checked at access
 * time on every read too, so taking the permission away closes every open grant.
 */
export function holdsBreakGlass(grants: Grants): boolean {
  return grants.hasInAnyScope('break_glass.use');
}

/**
 * The grants the FIELDS of the one Contact a break-glass grant opened are read with: as for a patient the caller
 * treats (treating grants lifted), and the three field-visibility tiers the caller holds in ANY scope count for this
 * record too, so a doctor given the role for one Location sees the health and clinical fields of a patient of another
 * Location in an emergency (M10-21 review N1). Only the tiers: a Location-scoped write permission stays where it was.
 */
export function breakGlassGrants(grants: Grants): Grants {
  return grants.asTreating().liftedForOneRecord(FIELD_VISIBILITY_PERMISSIONS);
}

export interface BreakGlassGrantRow {
  id: string;
  contactId: string;
  membershipId: string;
  reasonCode: BreakGlassReason;
  expiresAt: Date;
}

const COLUMNS = ['id', 'contact_id', 'membership_id', 'reason_code', 'expires_at'] as const;
const toRow = (r: {
  id: string;
  contact_id: string;
  membership_id: string;
  reason_code: BreakGlassReason;
  expires_at: Date;
}): BreakGlassGrantRow => ({
  id: r.id,
  contactId: r.contact_id,
  membershipId: r.membership_id,
  reasonCode: r.reason_code,
  expiresAt: new Date(r.expires_at),
});

/** The note is never returned by any read in this file: it is not selected. */
export async function createBreakGlassGrant(
  tx: TenantTx,
  clock: Clock,
  input: {
    membershipId: string;
    contactId: string;
    reasonCode: BreakGlassReason;
    note: string;
    minutes: number;
  },
): Promise<BreakGlassGrantRow> {
  const now = clock.now();
  const minutes = Math.min(Math.max(Math.trunc(input.minutes), 1), BREAK_GLASS_MAX_MINUTES);
  const row = await tx.db
    .insertInto('iam.break_glass_grant')
    .values({
      membership_id: input.membershipId,
      contact_id: input.contactId,
      reason_code: input.reasonCode,
      note: input.note,
      created_at: now,
      expires_at: new Date(now.getTime() + minutes * 60_000),
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  return toRow(row);
}

/** The Membership's live grant for this Contact (not expired, not revoked) at `now`, if any. */
export async function activeBreakGlassGrant(
  tx: TenantTx,
  membershipId: string,
  contactId: string,
  now: Date,
): Promise<BreakGlassGrantRow | undefined> {
  const r = await tx.db
    .selectFrom('iam.break_glass_grant')
    .select(COLUMNS)
    .where('membership_id', '=', membershipId)
    .where('contact_id', '=', contactId)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', now)
    .orderBy('expires_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  return r ? toRow(r) : undefined;
}

export async function listActiveBreakGlassGrants(
  tx: TenantTx,
  membershipId: string,
  now: Date,
  limit = 100,
): Promise<BreakGlassGrantRow[]> {
  const rows = await tx.db
    .selectFrom('iam.break_glass_grant')
    .select(COLUMNS)
    .where('membership_id', '=', membershipId)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', now)
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
  return rows.map(toRow);
}

export async function getBreakGlassGrant(tx: TenantTx, id: string): Promise<BreakGlassGrantRow | undefined> {
  const r = await tx.db
    .selectFrom('iam.break_glass_grant')
    .select(COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRow(r) : undefined;
}

/** Ends a grant early. Returns false when it was already revoked (nothing changes). */
export async function revokeBreakGlassGrant(tx: TenantTx, id: string, clock: Clock): Promise<boolean> {
  const r = await tx.db
    .updateTable('iam.break_glass_grant')
    .set({ revoked_at: clock.now() })
    .where('id', '=', id)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows) > 0;
}

/**
 * Atomic rate limit for the alert of a READ through a grant: true when this read may alert (the first one, or the last
 * alert is at least the interval old), and records it in the same statement. Rolls back with the read's transaction,
 * so a failed read neither alerts nor uses up the interval.
 */
export async function claimUseAlert(tx: TenantTx, grantId: string, clock: Clock): Promise<boolean> {
  const now = clock.now();
  const r = await tx.db
    .updateTable('iam.break_glass_grant')
    .set({ last_alerted_at: now })
    .where('id', '=', grantId)
    .where((eb) =>
      eb.or([
        eb('last_alerted_at', 'is', null),
        eb('last_alerted_at', '<=', new Date(now.getTime() - BREAK_GLASS_ALERT_INTERVAL_MS)),
      ]),
    )
    .executeTakeFirst();
  return Number(r.numUpdatedRows) > 0;
}

/** Told when a grant is opened and when it is used. Ids and codes only. Call after the transaction committed. */
export interface BreakGlassAlert {
  granted(info: {
    grantId: string;
    reasonCode: BreakGlassReason;
    tenantId: string;
    correlationId: string;
  }): void;
  used(info: { grantId: string; tenantId: string; correlationId: string }): void;
}

/** The production alert: one event code and one counter per kind (same pattern as the inbound sweep alert). */
export function breakGlassAlert(logger: Logger, metrics: MetricsRegistry): BreakGlassAlert {
  const granted = metrics.counter('break_glass_granted_total');
  const used = metrics.counter('break_glass_used_total');
  return {
    // the line carries the REQUEST's tenant and correlation id, so an operator can find the grant and its audit rows
    granted({ grantId, reasonCode, tenantId, correlationId }) {
      granted.inc();
      logger.with({ tenantId, correlationId }).warn('break_glass.granted', {
        ref_type: 'break_glass_grant',
        ref_id: grantId,
        reason_code: reasonCode,
      });
    },
    used({ grantId, tenantId, correlationId }) {
      used.inc();
      logger
        .with({ tenantId, correlationId })
        .warn('break_glass.used', { ref_type: 'break_glass_grant', ref_id: grantId });
    },
  };
}

/**
 * Contact erasure: the free-text note about the person is replaced by a fixed marker and every grant for the erased
 * Contacts is ended. The rows stay (ids, codes and times back the audit trail). Returns how many grants were scrubbed.
 */
export const ERASED_NOTE = 'erased';
export async function scrubBreakGlassGrantsOfContacts(
  tx: TenantTx,
  contactIds: string[],
  clock: Clock,
): Promise<number> {
  if (contactIds.length === 0) return 0;
  const rows = await tx.db
    .selectFrom('iam.break_glass_grant')
    .select(['id', 'revoked_at'])
    .where('contact_id', 'in', contactIds)
    .execute();
  for (const r of rows)
    await tx.db
      .updateTable('iam.break_glass_grant')
      .set({ note: ERASED_NOTE, revoked_at: r.revoked_at ?? clock.now() })
      .where('id', '=', r.id)
      .execute();
  return rows.length;
}
