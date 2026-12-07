// The workflow `visit` condition's read path (M6-04b; PADR-051 `05d` 97-100, PADR-065 `05e` 296, PADR-034 `05b`
// 441-458). The composition root joins the workflow engine to what it may know about a person's visits, so the platform
// engine imports no module (the same shape as `workflow-tags.ts`).
//
// Readings (recorded in the M6-04b task notes; none changes an accepted decision):
//  * Visits are read ONLY from the published view `platform.rv_contact_visit` (security_invoker, so the caller's
//    tenant policy applies), inside the run's own tenant transaction. Nothing here writes or emits.
//  * Which people: a Contact run's own record; an Inquiry run's Contact; a booking run's attendees whose seat is in the
//    state the run's TRIGGER is about (its `seatStates`, default booked or confirmed): a no-show run asks about the
//    person who did not come, a cancellation run about the person whose seat was cancelled.
//  * "Upcoming" = the visit starts after the platform clock's "now" (a parameter, never the database's now()), the
//    visit is not cancelled, the person's seat is booked or confirmed, and it is not the run's own booking.
//  * "Last attended" = the start of the latest visit whose seat is `attended` (`starts_at`, not `attended_at`: an own
//    booking and a Unite booking record the check-in time differently, the visit's start is the same fact for both).
//  * Fail closed: no Contact found, a merged Contact -> `blocked_no_contact`; an erased Contact -> `blocked_record_gone`.
import { contactReadableForTags } from '../modules/contact/index.ts';
import type { VisitFacts, VisitPort } from '../platform/automation/conditions.ts';
import type { AutomationRegistry } from '../platform/automation/registry.ts';
import { sql, type TenantTx } from '../platform/db/index.ts';
import { isUuid } from '../platform/ids.ts';
import { erasedAmong } from '../platform/retention/index.ts';

/** The Contacts the run is about, or undefined when its record has none (or is not there). */
async function contactsOfRun(
  tx: TenantTx,
  run: { entityType: string; entityId: string },
  seatStates: readonly string[],
): Promise<string[] | undefined> {
  if (!isUuid(run.entityId)) return undefined;
  if (run.entityType === 'contact') return [run.entityId];
  if (run.entityType === 'inquiry') {
    const r = await tx.db
      .selectFrom('inquiry.inquiry')
      .select('contact_id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    return r ? [r.contact_id] : undefined;
  }
  if (run.entityType === 'booking') {
    if (seatStates.length === 0) return undefined;
    const rows = await tx.db
      .selectFrom('platform.rv_contact_visit')
      .select('contact_id')
      .where('booking_id', '=', run.entityId)
      .where('attendee_status', 'in', [...seatStates])
      .execute();
    return [...new Set(rows.map((x) => x.contact_id))].sort();
  }
  return undefined;
}

export const visitPort: VisitPort = {
  entityTypes: ['contact', 'inquiry', 'booking'],
  factsOf: async (tx, run, q) => {
    const contactIds = await contactsOfRun(tx, run, q.seatStates);
    if (!contactIds || contactIds.length === 0) return { blocked: 'blocked_no_contact' };
    // an erased person's visits are not "no visits": the run stops instead of deciding on what is left
    if ((await erasedAmong(tx, contactIds)).size > 0) return { blocked: 'blocked_record_gone' };
    for (const id of contactIds)
      if (!(await contactReadableForTags(tx, id))) return { blocked: 'blocked_no_contact' }; // merged or not there
    const ownBooking = run.entityType === 'booking' ? run.entityId : null;
    // "now" is the platform clock, passed in; the view holds no now() of its own
    const rows = await sql<{ contact_id: string; upcoming: boolean; last_attended: Date | null }>`
      select contact_id,
             bool_or(starts_at > ${q.now}
                     and booking_status <> 'cancelled'
                     and attendee_status in ('booked', 'confirmed')
                     and booking_id is distinct from ${ownBooking}::uuid) as upcoming,
             max(starts_at) filter (where attendee_status = 'attended') as last_attended
        from platform.rv_contact_visit
       where contact_id = any(${contactIds}::uuid[])
       group by contact_id`.execute(tx.db);
    const facts = new Map<string, VisitFacts>(
      contactIds.map((id) => [id, { upcoming: false, lastAttendedStartsAt: null }]),
    );
    for (const r of rows.rows)
      facts.set(r.contact_id, {
        upcoming: r.upcoming === true,
        lastAttendedStartsAt: r.last_attended === null ? null : new Date(r.last_attended),
      });
    return [...facts.values()];
  },
};

export function registerWorkflowVisits(automation: AutomationRegistry): AutomationRegistry {
  automation.registerVisits(visitPort);
  return automation;
}
