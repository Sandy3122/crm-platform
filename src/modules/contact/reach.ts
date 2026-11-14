// Who may see a Contact through their ordinary rights (M2-08): a Location (or tenant-wide) grant of `contacts.view`, or
// the treating scope (a valid relationship with a Resource linked to the caller's Membership). One function, so the
// Contact routes and break-glass agree on what "could already see it" means. Break-glass itself is a third door the
// routes add for a read of the one Contact.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { treatingScopeOf, treats } from '../../platform/relationship/index.ts';
import type { ContactRecord } from './commands.ts';

export async function ordinaryReach(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: { kind: 'membership' | 'service_client'; id: string },
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
): Promise<{ byScope: boolean; treated: boolean }> {
  const byScope = grants.has('contacts.view', rec.locationId ?? undefined);
  const scope = treatingScopeOf(grants, principal, 'contacts.view');
  const treated = scope ? await treats(tx, scope.membershipId, rec.id, clock.now()) : false;
  return { byScope, treated };
}
