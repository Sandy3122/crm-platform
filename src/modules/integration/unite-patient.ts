// The person behind a booking, for a write to Unite (PADR-047 create): the PIN of the Contact at the clinic, the name
// and the primary mobile. Looked up when the write RUNS, so the operation row and the work item never hold them.
import type { TenantTx } from '../../platform/db/index.ts';
import type { PatientRef } from '../../platform/unite/index.ts';
import { externalRefValueOf, getContact, listContactPoints } from '../contact/index.ts';
import { UNITE_PIN_KIND } from './unite-sync.ts';

export async function patientOf(
  tx: TenantTx,
  contactId: string,
  clinicId: string,
  connectionId: string,
): Promise<PatientRef | null> {
  const contact = await getContact(tx, contactId);
  if (contact?.status !== 'active') return null;
  const pin = await externalRefValueOf(tx, contactId, {
    connectionId,
    kind: UNITE_PIN_KIND,
    scope: clinicId,
  });
  if (!pin) return null;
  const points = await listContactPoints(tx, contactId);
  const phone =
    points.find((p) => p.kind === 'phone' && p.isPrimary) ?? points.find((p) => p.kind === 'phone');
  return { pin, name: contact.name, mobile: phone?.value ?? '' };
}
