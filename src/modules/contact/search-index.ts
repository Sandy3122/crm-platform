// The Contact's search row (PADR-040, 053): derived data written in the SAME transaction as every change that can
// alter what search matches (name, Location, phone). The held flag always comes from the hold table (the truth), never
// from an earlier search row: a Contact held while it had no row (made before indexing, or restored) stays hidden.
// Erased and merged Contacts are never indexed.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { deleteSearchRows, setHeld, writeSearchRow } from '../../platform/search/index.ts';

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
  // External References staff may type (the Unite PIN): the plain value finds a person at any clinic, the scoped form
  // (`clinic:value`) finds the one at a clinic (PADR-015 Stage 11: the same PIN at two clinics is two people)
  const refs = await tx.db
    .selectFrom('contact.external_ref')
    .select(['scope', 'value'])
    .where('contact_id', '=', contactId)
    .execute();
  const externalRefs = [
    ...new Set(refs.flatMap((r) => (r.scope ? [r.value, `${r.scope}:${r.value}`] : [r.value]))),
  ];
  await writeSearchRow(tx, clock, {
    entityType: 'contact',
    recordId: contactId,
    tier: 'normal',
    nameKeys: [c.name],
    ...(externalRefs.length > 0 ? { externalRefs } : {}),
    ...(phone ? { phone } : {}),
    ...(c.location_id ? { locationIds: [c.location_id] } : {}),
  }); // search_entry.held mirrors platform.retention_hold; held rows are excluded from every result
  await setHeld(
    tx,
    clock,
    'contact',
    contactId,
    (await heldAmong(tx, 'contact', [contactId])).has(contactId),
  );
}
