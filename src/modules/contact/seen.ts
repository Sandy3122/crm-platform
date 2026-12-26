// Whether one reader may see the tags of one Contact (M16-08e): the rule of GET /v1/contacts/{id}/tags, `contacts.view` in the
// Contact's Location. The treating scope and break-glass do NOT count, because that route does not know them. A held Contact is
// left out for every reader, holders too, because nothing here is audited. A merged, erased, unknown or another tenant's Contact
// is not seen. For "try it" in the automation builder. Nothing here writes or logs.
import type { TenantTx } from '../../platform/db/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import { getContact } from './commands.ts';

export async function contactTagsSeenBy(tx: TenantTx, grants: Grants, contactId: string): Promise<boolean> {
  const rec = await getContact(tx, contactId);
  if (rec?.status !== 'active' || !grants.has('contacts.view', rec.locationId ?? undefined)) return false;
  return (await activeHold(tx, 'contact', rec.id)) === undefined;
}
