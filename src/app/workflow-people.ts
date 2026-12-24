// Which Contacts an automation run is about (M6-04b, M16-08b point B): the ONE answer, used by the `visit` condition
// (workflow-visits.ts) and by the erasure check the engine makes before every condition of every kind. The composition
// root registers it in the API AND the worker, so the platform engine imports no module.
//
//  * a Contact run: its own record; a Contact or a booking that is not there answers `undefined` (the record is gone);
//  * an Inquiry run (a lead): its Contact; a lead that is not there answers `undefined` (the record is gone);
//  * a booking run: the attendees whose seat is in the state the run's TRIGGER is about (its `seatStates`, default
//    booked or confirmed), so a no-show run asks about the person who did not come;
//  * a task run: its Contact, or none for a task without one (it goes on as before); a task not there: `undefined`.
import type { RecordPeoplePort } from '../platform/automation/conditions.ts';
import type { AutomationRegistry } from '../platform/automation/registry.ts';
import type { TenantTx } from '../platform/db/index.ts';
import { isUuid } from '../platform/ids.ts';

/** The Contacts the run is about, `[]` when the record has none by design, or undefined when the record is not there. */
export async function contactsOfRun(
  tx: TenantTx,
  run: { entityType: string; entityId: string },
  seatStates: readonly string[],
): Promise<string[] | undefined> {
  if (!isUuid(run.entityId)) return undefined;
  if (run.entityType === 'contact') {
    // any status: a merged or erased Contact is still a record here (the erasure ledger decides); only a missing one is not
    const r = await tx.db
      .selectFrom('contact.contact')
      .select('id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    return r ? [run.entityId] : undefined;
  }
  if (run.entityType === 'inquiry') {
    const r = await tx.db
      .selectFrom('inquiry.inquiry')
      .select('contact_id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    return r ? [r.contact_id] : undefined;
  }
  if (run.entityType === 'booking') {
    const b = await tx.db
      .selectFrom('platform.booking')
      .select('id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    if (!b) return undefined;
    if (seatStates.length === 0) return [];
    const rows = await tx.db
      .selectFrom('platform.rv_contact_visit')
      .select('contact_id')
      .where('booking_id', '=', run.entityId)
      .where('attendee_status', 'in', [...seatStates])
      .execute();
    return [...new Set(rows.map((x) => x.contact_id))].sort();
  }
  if (run.entityType === 'task') {
    const r = await tx.db
      .selectFrom('task.task')
      .select('contact_id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    if (!r) return undefined;
    return r.contact_id === null ? [] : [r.contact_id];
  }
  return undefined;
}

export const recordPeoplePort: RecordPeoplePort = {
  entityTypes: ['contact', 'inquiry', 'booking', 'task'],
  contactsOf: (tx, run, q) => contactsOfRun(tx, run, q.seatStates),
};

export function registerWorkflowPeople(automation: AutomationRegistry): AutomationRegistry {
  automation.registerRecordPeople(recordPeoplePort);
  return automation;
}
