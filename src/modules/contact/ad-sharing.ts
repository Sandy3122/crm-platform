// A person's "yes" or "no" to sharing their results with ad platforms (M16-11a; PADR-014, 029, 035, 101). Append-only
// (contact.ad_sharing): a new choice is a new record, never an undone one. It names the person, never a phone or an e-mail, so a
// removed or changed number never takes a "no" with it.
//
// The one answer is `adSharingState` (`no`, `yes`, `none`); everything that shares a result asks it and nothing else. The first
// rule that matches decides:
//  1. The person is not active (merged away, erased, unknown) -> `no`.
//  1b. The person is under a retention hold -> `no` (the same answer as an opt-out, so nothing shows the hold).
//  2. The person's newest record is "no" -> `no` (on equal times a "no" wins).
//  3. A marketing opt-out is in force on any phone or e-mail linked to the person, on any channel: the person's own, one of the
//     number itself, or one of another person on a shared number (the rule of `effectiveConsents`) -> `no`.
//  4. The person's own newest marketing record on a phone or e-mail that is no longer linked is an opt-out -> `no`, unless the
//     person's newest record here is a "yes" recorded after it.
//  5. The person's newest record is "yes" -> `yes`.
//  6. Otherwise `none`: such a person MAY be shared (owner decision 2 of M16).
// A message opt-in is never a "yes", and a transactional opt-out does not count. A database error is thrown: a caller never
// treats it as `none`.
// Sources: `staff` (a person in the business, or an integration through the API: `api`), `merge`, and the form's own codes
// (`meta_lead_form`, `website_form`, `webhook`). The history goes to the audit log as ids and codes only; no change-feed type.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { activeHold } from '../../platform/retention/index.ts';
import { appendAdSharing, countedChoices, lockAdSharing } from './ad-sharing-store.ts';
import {
  type Channel,
  type ContactCtx,
  effectiveConsents,
  getContact,
  lockContactShared,
} from './commands.ts';

export type AdSharingChoice = 'yes' | 'no';
export type AdSharingState = 'no' | 'yes' | 'none';
/** why the answer is what it is; `held` is never shown apart from an opt-out to someone who may not see the hold */
export type AdSharingReason = 'not_active' | 'held' | 'own_choice' | 'marketing_opt_out';

export interface AdSharingStatus {
  state: AdSharingState;
  /** null for `none` */
  reason: AdSharingReason | null;
}

export interface AdSharingRecord {
  id: string;
  choice: AdSharingChoice;
  source: string;
  evidenceRef: string | null;
  recordedBy: string | null;
  recordedAt: Date;
  /** false: a form's "yes" for a person whose answer was "no"; kept for staff, never counts */
  confirmed: boolean;
}

/** the source of a "no" kept from an opt-out when a phone or e-mail leaves the person (commands.ts) */
const POINT_REMOVED = 'point_removed';
const SOURCE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const EVIDENCE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CHANNELS_OF: Record<'phone' | 'email', Channel[]> = {
  phone: ['whatsapp', 'sms', 'voice'],
  email: ['email'],
};

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** The newest record of a person: on equal times a "no" before a "yes". */
async function newestOwn(
  tx: TenantTx,
  contactId: string,
): Promise<{ choice: AdSharingChoice; source: string; recordedAt: Date } | undefined> {
  const r = await countedChoices(tx)
    .select(['choice', 'source', 'recorded_at'])
    .where('contact_id', '=', contactId)
    .orderBy('recorded_at', 'desc')
    .orderBy('choice', 'asc') // 'no' < 'yes'
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return r ? { choice: r.choice, source: r.source, recordedAt: new Date(r.recorded_at) } : undefined;
}

/** The answer with its reason (the rules at the top). For the routes and the screen; everything else uses `adSharingState`. */
export async function adSharingStatus(tx: TenantTx, contactId: string): Promise<AdSharingStatus> {
  const contact = isUuid(contactId) ? await getContact(tx, contactId) : undefined;
  if (!contact || contact.status !== 'active') return { state: 'no', reason: 'not_active' };
  if (await activeHold(tx, 'contact', contactId)) return { state: 'no', reason: 'held' };
  const own = await newestOwn(tx, contactId);
  // a "no" kept from an opt-out on a phone or e-mail that left the person (commands.ts) is an opt-out, not the person's word
  if (own?.choice === 'no')
    return { state: 'no', reason: own.source === POINT_REMOVED ? 'marketing_opt_out' : 'own_choice' };

  // 3. an opt-out in force on a linked phone or e-mail, on any channel, by any voice on it
  const linked = await sql<{ id: string; kind: 'phone' | 'email' }>`
    select p.id, p.kind from contact.contact_point_link l
      join contact.contact_point p on p.tenant_id = l.tenant_id and p.id = l.contact_point_id
     where l.contact_id = ${contactId}`.execute(tx.db);
  for (const kind of ['phone', 'email'] as const) {
    const ids = linked.rows.filter((p) => p.kind === kind).map((p) => p.id);
    if (ids.length === 0) continue;
    for (const channel of CHANNELS_OF[kind]) {
      const states = await effectiveConsents(tx, ids, channel, 'marketing');
      for (const s of states.values())
        if (s === 'opt_out') return { state: 'no', reason: 'marketing_opt_out' };
    }
  }

  // 4. the person's own opt-out on a point that is no longer theirs: it still counts until a later "yes" here
  const gone = await sql<{ at: Date | null }>`
    select max(n.recorded_at) as at from (
      select distinct on (co.contact_point_id, co.channel) co.kind, co.recorded_at
        from contact.consent co
       where co.contact_id = ${contactId} and co.purpose = 'marketing'
         and not exists (select 1 from contact.contact_point_link l
                          where l.contact_id = co.contact_id and l.contact_point_id = co.contact_point_id)
       order by co.contact_point_id, co.channel, co.recorded_at desc, co.kind desc, co.id desc
    ) n where n.kind = 'opt_out'`.execute(tx.db);
  const goneAt = gone.rows[0]?.at ? new Date(gone.rows[0].at) : null;
  if (goneAt && !(own?.choice === 'yes' && own.recordedAt > goneAt))
    return { state: 'no', reason: 'marketing_opt_out' };

  if (own?.choice === 'yes') return { state: 'yes', reason: 'own_choice' };
  return { state: 'none', reason: null };
}

/** May this person's results be shared? `no`, `yes` or `none` (a person without a record may be shared). The one answer. */
export async function adSharingState(tx: TenantTx, contactId: string): Promise<AdSharingState> {
  return (await adSharingStatus(tx, contactId)).state;
}

/** Every record of a person, newest first. */
export async function adSharingHistory(tx: TenantTx, contactId: string): Promise<AdSharingRecord[]> {
  if (!isUuid(contactId)) return [];
  const rows = await tx.db
    .selectFrom('contact.ad_sharing')
    .select(['id', 'choice', 'source', 'evidence_ref', 'recorded_by', 'recorded_at', 'confirmed'])
    .where('contact_id', '=', contactId)
    .orderBy('recorded_at', 'desc')
    .orderBy('choice', 'asc')
    .orderBy('id', 'desc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    choice: r.choice,
    source: r.source,
    evidenceRef: r.evidence_ref,
    recordedBy: r.recorded_by,
    recordedAt: new Date(r.recorded_at),
    confirmed: r.confirmed,
  }));
}

export interface RecordAdSharingInput {
  contactId: string;
  choice: AdSharingChoice;
  /** a short code: `staff`, `api`, `merge`, `meta_lead_form`, `website_form`, `webhook` */
  source: string;
  /** an id or code that proves it (a lead id, a merge request id) */
  evidenceRef?: string;
  /** the Membership that typed it */
  recordedBy?: string;
  /**
   * When the person said it (a form's own time). A "no" is dated the later of now and the person's newest record, so a form that
   * arrives late never loses its "no" to a "yes" recorded meanwhile. A "yes" keeps the form's time (never later than now), so a
   * "no" recorded meanwhile wins (ad-sharing-store.ts).
   */
  saidAt?: Date;
  /**
   * A "yes" from someone who only had to know a phone or an e-mail (a form, a lead, a webhook): while the person's answer is `no`,
   * for any reason, it is kept UNCONFIRMED (it never counts, staff see it and confirm it by recording a "yes"), once per delivery
   * (source and evidence). And a choice the person's newest counted record already says is not written again, so repeated
   * deliveries cannot fill the history (staff's own records are always written). Checked under the lock of the write.
   */
  notOverANo?: boolean;
}

/**
 * Appends a choice. The person must be active: a share lock on the Contact until commit, so an erasure or a merge (which lock it
 * exclusively) waits for this write and a choice is never written for a person being erased or merged away. `confirmed` false:
 * a "yes" with `notOverANo` kept unconfirmed; `id` null: nothing written (a repeat, see `notOverANo`).
 */
export async function recordAdSharing(
  c: ContactCtx,
  i: RecordAdSharingInput,
): Promise<{ id: string | null; confirmed: boolean }> {
  if (i.choice !== 'yes' && i.choice !== 'no') bad('choice', 'invalid');
  if (!SOURCE.test(i.source)) bad('source', 'invalid');
  if (i.evidenceRef !== undefined && !EVIDENCE.test(i.evidenceRef)) bad('evidence_ref', 'invalid');
  if (i.recordedBy !== undefined && !isUuid(i.recordedBy)) bad('recorded_by', 'invalid');
  await lockContactShared(c, i.contactId);
  let confirmed = true;
  if (i.choice === 'yes' && i.notOverANo) {
    // the same lock as the write: no other choice can be written between this answer and the record
    await lockAdSharing(c.tx, i.contactId);
    confirmed = (await adSharingState(c.tx, i.contactId)) !== 'no';
  }
  if (confirmed && i.notOverANo) {
    await lockAdSharing(c.tx, i.contactId);
    if ((await newestOwn(c.tx, i.contactId))?.choice === i.choice) return { id: null, confirmed };
  }
  const id = await appendAdSharing(c, {
    contactId: i.contactId,
    choice: i.choice,
    source: i.source,
    ...(i.evidenceRef !== undefined ? { evidenceRef: i.evidenceRef } : {}),
    ...(i.recordedBy !== undefined ? { recordedBy: i.recordedBy } : {}),
    ...(i.saidAt !== undefined ? { saidAt: i.saidAt } : {}),
    confirmed,
  });
  return { id, confirmed };
}

/**
 * A merge (PADR-029: "a withdrawal on either record wins; both histories kept"). The loser's newest record decides what is
 * appended for the survivor: a "no" always, as the survivor's newest record (even if a clock ran ahead); a "yes" only when the
 * survivor has no record at all. Nothing is changed or removed. Answers how many records were appended (0 or 1).
 */
export async function mergeAdSharing(
  c: ContactCtx,
  loserId: string,
  survivorId: string,
  mergeRequestId: string,
): Promise<number> {
  const loser = await newestOwn(c.tx, loserId);
  if (!loser) return 0;
  await lockAdSharing(c.tx, survivorId);
  if (loser.choice === 'yes' && (await newestOwn(c.tx, survivorId))) return 0;
  await appendAdSharing(c, {
    contactId: survivorId,
    choice: loser.choice,
    source: 'merge',
    evidenceRef: mergeRequestId,
    recordedBy: c.actor.actorId ?? null,
  });
  return 1;
}

/**
 * M16-12a part 2b: the person's primary phone and primary e-mail as stored (E.164; trimmed lower case), for matching a result by
 * their hashes. For the ad-result module's `hashedKeysOf` ONLY, which hashes them at once and keeps nothing plain; never logged.
 * A number or address the person shares with other active people is left out when one of them answers `no` to sharing
 * (`adSharingState`: their own "no", a hold, an opt-out); a shared one with nobody against it is given (families share a number).
 * The person's own answer is the caller's business (it asks `adSharingState` for the person right before). Another business's
 * person answers like an unknown one: nothing.
 */
export async function adMatchPoints(
  tx: TenantTx,
  contactId: string,
): Promise<{ phone: string | null; email: string | null }> {
  const out: { phone: string | null; email: string | null } = { phone: null, email: null };
  if (!isUuid(contactId)) return out;
  const primary = await sql<{ id: string; kind: 'phone' | 'email'; value: string }>`
    select p.id, p.kind, p.value from contact.contact_point_link l
      join contact.contact_point p on p.tenant_id = l.tenant_id and p.id = l.contact_point_id
     where l.contact_id = ${contactId} and l.is_primary
     order by l.created_at desc, p.id`.execute(tx.db);
  for (const p of primary.rows) {
    if (out[p.kind] !== null) continue;
    const others = await sql<{ id: string }>`
      select c.id from contact.contact_point_link l
        join contact.contact c on c.tenant_id = l.tenant_id and c.id = l.contact_id
       where l.contact_point_id = ${p.id} and l.contact_id <> ${contactId} and c.status = 'active'
       order by c.id`.execute(tx.db);
    let against = false;
    for (const o of others.rows)
      if ((await adSharingState(tx, o.id)) === 'no') {
        against = true;
        break;
      }
    if (!against) out[p.kind] = p.value;
  }
  return out;
}

/** M16-12a part 2b: whether the person has a primary phone and a primary e-mail; booleans only, never a value. */
export async function adMatchPointKinds(
  tx: TenantTx,
  contactId: string,
): Promise<{ phone: boolean; email: boolean }> {
  if (!isUuid(contactId)) return { phone: false, email: false };
  const r = await sql<{ kind: 'phone' | 'email' }>`
    select distinct p.kind from contact.contact_point_link l
      join contact.contact_point p on p.tenant_id = l.tenant_id and p.id = l.contact_point_id
     where l.contact_id = ${contactId} and l.is_primary`.execute(tx.db);
  const kinds = new Set(r.rows.map((x) => x.kind));
  return { phone: kinds.has('phone'), email: kinds.has('email') };
}
