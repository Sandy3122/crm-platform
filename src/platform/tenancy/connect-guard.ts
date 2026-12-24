// Whether a connect (WhatsApp, Meta Page) may go on right now (M12-07). A connect calls the provider between its
// transactions, so its worker can stand still at any point and come back after its claim was taken, the tenant was frozen
// or its rows were deleted. It asks here before the connection is saved, again right after it and before the provider is
// told, and once more when the provider has answered; a "no" undoes what this worker did.
//
// The shared lifecycle lock is the one the freeze and the deletion take alone, so an answer cannot change before the
// caller's transaction ends. It is asked as the application role: the connection-setup role may read neither the tenant
// row nor the work queue, so it cannot be asked inside the transaction that saves the connection.
import type { TenantTx } from '../db/index.ts';
import { lifecycleLock } from './lifecycle-lock.ts';
import { clearingStandingIn } from './suspension.ts';

export type StillClaimed = (tx: TenantTx) => Promise<boolean>;
/** The claim of the work item a connect runs for; the work context is one. */
export interface ConnectClaim {
  readonly stillClaimedIn: StillClaimed;
  readonly claimSeenIn: StillClaimed;
}
/** `tenant_closed` wins: such a connect is undone, while a lost claim may be finished by the worker that took it */
export type ConnectStanding = 'ok' | 'claim_lost' | 'tenant_closed';

export async function connectStandingIn(
  tx: TenantTx,
  stillClaimed: StillClaimed | undefined,
): Promise<ConnectStanding> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'moved_out_at'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  if (t?.state !== 'active' || t.moved_out_at !== null) return 'tenant_closed';
  return stillClaimed && !(await stillClaimed(tx)) ? 'claim_lost' : 'ok';
}

/**
 * Whether this clinic never opens again: being offboarded, deleted or moved to another tenant (M12-28). Narrower than `connectStandingIn`: a
 * suspended clinic, or one in an ordinary maintenance, still receives its customers' messages and so keeps its webhook. The states
 * are the ones of `clearingStandingIn`, under the same lock as above.
 */
export async function goneForGoodIn(tx: TenantTx): Promise<boolean> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const standing = await clearingStandingIn(tx);
  return standing === 'closed' || standing === 'moved_out';
}
