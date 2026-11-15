// External References of a Contact (PADR-015 Stage 11, PADR-079 decision 8): the identifier an external system gave the
// person, scoped by the connection and, for a Unite PIN, the clinic (the same PIN at two clinics is two people).
// The table belongs to this module. A reference follows its Contact: it moves to the survivor on a merge and is deleted
// by an erasure (the erasure and the search row carry no PIN afterwards).
import type { TenantTx } from '../../platform/db/index.ts';
import type { ContactCtx } from './commands.ts';
import { indexContact } from './search-index.ts';

export interface ExternalRefKey {
  connectionId: string;
  kind: string;
  /** the vendor clinic for a PIN; '' where a kind has no scope */
  scope: string;
  value: string;
}

export interface ExternalRefMatch {
  contactId: string;
  status: 'active' | 'merged' | 'erased';
  mergedInto: string | null;
}

export async function findContactByExternalRef(
  tx: TenantTx,
  key: ExternalRefKey,
): Promise<ExternalRefMatch | undefined> {
  const r = await tx.db
    .selectFrom('contact.external_ref as r')
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.id', '=', 'r.contact_id').onRef('c.tenant_id', '=', 'r.tenant_id'),
    )
    .select(['c.id', 'c.status', 'c.merged_into'])
    .where('r.connection_id', '=', key.connectionId)
    .where('r.kind', '=', key.kind)
    .where('r.scope', '=', key.scope)
    .where('r.value', '=', key.value)
    .executeTakeFirst();
  return r ? { contactId: r.id, status: r.status, mergedInto: r.merged_into } : undefined;
}

/** Add a reference and put it in the Contact's search row, in the caller's transaction. */
export async function addExternalRef(c: ContactCtx, contactId: string, key: ExternalRefKey): Promise<void> {
  await c.tx.db
    .insertInto('contact.external_ref')
    .values({
      contact_id: contactId,
      connection_id: key.connectionId,
      kind: key.kind,
      scope: key.scope,
      value: key.value,
    })
    .execute();
  await indexContact(c.tx, c.clock, contactId);
}

/** A merge: the loser's references now name the survivor (the unique key is unchanged: same rows, new owner). */
export async function moveExternalRefs(
  tx: TenantTx,
  fromContactId: string,
  toContactId: string,
): Promise<number> {
  const r = await tx.db
    .updateTable('contact.external_ref')
    .set({ contact_id: toContactId })
    .where('contact_id', '=', fromContactId)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/** An erasure: no reference to the person stays (the PIN is an identifier of the person). */
export async function deleteExternalRefs(tx: TenantTx, contactIds: string[]): Promise<number> {
  if (contactIds.length === 0) return 0;
  const r = await tx.db
    .deleteFrom('contact.external_ref')
    .where('contact_id', 'in', contactIds)
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** The value of a Contact's reference of a kind and scope (the PIN at a clinic), or undefined. */
export async function externalRefValueOf(
  tx: TenantTx,
  contactId: string,
  key: { connectionId: string; kind: string; scope: string },
): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('contact.external_ref')
    .select('value')
    .where('contact_id', '=', contactId)
    .where('connection_id', '=', key.connectionId)
    .where('kind', '=', key.kind)
    .where('scope', '=', key.scope)
    .executeTakeFirst();
  return r?.value;
}
