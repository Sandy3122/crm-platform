// The names of several Contacts for one viewer (M7-CLOSE owner item 7: the referral report names a referrer only to a
// viewer who may read that Contact). The same doors as a Contact read: `contacts.view` in the Contact's Location (or
// tenant-wide), or the treating scope (ordinaryReach), then the retention hold (a held Contact is unknown to a viewer
// without `retention_hold.view` there). Break-glass is not a door here: it opens one Contact, not a report. Only an
// ACTIVE Contact has a name here: a merged or erased one, another tenant's (RLS) and an unknown id are simply absent,
// so a caller omits the field. Nothing is logged, cached or stored.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { getContacts } from './commands.ts';
import { ordinaryReach } from './reach.ts';
import { heldVisibleTo } from './retention.ts';

export async function readableContactNames(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: { kind: 'membership' | 'service_client'; id: string },
  contactIds: readonly string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!grants.hasAny('contacts.view') && !grants.hasTreating('contacts.view')) return names;
  // one statement for the rows, then the per-Contact checks one at a time on the same transaction
  for (const rec of await getContacts(tx, [...new Set(contactIds)])) {
    if (rec.status !== 'active') continue;
    const { byScope, treated } = await ordinaryReach(tx, clock, grants, principal, rec);
    if (!byScope && !treated) continue;
    // the hold check uses the grants the Contact routes use for it
    if (!(await heldVisibleTo(tx, treated ? grants.asTreating() : grants, rec))) continue;
    names.set(rec.id, rec.name);
  }
  return names;
}
