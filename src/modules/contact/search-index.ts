// The Contact's search row (PADR-040, 053): derived data written in the SAME transaction as every change that can
// alter what search matches (name, Location, phone). Held rows keep their held flag (`writeSearchRow` preserves it).
// Erased and merged Contacts are never indexed.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { deleteSearchRows, writeSearchRow } from '../../platform/search/index.ts';

/** The phone a search row carries: the primary one first, then the oldest point. E.164. */
export async function primaryPhoneOf(tx: TenantTx, contactId: string): Promise<string | undefined> {
  const phone = await tx.db
    .selectFrom('contact.contact_point_link as l')
    .innerJoin('contact.contact_point as p', (j) =>
      j.onRef('p.id', '=', 'l.contact_point_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
    )
    .select('p.value')
    .where('l.contact_id', '=', contactId)
    .where('p.kind', '=', 'phone')
    .orderBy('l.is_primary', 'desc')
    .orderBy('p.id')
    .executeTakeFirst();
  return phone?.value;
}

/** Write (or remove) the Contact's search row from the rows as they are now in this transaction. */
export async function indexContact(tx: TenantTx, clock: Clock, contactId: string): Promise<void> {
  const c = await tx.db
    .selectFrom('contact.contact')
    .select(['id', 'name', 'location_id', 'status'])
    .where('id', '=', contactId)
    .executeTakeFirst();
  if (!c || c.status !== 'active') {
    await deleteSearchRows(tx, 'contact', contactId);
    return;
  }
  const phone = await primaryPhoneOf(tx, contactId);
  await writeSearchRow(tx, clock, {
    entityType: 'contact',
    recordId: contactId,
    tier: 'normal',
    nameKeys: [c.name],
    ...(phone ? { phone } : {}),
    ...(c.location_id ? { locationIds: [c.location_id] } : {}),
  });
}
