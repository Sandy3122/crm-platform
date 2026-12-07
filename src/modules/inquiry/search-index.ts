// The Lead's (Inquiry's) search row and its search result (M8-09; PADR-053, 05d:285). An Inquiry has no name of its
// own: staff find a Lead by its Contact's name, so the row carries the Contact's name and the Inquiry's Location. It is
// derived data written in the SAME transaction as every change that alters it: create, a Location change, a Contact
// merge (the Lead moves to the survivor and takes the survivor's name) and a Contact erasure (the row goes, it held the
// erased person's name). Closing a Lead changes neither, so closed Leads stay searchable (the result says the outcome).
// A Contact rename or Location change reaches this module through `inquiryContactChangeHook`, which the composition
// root hands to the Contact update (the Contact module never imports this one), in the same transaction (M8 gap 2).
// The rebuild still treats a row older than its Contact as stale, as the backstop the worker's hourly check runs.
//
// Held (M8 gap 3): retention holds are on Contacts. The row carries its Contact's hold: written from the open hold
// here, and marked `heldBy` the Contact, so the search layer's `setHeld` on that Contact (placing, releasing, re-indexing
// the hold) moves the Lead rows in the same statement. The ordinary search therefore leaves a held Contact's Leads out
// by the row itself; the held search (`POST /v1/search/held`, entity_type inquiry) lists them for a caller who may see
// them. The result still re-checks the Contact's hold, as the Lead list does, and the rebuild rewrites a row whose flag
// differs from the hold (rows written before the marker existed).
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { erasedAmong, heldAmong } from '../../platform/retention/index.ts';
import {
  CONTACT_LOCATION,
  deleteSearchRows,
  heldViewerFor,
  type Viewer,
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
    // The Contact's hold, on the row (M8 gap 3). Known race, left on purpose: this reads the hold without locking the
    // Contact row, so a Lead written while another transaction places a hold can commit `held = false` (neither sees
    // the other's uncommitted row). Locking the Contact here (FOR SHARE) would close it but adds a Contact lock to
    // every Inquiry write, in the opposite order to the erasure (Contact, then its Inquiries): a new deadlock path.
    // What keeps it safe: the ordinary search still re-checks the Contact's hold on every result (`presentLeads`), so
    // the Lead is never shown; the hourly rebuild sees the flag differ from the hold and rewrites the row.
    held: (await heldAmong(tx, 'contact', [contact.id])).has(contact.id),
    heldBy: { entityType: 'contact', recordId: contact.id },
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
 * Each candidate re-checked against the records: the Lead in the caller's `inquiries.view` Locations, its Contact
 * active and visible to the caller (`contacts.view` where the Contact lives). `held: false` (the ordinary search): the
 * Contact must not be held. `held: true` (the held search): the Contact must be held, and the caller must also hold
 * `retention_hold.view` where the Contact lives (a Contact without a Location: tenant-wide), the rule of the read of one
 * held Contact's Lead. Kept in the candidates' order.
 */
async function presentLeads(
  tx: TenantTx,
  grants: Grants,
  ids: string[],
  held: boolean,
): Promise<SearchHit[]> {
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
  const heldContacts = await heldAmong(tx, 'contact', contactIds);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: SearchHit[] = [];
  for (const id of wanted) {
    const r = byId.get(id);
    if (!r) continue;
    const c = contacts.get(r.contactId);
    if (c?.status !== 'active' || heldContacts.has(c.id) !== held) continue;
    const contactLocation = c.locationId ?? undefined;
    if (!grants.has('contacts.view', contactLocation)) continue;
    if (held && !grants.has('retention_hold.view', contactLocation)) continue;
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
}

/**
 * Leads in POST /v1/search: the door of GET /v1/inquiries (`inquiries.view`; 403 without it), the Inquiry's own
 * Location inside the query, a held Contact's Leads left out by the row (`held`, M8 gap 3). Each candidate is re-checked
 * (`presentLeads`). A Lead is found by its Contact's name, so a caller who may not see the Contact gets no result at
 * all: the match alone would tell them that a person of that name has a Lead.
 *
 * Held Leads in POST /v1/search/held (M8 gap 3): `inquiries.view` at the Lead's Location, and `contacts.view` AND
 * `retention_hold.view` at the Contact's Location (`heldViewerFor` of `contacts.view`), inside the query and again in
 * the re-check, as the read of a held Contact's Lead asks.
 */
export const inquirySearchEntity: SearchEntity = {
  entityType: INQUIRY_ENTITY,
  mayView: (grants: Grants) => grants.hasAny(VIEW),
  // no treating-doctor reach: that door opens Contacts, not Leads
  viewer: (grants: Grants) => viewerFor(grants, VIEW),
  // the Lead's Contact must also be in the caller's `contacts.view` reach, inside the query
  alsoContactIn: (grants: Grants) => grants.locations('contacts.view'),
  present: (tx: TenantTx, grants: Grants, ids: string[]) => presentLeads(tx, grants, ids, false),
  held: {
    mayView: (grants: Grants) =>
      grants.hasAny(VIEW) && grants.hasAny('contacts.view') && grants.hasAny('retention_hold.view'),
    // the Lead's own Location by `inquiries.view`; the hold permission is asked where the Contact lives (alsoContactIn)
    viewer: (grants: Grants) =>
      ({
        ...viewerFor(grants, VIEW),
        canViewHeld: grants.hasAny('retention_hold.view'),
        treating: null,
      }) as Viewer,
    alsoContactIn: (grants: Grants) => heldViewerFor(grants, 'contacts.view').locations,
    present: (tx: TenantTx, grants: Grants, ids: string[]) => presentLeads(tx, grants, ids, true),
  },
};
