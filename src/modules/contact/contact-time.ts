// Who a send's contact-time preference is read for (PADR-035, M4-10): the ACTIVE Contacts of the recipient's contact
// point (a shared point has several), or the named Contact when no point is given. The preference itself is kept by
// the platform's contact-time component (src/platform/messaging/contact-time.ts); this module only answers which of
// its Contacts count, from its own tables. Erased and merged-away Contacts never count.
import type { TenantTx } from '../../platform/db/index.ts';

export async function activeContactsForSend(
  tx: TenantTx,
  a: { contactPointId?: string; contactId?: string },
): Promise<string[]> {
  if (a.contactPointId !== undefined) {
    const rows = await tx.db
      .selectFrom('contact.contact_point_link as l')
      .innerJoin('contact.contact as c', 'c.id', 'l.contact_id')
      .select('c.id')
      .where('l.contact_point_id', '=', a.contactPointId)
      .where('c.status', '=', 'active')
      .orderBy('c.id')
      .execute();
    return rows.map((r) => r.id);
  }
  if (a.contactId !== undefined) {
    const c = await tx.db
      .selectFrom('contact.contact')
      .select('id')
      .where('id', '=', a.contactId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    return c ? [c.id] : [];
  }
  return [];
}
