// Whether a connect (WhatsApp, Meta Page) may go on right now (M12-07). A connect calls the provider between its
// transactions, so its worker can stand still at any point and come back after its claim was taken, the tenant was frozen
// or its rows were deleted. It asks here in the transaction that saves the connection, again right after it and before
// the provider is told, and once more when the provider has answered; a "no" undoes what this worker did.
//
// The shared lifecycle lock is the one the freeze and the deletion take alone, so an answer cannot change before the
// caller's transaction ends. That holds for the clinic. The claim is locked only for the application role (`stillClaimedIn`); the
// connection-setup role may read it but not lock it (`claimSeenIn`), so it can be lost right after the answer: ask again, and see
// `savingStandingIn`.
import { sql, type TenantTx } from '../db/index.ts';
import { lifecycleLock } from './lifecycle-lock.ts';
import { clearingStandingIn } from './suspension.ts';

export type StillClaimed = (tx: TenantTx) => Promise<boolean>;
/** The claim of the work item a connect runs for; the work context is one. */
export interface ConnectClaim {
  readonly item: { readonly id: string };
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

const savingKey = (itemId: string) => sql`hashtextextended(${`connect-save:${itemId}`}, 0)`;

/**
 * The same question inside the transaction that saves, as the connection-setup role. It cannot lock the claim, so it holds a lock of
 * its own on the work item until it commits: the worker that takes the work over waits for it (`savesDoneIn`) before it looks.
 */
export const savingStandingIn = (tx: TenantTx, claim: ConnectClaim | undefined): Promise<ConnectStanding> =>
  connectStandingIn(
    tx,
    claim &&
      (async () => {
        await sql`select pg_advisory_xact_lock_shared(${savingKey(claim.item.id)})`.execute(tx.db);
        return claim.claimSeenIn(tx);
      }),
  );

/**
 * For whoever takes the work over or ends it: after this, a save of the earlier worker is visible or will not happen. It waits at most
 * the pool's statement timeout (`CRM_DB_STATEMENT_TIMEOUT_MS`, 5 seconds by default), then throws: nothing is removed, and it is tried again.
 */
export async function savesDoneIn(tx: TenantTx, itemId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(${savingKey(itemId)})`.execute(tx.db);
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
