// The names of several Contacts for one viewer (M7-CLOSE owner item 7: the referral report names a referrer only to a
// viewer who may read that Contact). The one Contact read gate decides (contactReadable: Location scope or treating),
// with break-glass off (it opens one Contact, not a report) and a held Contact left out for EVERY viewer, holders
// included, as the Contact lists do: a name here is never an audited held read. Only an ACTIVE Contact has a name: a
// merged or erased one, another tenant's (RLS) and an unknown id are simply absent, so a caller omits the field.
// Nothing is logged, cached or stored.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { getContacts } from './commands.ts';
import { contactReadable } from './reach.ts';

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
    const readable = await contactReadable(tx, clock, grants, principal, rec, {
      breakGlass: false,
      held: 'hidden',
    });
    if (readable) names.set(rec.id, rec.name);
  }
  return names;
}
