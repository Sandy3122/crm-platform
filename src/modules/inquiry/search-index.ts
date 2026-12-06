// The Lead's (Inquiry's) search row and its search result (M8-09; PADR-053, 05d:285). An Inquiry has no name of its
// own: staff find a Lead by its Contact's name, so the row carries the Contact's name and the Inquiry's Location. It is
// derived data written in the SAME transaction as every change that alters it: create, a Location change, a Contact
// merge (the Lead moves to the survivor and takes the survivor's name) and a Contact erasure (the row goes, it held the
// erased person's name). Closing a Lead changes neither, so closed Leads stay searchable (the result says the outcome).
// A Contact rename or Location change reaches this module through `inquiryContactChangeHook`, which the composition
// root hands to the Contact update (the Contact module never imports this one), in the same transaction (M8 gap 2).
// The rebuild still treats a row older than its Contact as stale, as the backstop the worker's hourly check runs.
//
// Held: retention holds are on Contacts. The row's held flag is not mirrored from the Contact (a released hold would
// leave the Lead hidden until a rebuild); instead the result re-checks the Contact's hold, as the Lead list does.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { erasedAmong, heldAmong } from '../../platform/retention/index.ts';
import {
  CONTACT_LOCATION,
  deleteSearchRows,
  viewerFor,
  writeSearchRow,
} from '../../platform/search/index.ts';
import {
  type ContactChangeHook,
  getContact,
  getContacts,
  type SearchEntity,
  type SearchHit,
} from '../contact/index.ts';

export const INQUIRY_ENTITY = 'inquiry';
const VIEW = 'inquiries.view';

/** Write (or remove) the Lead's search row from the rows as they are now in this transaction. */
export async function indexInquiry(tx: TenantTx, clock: Clock, inquiryId: string): Promise<void> {
  const i = await tx.db
    .selectFrom('inquiry.inquiry')
    .select(['id', 'contact_id', 'location_id'])
    .where('id', '=', inquiryId)
    // FOR SHARE: a rebuild and an erasure (whose hook locks these rows FOR UPDATE) wait for each other, so a rebuild
    // never writes an erased name back after the erasure removed the row
    .forShare()
    .executeTakeFirst();
  const contact = i ? await getContact(tx, i.contact_id) : undefined;
  if (
    !i ||
    contact?.status !== 'active' ||
    // an erased person is never indexed, also when an older copy-back let a live row through
    (await erasedAmong(tx, [contact.id])).has(contact.id)
  ) {
    await deleteSearchRows(tx, INQUIRY_ENTITY, inquiryId);
    return;
  }
  await writeSearchRow(tx, clock, {
    entityType: INQUIRY_ENTITY,
    recordId: i.id,
    tier: 'normal',
    nameKeys: [contact.name],
    locationIds: [i.location_id],
    // the Contact's Location, so the query itself can require `contacts.view` there (isolation audit H1)
    fieldValues: { [CONTACT_LOCATION]: contact.locationId ?? 'none' },
  });
}

/** A Contact's name or Location changed: rewrite the rows of all its Leads now, in the Contact update's transaction. */
export const inquiryContactChangeHook: ContactChangeHook = async (c, contactId) => {
  const leads = await c.tx.db
    .selectFrom('inquiry.inquiry')
    .select('id')
    .where('contact_id', '=', contactId)
    .orderBy('id')
    .execute();
  for (const l of leads) await indexInquiry(c.tx, c.clock, l.id);
};

/**
 * Leads in POST /v1/search: the door of GET /v1/inquiries (`inquiries.view`; 403 without it), the Inquiry's own
 * Location inside the query. Each candidate is re-checked against the records: the Lead in the caller's
 * `inquiries.view` Locations, its Contact active, not held, and visible to the caller (`contacts.view` where the
 * Contact lives). A Lead is found by its Contact's name, so a caller who may not see the Contact gets no result at
 * all: the match alone would tell them that a person of that name has a Lead.
 */
export const inquirySearchEntity: SearchEntity = {
  entityType: INQUIRY_ENTITY,
  mayView: (grants: Grants) => grants.hasAny(VIEW),
  // no treating-doctor reach: that door opens Contacts, not Leads
  viewer: (grants: Grants) => viewerFor(grants, VIEW),
  // the Lead's Contact must also be in the caller's `contacts.view` reach, inside the query
  alsoContactIn: (grants: Grants) => grants.locations('contacts.view'),
  present: async (tx: TenantTx, grants: Grants, ids: string[]): Promise<SearchHit[]> => {
    const scope = grants.locations(VIEW);
    const wanted = ids.filter(isUuid);
    if (scope === 'none' || wanted.length === 0) return [];
    // the Location check of the Lead list, on the record as it is now (a stale row may name an old Location)
    let q = tx.db
      .selectFrom('inquiry.inquiry')
      .select(['id', 'contact_id', 'location_id', 'stage_id', 'outcome'])
      .where('id', 'in', wanted);
    if (scope !== 'all') q = q.where('location_id', 'in', scope.locationIds);
    const rows = (await q.execute()).map((r) => ({
      id: r.id,
      contactId: r.contact_id,
      locationId: r.location_id,
      stageId: r.stage_id,
      outcome: r.outcome,
    }));
    const contactIds = [...new Set(rows.map((r) => r.contactId))];
    const contacts = new Map((await getContacts(tx, contactIds)).map((c) => [c.id, c]));
    const held = await heldAmong(tx, 'contact', contactIds);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: SearchHit[] = [];
    for (const id of wanted) {
      const r = byId.get(id);
      if (!r) continue;
      const c = contacts.get(r.contactId);
      if (c?.status !== 'active' || held.has(c.id)) continue;
      if (!grants.has('contacts.view', c.locationId ?? undefined)) continue;
      out.push({
        id: r.id,
        name: c.name,
        location_id: r.locationId,
        date_of_birth: null,
        phone_last4: null,
        entity_type: INQUIRY_ENTITY,
        contact_id: c.id,
        stage_id: r.stageId,
        outcome: r.outcome,
      });
    }
    return out;
  },
};
