// Staff-confirmed merge of duplicate Contacts (M1-07; PADR-014, 029). Two steps: staff PROPOSE "the loser is a
// duplicate of the survivor"; a second step CONFIRMS it and the merge runs in that one transaction. Nothing moves
// on a proposal.
//
// Rules stated here (and tested in test/contact-merge.test.ts):
//  * One open proposal per losing Contact. Confirming closes every other open proposal that names the loser
//    (status `superseded`); cancelling closes only that one.
//  * Both Contacts are locked in id order before the request row, so two merges of the same Contact leave exactly one
//    winner and a chain (A into B while B into C) cannot deadlock. The loser and the survivor must both be active.
//  * What moves: contact-point links (a point both used stays once on the survivor), live relationships (re-created
//    on the survivor, the old ones revoked with reason `merged`; one that would point at itself, or that the survivor
//    already has, is only revoked), booking attendees (and with them the Inquiries linked through them), and what
//    modules register as merge movers (Inquiries, notes, Deals as they land: M1-11, M1-13, M1-14).
//  * A guardian_of or authorized_representative_of link comes over UNVERIFIED: it opens nothing until a second person
//    verifies it again (as for a new one, M1-06). A wrong merge must never hand verified access to another record.
//  * CONSENT MERGES CONSERVATIVELY (PADR-029): "a withdrawal on either record wins; both histories kept". For every
//    point, channel and purpose the loser's newest record decides what is appended for the survivor: an opt-out is
//    always appended (it then wins over any earlier opt-in of the survivor); an opt-in only when the survivor has no
//    record there at all. Nothing is changed or removed; the loser's own records stay as history. The "yes" or "no" to sharing
//    results with ad platforms (M16-11a) follows the same rule, on the person (ad-sharing.ts `mergeAdSharing`).
//  * Fields: the survivor's own values stay, none are filled from the loser (a date of birth or Location changes
//    what a guardian opens and who may see the record; staff change them on purpose). Custom values are not copied;
//    they stay only on the tombstone row, which no read, list, search or index shows.
//  * The loser's typed-index rows and search rows are deleted in the same transaction; the loser becomes a tombstone
//    (status `merged`, `merged_into` the survivor) that the API answers with 301 (read) and 409 (write).
//  * The feed gets a `merged` entry for the loser and an `updated` entry for the survivor (ids and versions only).

import { audit } from '../../platform/audit/index.ts';
import { exitRunsOfRecord } from '../../platform/automation/records.ts';
import type { AutomationRegistry } from '../../platform/automation/registry.ts';
import { reassignAttendees } from '../../platform/booking/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { sql } from '../../platform/db/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { deleteFieldIndexRows } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { deleteSearchRows } from '../../platform/search/index.ts';
import { mergeAdSharing } from './ad-sharing.ts';
import { type ContactCtx, type ContactRecord, getContact, logWrite } from './commands.ts';
import { moveExternalRefs } from './external-ref.ts';
import { indexContact } from './search-index.ts';
import { moveContactTags } from './tags.ts';

export type MergeStatus = 'proposed' | 'confirmed' | 'cancelled' | 'superseded';

export interface MergeRequest {
  id: string;
  loserId: string;
  survivorId: string;
  status: MergeStatus;
  proposedBy: string | null;
  proposedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  /** what the confirmed merge moved, as counts */
  moved: Record<string, number> | null;
  version: number;
}

/**
 * A module's part of a merge (Inquiries, notes, Deals ...): move its rows from the loser to the survivor inside the
 * merge transaction and return counts by kind. Registered at the composition root, never by the platform.
 */
export type MergeMover = (
  c: ContactCtx,
  m: { loserId: string; survivorId: string; mergeId: string },
) => Promise<Record<string, number>>;

interface Row {
  id: string;
  loser_id: string;
  survivor_id: string;
  status: MergeStatus;
  proposed_by: string | null;
  proposed_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  moved: unknown;
  version: number;
}

const toRequest = (r: Row): MergeRequest => ({
  id: r.id,
  loserId: r.loser_id,
  survivorId: r.survivor_id,
  status: r.status,
  proposedBy: r.proposed_by,
  proposedAt: new Date(r.proposed_at),
  decidedBy: r.decided_by,
  decidedAt: r.decided_at ? new Date(r.decided_at) : null,
  moved: (r.moved as Record<string, number> | null) ?? null,
  version: r.version,
});

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** Another tenant's id, an unknown id and a malformed id answer the same (undefined). */
export async function getMergeRequest(tx: TenantTx, id: string): Promise<MergeRequest | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('contact.merge_request')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRequest(r as Row) : undefined;
}

/** Open proposals that name this Contact (as loser or survivor). */
export async function openMergesFor(tx: TenantTx, contactId: string): Promise<MergeRequest[]> {
  if (!isUuid(contactId)) return [];
  const rows = await tx.db
    .selectFrom('contact.merge_request')
    .selectAll()
    .where('status', '=', 'proposed')
    .where((w) => w.or([w('loser_id', '=', contactId), w('survivor_id', '=', contactId)]))
    .orderBy('id')
    .execute();
  return rows.map((r) => toRequest(r as Row));
}

async function logMerge(c: ContactCtx, action: string, id: string, version: number, data: object = {}) {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'contact_merge',
    entityId: id,
    entityVersion: version,
    op: version === 1 ? 'created' : 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action,
    entityType: 'contact_merge',
    entityId: id,
    data: { version, ...data },
  });
}

/**
 * Staff propose that `loserId` is a duplicate of `survivorId`. Both must be active Contacts of this tenant
 * (otherwise `not_found`, the same for another tenant's and an unknown id). Nothing moves yet.
 */
export async function proposeMerge(
  c: ContactCtx,
  input: { loserId: string; survivorId: string },
): Promise<MergeRequest> {
  if (input.loserId === input.survivorId) bad('survivor_id', 'same_as_loser');
  for (const id of [input.loserId, input.survivorId]) {
    const rec = await getContact(c.tx, id);
    if (!rec || rec.status !== 'active') throw new ProblemError('not_found');
  }
  // a held record is kept as it is (PADR-029): no merge while either Contact is under a retention hold
  if ((await heldAmong(c.tx, 'contact', [input.loserId, input.survivorId])).size > 0)
    throw new ProblemError('record_held');
  const id = uuidv7();
  const inserted = await c.tx.db
    .insertInto('contact.merge_request')
    .values({
      id,
      loser_id: input.loserId,
      survivor_id: input.survivorId,
      proposed_by: c.actor.actorId ?? null,
      proposed_at: c.clock.now(),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'loser_id']).where('status', '=', 'proposed').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!inserted) throw new ProblemError('merge_already_proposed');
  await logMerge(c, 'contact.merge_proposed', id, 1);
  return (await getMergeRequest(c.tx, id)) as MergeRequest;
}

async function lockOpen(c: ContactCtx, id: string): Promise<MergeRequest> {
  const r = isUuid(id)
    ? await c.tx.db
        .selectFrom('contact.merge_request')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!r) throw new ProblemError('not_found');
  if (r.status !== 'proposed') throw new ProblemError('merge_not_open');
  return toRequest(r as Row);
}

export async function cancelMerge(c: ContactCtx, id: string): Promise<MergeRequest> {
  const cur = await lockOpen(c, id);
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('contact.merge_request')
    .set({ status: 'cancelled', decided_by: c.actor.actorId ?? null, decided_at: c.clock.now(), version })
    .where('id', '=', id)
    .execute();
  await logMerge(c, 'contact.merge_cancelled', id, version);
  return (await getMergeRequest(c.tx, id)) as MergeRequest;
}

/** Locks both Contacts in id order. A missing one is `not_found`; one that is no longer active is reported. */
async function lockPair(c: ContactCtx, a: string, b: string): Promise<Map<string, ContactRecord>> {
  const out = new Map<string, ContactRecord>();
  for (const id of [a, b].sort()) {
    const r = await c.tx.db
      .selectFrom('contact.contact')
      .select(['id'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw new ProblemError('not_found');
    out.set(id, (await getContact(c.tx, id)) as ContactRecord);
  }
  return out;
}

/** Thrown when one side of a merge is no longer active by the time it is confirmed (the route maps it). */
export class MergeTargetInactive extends Error {
  /** the id and the state only: no name or other personal data travels on an error */
  readonly contact: { id: string; status: ContactRecord['status'] };
  constructor(contact: ContactRecord) {
    super('merge_target_inactive');
    this.contact = { id: contact.id, status: contact.status };
  }
}

/**
 * Confirms an open proposal and runs the merge (rules at the top). Returns the closed merge record.
 * `movers` are the other modules' parts (Inquiries, notes ...), run in this transaction after the Contact's own.
 */
export async function confirmMerge(
  c: ContactCtx,
  id: string,
  opts: { movers?: MergeMover[] } = {},
): Promise<MergeRequest> {
  // read without a lock to learn the two Contacts, lock them in id order, then lock and re-check the request
  const peek = await getMergeRequest(c.tx, id);
  if (!peek) throw new ProblemError('not_found');
  if (peek.status !== 'proposed') throw new ProblemError('merge_not_open');
  const pair = await lockPair(c, peek.loserId, peek.survivorId);
  const req = await lockOpen(c, id);
  const loser = pair.get(req.loserId) as ContactRecord;
  const survivor = pair.get(req.survivorId) as ContactRecord;
  for (const x of [loser, survivor]) if (x.status !== 'active') throw new MergeTargetInactive(x);
  // both Contact rows are locked, and placing a hold locks the Contact row too: the two cannot cross
  if ((await heldAmong(c.tx, 'contact', [loser.id, survivor.id])).size > 0)
    throw new ProblemError('record_held');

  const now = c.clock.now();
  const moved: Record<string, number> = {};

  // 1. contact points: sorted by (kind, value) like every multi-point write (M1-04 finding 4)
  const links = await sql<{
    contact_point_id: string;
    kind: string;
    is_primary: boolean;
    on_survivor: boolean;
  }>`
    select l.contact_point_id, p.kind, l.is_primary,
           exists (select 1 from contact.contact_point_link s
                    where s.contact_id = ${survivor.id} and s.contact_point_id = l.contact_point_id) as on_survivor
      from contact.contact_point_link l
      join contact.contact_point p on p.tenant_id = l.tenant_id and p.id = l.contact_point_id
     where l.contact_id = ${loser.id}
     order by p.kind, p.value`.execute(c.tx.db);
  let points = 0;
  for (const l of links.rows) {
    if (!l.on_survivor) {
      const survivorHasPrimary = await sql<{ n: number }>`
        select count(*)::int as n from contact.contact_point_link s
          join contact.contact_point p on p.tenant_id = s.tenant_id and p.id = s.contact_point_id
         where s.contact_id = ${survivor.id} and s.is_primary and p.kind = ${l.kind}`.execute(c.tx.db);
      await c.tx.db
        .insertInto('contact.contact_point_link')
        .values({
          contact_id: survivor.id,
          contact_point_id: l.contact_point_id,
          is_primary: l.is_primary && (survivorHasPrimary.rows[0]?.n ?? 0) === 0,
          created_at: now,
        })
        .execute();
      points++;
    }
    await c.tx.db
      .deleteFrom('contact.contact_point_link')
      .where('contact_id', '=', loser.id)
      .where('contact_point_id', '=', l.contact_point_id)
      .execute();
  }
  moved.contact_points = points;

  // 2. consent: a withdrawal on either record wins; both histories kept (PADR-029)
  const newest = await sql<{ contact_point_id: string; channel: string; purpose: string; kind: string }>`
    select distinct on (contact_point_id, channel, purpose) contact_point_id, channel, purpose, kind
      from contact.consent where contact_id = ${loser.id}
     order by contact_point_id, channel, purpose, recorded_at desc, kind desc, id desc`.execute(c.tx.db);
  let consents = 0;
  for (const n of newest.rows) {
    const survivorNewest = await sql<{ at: Date }>`
      select max(recorded_at) as at from contact.consent where contact_id = ${survivor.id}
         and contact_point_id = ${n.contact_point_id} and channel = ${n.channel} and purpose = ${n.purpose}`.execute(
      c.tx.db,
    );
    const lastAt = survivorNewest.rows[0]?.at ? new Date(survivorNewest.rows[0].at) : null;
    if (n.kind === 'opt_in' && lastAt) continue;
    // a carried opt-out must be the survivor's newest record there, even if a clock ran ahead (ties go to opt-out)
    const at = lastAt && lastAt > now ? lastAt : now;
    const cid = uuidv7();
    await c.tx.db
      .insertInto('contact.consent')
      .values({
        id: cid,
        contact_point_id: n.contact_point_id,
        contact_id: survivor.id,
        channel: n.channel as 'whatsapp' | 'sms' | 'email' | 'voice',
        purpose: n.purpose as 'marketing' | 'transactional',
        kind: n.kind as 'opt_in' | 'opt_out',
        source: 'merge',
        evidence_ref: req.id,
        recorded_by: c.actor.actorId ?? null,
        recorded_at: at,
      })
      .execute();
    await logWrite(c, `consent.${n.kind}`, 'consent', cid, 1, 'created');
    consents++;
  }
  moved.consents = consents;

  // 2b. the "no" to sharing results with ad platforms (M16-11a): the same rule, on the person
  moved.ad_sharing = await mergeAdSharing(c, loser.id, survivor.id, req.id);

  // 3. tags: the loser's labels become the survivor's, as a union (PADR-086 point 6). Losing them is exactly what
  //    the custom-field alternative was rejected for, so this runs in the merge transaction, not afterwards.
  moved.tags = await moveContactTags(c, loser.id, survivor.id);

  // 4. relationships: re-created on the survivor (authorization and verification carried), the old ones revoked
  const rels = await c.tx.db
    .selectFrom('contact.relationship')
    .selectAll()
    .where('revoked_at', 'is', null)
    .where((w) => w.or([w('from_contact_id', '=', loser.id), w('to_contact_id', '=', loser.id)]))
    .orderBy('id')
    .forUpdate()
    .execute();
  let relationships = 0;
  for (const r of rels) {
    const version = r.version + 1;
    await c.tx.db
      .updateTable('contact.relationship')
      .set({
        revoked_at: now,
        revoked_by: c.actor.actorId ?? null,
        revoke_reason: 'merged',
        version,
        updated_at: now,
      })
      .where('id', '=', r.id)
      .execute();
    await logWrite(c, 'relationship.revoked', 'relationship', r.id, version, 'updated');
    const from = r.from_contact_id === loser.id ? survivor.id : r.from_contact_id;
    const to = r.to_contact_id === loser.id ? survivor.id : r.to_contact_id;
    if (from === to) continue; // the person cannot be their own guardian
    const exists = await c.tx.db
      .selectFrom('contact.relationship')
      .select('id')
      .where('from_contact_id', '=', from)
      .where('to_contact_id', '=', to)
      .where('type', '=', r.type)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (exists) continue; // the survivor already has it; theirs stays as it is
    const nid = uuidv7();
    await c.tx.db
      .insertInto('contact.relationship')
      .values({
        id: nid,
        from_contact_id: from,
        to_contact_id: to,
        type: r.type,
        scope: r.scope,
        authorization_source: r.authorization_source,
        authorization_ref: r.authorization_ref,
        // a guardian or representative link needs a fresh verification by a second person: a wrong merge must not
        // hand verified access to someone else's record (spouse_of opens nothing and needs none)
        verified_at: r.type === 'spouse_of' ? r.verified_at : null,
        verified_by: r.type === 'spouse_of' ? r.verified_by : null,
        valid_from: r.valid_from,
        valid_until: r.valid_until,
        created_by: c.actor.actorId ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await logWrite(c, 'relationship.created', 'relationship', nid, 1, 'created');
    relationships++;
  }
  moved.relationships = relationships;

  // 5. bookings (and the Inquiries linked through their attendees)
  const att = await reassignAttendees(c.tx, c.clock, loser.id, survivor.id);
  moved.booking_attendees = att.moved;

  // 6. the other modules' parts
  for (const mover of opts.movers ?? []) {
    const counts = await mover(c, { loserId: loser.id, survivorId: survivor.id, mergeId: req.id });
    for (const [k, v] of Object.entries(counts)) moved[k] = (moved[k] ?? 0) + v;
  }

  // 7. the loser leaves search and the typed index; it becomes a tombstone
  await deleteSearchRows(c.tx, 'contact', loser.id);
  // the loser's External References (a Unite PIN) now name the survivor, before the survivor's search row is rebuilt
  moved.external_refs = await moveExternalRefs(c.tx, loser.id, survivor.id);
  // the survivor may have gained the loser's phone
  await indexContact(c.tx, c.clock, survivor.id);
  await deleteFieldIndexRows(c.tx, 'contact', loser.id);
  await exitRunsOfRecord(c.tx, c.clock, 'contact', loser.id, 'record_merged'); // the survivor's runs go on
  const loserVersion = loser.version + 1;
  await c.tx.db
    .updateTable('contact.contact')
    .set({ status: 'merged', merged_into: survivor.id, version: loserVersion, updated_at: now })
    .where('id', '=', loser.id)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'contact',
    entityId: loser.id,
    entityVersion: loserVersion,
    op: 'merged',
    mergedInto: survivor.id,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'contact.merged_away',
    entityType: 'contact',
    entityId: loser.id,
    data: { version: loserVersion, merge_id: req.id },
  });

  // 8. the survivor: its own field values stay (staff change them on purpose; a wrong merge must not move a
  //    date of birth or Location that changes who may see it or what a guardian opens)
  const survivorVersion = survivor.version + 1;
  await c.tx.db
    .updateTable('contact.contact')
    .set({
      version: survivorVersion,
      updated_at: now,
    })
    .where('id', '=', survivor.id)
    .execute();
  await logWrite(c, 'contact.merge_survivor', 'contact', survivor.id, survivorVersion, 'updated');

  // 9. the merge record, and every other open proposal that names the loser is closed
  const version = req.version + 1;
  await c.tx.db
    .updateTable('contact.merge_request')
    .set({
      status: 'confirmed',
      decided_by: c.actor.actorId ?? null,
      decided_at: now,
      moved: JSON.stringify(moved) as never,
      version,
    })
    .where('id', '=', req.id)
    .execute();
  await logMerge(
    c,
    'contact.merge_confirmed',
    req.id,
    version,
    // audit data is flat: one number per kind
    Object.fromEntries(Object.entries(moved).map(([k, v]) => [`moved_${k}`, v])),
  );
  const others = await c.tx.db
    .updateTable('contact.merge_request')
    .set((eb) => ({
      status: 'superseded',
      decided_by: null,
      decided_at: now,
      version: eb('version', '+', 1),
    }))
    .where('status', '=', 'proposed')
    .where((w) => w.or([w('loser_id', '=', loser.id), w('survivor_id', '=', loser.id)]))
    .returning(['id', 'version'])
    .execute();
  for (const o of others) await logMerge(c, 'contact.merge_superseded', o.id, o.version);

  return (await getMergeRequest(c.tx, req.id)) as MergeRequest;
}

interface GuardedContact {
  status: string;
  merged_into: string | null;
  open: boolean;
}

/**
 * The Contacts a run's record concerns, with their state: `null` when the record (or one of its Contacts) is missing
 * or of an unknown type, so the caller fails closed (PADR-019).
 */
async function contactsOfRecord(
  tx: TenantTx,
  entity: { type: string; id: string },
): Promise<{ ids: string[]; rows: GuardedContact[] } | null> {
  let ids: string[];
  if (entity.type === 'contact') ids = [entity.id];
  else if (entity.type === 'inquiry') {
    // the Inquiry's Contact (the `inquiry_created` trigger declares this guard); a missing Inquiry fails closed
    const r = await sql<{ contact_id: string }>`
      select contact_id from inquiry.inquiry where id = ${entity.id}`.execute(tx.db);
    if (r.rows.length === 0) return null;
    ids = r.rows.map((x) => x.contact_id);
  } else if (entity.type === 'booking') {
    const r = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('contact_id')
      .where('booking_id', '=', entity.id)
      .execute();
    ids = r.map((x) => x.contact_id);
  } else return null;
  if (ids.length === 0) return { ids, rows: [] };
  const rows = await sql<GuardedContact>`
    select k.status, k.merged_into,
           exists (select 1 from contact.merge_request m
                    where m.status = 'proposed' and (m.loser_id = k.id or m.survivor_id = k.id)) as open
      from contact.contact k where k.id = any(${ids}::uuid[])`.execute(tx.db);
  // a missing Contact is an error, not "nothing to check" (PADR-019): fail closed
  if (rows.rows.length < new Set(ids).size) return null;
  return { ids, rows: rows.rows };
}

/**
 * The automation guard "no merge in progress" (A4 (a); TASKS-S17 430): a step does not act on a Contact that has
 * an open merge proposal or is no longer active. For a booking run it checks every attendee. Unknown record types
 * fail closed. `waitFor` tells the engine whether the failure is only an open proposal (the run waits) or final (a
 * Contact already merged away or no longer active: the run exits at once).
 */
export function registerContactGuards(automation: AutomationRegistry): AutomationRegistry {
  // M6-04 (`05d` 117): a step never acts for an erased person. A Contact run: the Contact exists and is active. A
  // booking run: at least one attendee's Contact is active (an erased or merged one among others is skipped by the
  // send path, and must not cost the others their reminder). No Contact at all, or another record type: fail closed.
  // Every seat counts, whatever its state: a cancellation notice is for cancelled seats and a review request for
  // attended ones, so a seat-state filter here would refuse exactly those messages (the seat itself is judged by
  // `stepStillValid` against the run's trigger).
  automation.registerGuard({
    name: 'contact_not_erased',
    module: 'contacts',
    failCode: 'contact_erased',
    async check(tx, entity) {
      let ids: string[];
      if (entity.type === 'contact') ids = [entity.id];
      else if (entity.type === 'booking') {
        const r = await tx.db
          .selectFrom('platform.booking_attendee')
          .select('contact_id')
          .where('booking_id', '=', entity.id)
          .execute();
        ids = r.map((x) => x.contact_id);
      } else if (entity.type === 'inquiry') {
        // M16-08f: the lead's Contact (before, every lead answered "erased" and an automation using it always stopped)
        const r = await sql<{ contact_id: string }>`
          select contact_id from inquiry.inquiry where id = ${entity.id}`.execute(tx.db);
        ids = r.rows.map((x) => x.contact_id);
      } else return false;
      if (ids.length === 0) return false;
      const live = await tx.db
        .selectFrom('contact.contact')
        .select('id')
        .where('id', 'in', ids)
        .where('status', '=', 'active')
        .executeTakeFirst();
      return live !== undefined;
    },
  });
  // a Contact still usable here: active, or a merged attendee whose survivor is on the same booking (the same
  // person, already there)
  const usable = (k: GuardedContact, entity: { type: string }, ids: string[]) =>
    k.status === 'active' ||
    (k.status === 'merged' && entity.type === 'booking' && ids.includes(k.merged_into ?? ''));
  return automation.registerGuard({
    name: 'contact_not_merging',
    module: 'contacts',
    async check(tx, entity) {
      const found = await contactsOfRecord(tx, entity);
      if (!found) return false;
      return found.rows.every((k) => !k.open && usable(k, entity, found.ids));
    },
    async waitFor(tx, entity) {
      const found = await contactsOfRecord(tx, entity);
      if (!found) return false;
      return found.rows.some((k) => k.open) && found.rows.every((k) => usable(k, entity, found.ids));
    },
  });
}
