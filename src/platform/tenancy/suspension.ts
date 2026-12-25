// Suspension standing (PADR-098, PADR-031): what the work that keeps running while a tenant is suspended needs to know
// about its own tenant. Read inside the caller's tenant transaction: row security shows the tenant only its own row.
import type { TenantTx } from '../db/index.ts';

export interface TenantStanding {
  /** the tenant's state is `suspended` */
  suspended: boolean;
  /** the tenant's mode is `maintenance` (M11-09: reads go on, changes answer 503) */
  maintenance: boolean;
  /** the clinic's own phone (E.164) the holding reply names; null when none is set */
  clinicPhone: string | null;
  /** M12-19: a partner's sandbox, for the client's notice only; what may be reached outside is decided in outside.ts */
  sandbox: boolean;
}

/** The standing of the transaction's own tenant. A missing row (cannot happen under a valid context) reads as active and normal. */
export async function tenantStandingIn(tx: TenantTx): Promise<TenantStanding> {
  const row = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'clinic_phone', 'kind'])
    .executeTakeFirst();
  return {
    suspended: row?.state === 'suspended',
    maintenance: row?.mode === 'maintenance',
    clinicPhone: row?.clinic_phone ?? null,
    sandbox: row?.kind === 'sandbox',
  };
}

/**
 * M16-11b part 2: whether the transaction's own tenant may send results to an ad platform now (active, not in maintenance, not
 * moved out), and its last restore or move in (nothing that happened before it is sent). A missing row reads as not open.
 */
export async function tenantOpenIn(tx: TenantTx): Promise<{ open: boolean; lastRestoreAt: Date | null }> {
  const row = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'moved_out_at', 'last_restore_at'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  return {
    open: row?.state === 'active' && row.mode === 'normal' && row.moved_out_at === null,
    lastRestoreAt: row?.last_restore_at ? new Date(row.last_restore_at) : null,
  };
}

/**
 * What the 30-day clearing of raw messages may do in the transaction's own tenant (M12-07):
 *   normal       active or suspended, not in maintenance: it runs
 *   maintenance  ordinary maintenance: it waits, and catches up afterwards
 *   moved_out    the clinic lives in another tenant (M12-02a): it runs in maintenance and while offboarding, because this
 *                tenant never opens again
 *   closed       offboarding without that mark, or its deletion (step 5) has begun: it never runs
 */
export type ClearingStanding = 'normal' | 'maintenance' | 'moved_out' | 'closed';

/** Read after the shared lifecycle lock, the answer holds until the caller's transaction ends. */
export async function clearingStandingIn(tx: TenantTx): Promise<ClearingStanding> {
  const row = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'moved_out_at', 'offboarding_step'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  if (!row || row.state === 'deleted' || row.offboarding_step === 5) return 'closed';
  if (row.moved_out_at !== null) return 'moved_out';
  if (row.state === 'offboarding') return 'closed';
  return row.mode === 'maintenance' ? 'maintenance' : 'normal';
}
