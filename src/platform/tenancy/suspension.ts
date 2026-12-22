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
}

/** The standing of the transaction's own tenant. A missing row (cannot happen under a valid context) reads as active and normal. */
export async function tenantStandingIn(tx: TenantTx): Promise<TenantStanding> {
  const row = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'clinic_phone'])
    .executeTakeFirst();
  return {
    suspended: row?.state === 'suspended',
    maintenance: row?.mode === 'maintenance',
    clinicPhone: row?.clinic_phone ?? null,
  };
}
