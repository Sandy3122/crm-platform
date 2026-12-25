// What the reminders step before a clinic opens again asks the Contact module (M12-02c; src/platform/restore/reminders.ts): who can
// be reminded, and the opt-outs the old clinic of a move recorded after its export (M16-11a: and its "no" to sharing results with
// ad platforms). Set-based: a clinic has thousands of visits.
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { COUNTED_CHOICES } from './ad-sharing-store.ts';
import {
  type ContactCtx,
  effectiveConsents,
  getContacts,
  listContactPointsFor,
  logWrite,
} from './commands.ts';

/** A phone number a message can go to, as the send action reads it (src/app/workflow-messaging.ts). */
const SENDABLE = /^\+?[1-9]\d{5,14}$/;

export interface ReminderContact {
  /** the send path would write to this person now: active, not held, a phone number, no opt-out from messages about visits */
  usable: boolean;
  /** every phone number, to recognise a message from it */
  phones: string[];
  /** the one a message goes to; null: none */
  number: string | null;
  status: 'active' | 'merged' | 'erased';
  held: boolean;
}

/** By Contact id; one that does not exist here is missing. */
export async function reminderContacts(
  tx: TenantTx,
  contactIds: readonly string[],
): Promise<Map<string, ReminderContact>> {
  const contacts = await getContacts(tx, [...new Set(contactIds)]);
  const points = await listContactPointsFor(tx, contacts);
  const held = await heldAmong(
    tx,
    'contact',
    contacts.map((c) => c.id),
  );
  const first = new Map<string, { id: string; value: string }>();
  for (const [id, ps] of points) {
    // the number the send action takes: the primary one first
    const p = ps
      .filter((x) => x.kind === 'phone')
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))[0];
    if (p) first.set(id, p);
  }
  const consent = await effectiveConsents(
    tx,
    [...first.values()].map((p) => p.id),
    'whatsapp',
    'transactional',
  );
  return new Map(
    contacts.map((c) => {
      const p = first.get(c.id);
      return [
        c.id,
        {
          usable:
            c.status === 'active' &&
            !held.has(c.id) &&
            p !== undefined &&
            SENDABLE.test(p.value) &&
            consent.get(p.id) !== 'opt_out',
          phones: (points.get(c.id) ?? []).filter((x) => x.kind === 'phone').map((x) => x.value),
          number: p?.value ?? null,
          status: c.status,
          held: held.has(c.id),
        },
      ];
    }),
  );
}

// a voice on a point, and whether it counts: as in `effectiveConsents`, but here the row itself is wanted, of every channel and purpose
const VOICE = sql`coalesce(co.contact_id, '00000000-0000-0000-0000-000000000000'::uuid)`;
// M16-11a: also a person merged away (the merge moved their links to the survivor): in the new clinic of a move that person may
// still be a live record of their own, and the takeover there decides whether the row fits
const COUNTS = sql`(co.contact_id is null or exists (
  select 1 from contact.contact_point_link l
    join contact.contact k on k.tenant_id = l.tenant_id and k.id = l.contact_id
   where l.contact_point_id = co.contact_point_id and l.contact_id = co.contact_id and k.status = 'active')
  or exists (select 1 from contact.contact k where k.tenant_id = co.tenant_id and k.id = co.contact_id and k.status = 'merged'))`;
/** rows per statement of the takeover: each goes into the database as one parameter */
const BATCH = 500;
const batches = <T>(rows: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(rows.length / BATCH) }, (_, i) => rows.slice(i * BATCH, (i + 1) * BATCH));

/** An opt-out of messages on a phone or e-mail (contact.consent). */
export interface StoredConsentOptOut {
  record: 'consent';
  id: string;
  contactPointId: string;
  contactId: string | null;
  channel: string;
  purpose: string;
  source: string;
  recordedAt: Date;
}

/**
 * M16-11a: an active person's newest counted (confirmed) "yes" or "no" to sharing results with ad platforms (contact.ad_sharing); it names the person
 * only. The newest record, whichever it is, so the person's answer comes across as the old business held it.
 */
export interface StoredAdSharingChoice {
  record: 'ad_sharing';
  id: string;
  contactId: string;
  choice: 'yes' | 'no';
  source: string;
  recordedAt: Date;
}

export type StoredOptOut = StoredConsentOptOut | StoredAdSharingChoice;

/**
 * Every opt-out that is in force in the transaction's tenant, of every channel and purpose, and every active person's newest
 * record on sharing results with ad platforms (on equal times a "no" wins).
 */
export async function optOutsInForce(tx: TenantTx): Promise<StoredOptOut[]> {
  const r = await sql<Omit<StoredConsentOptOut, 'record'> & { kind: string }>`
    select * from (
      select distinct on (co.contact_point_id, ${VOICE}, co.channel, co.purpose)
             co.id, co.contact_point_id as "contactPointId", co.contact_id as "contactId", co.channel, co.purpose, co.kind,
             co.source, co.recorded_at as "recordedAt"
        from contact.consent co
       where ${COUNTS}
       order by co.contact_point_id, ${VOICE}, co.channel, co.purpose, co.recorded_at desc, co.kind desc, co.id desc) newest
     where kind = 'opt_out'`.execute(tx.db);
  const choices = await sql<Omit<StoredAdSharingChoice, 'record'>>`
    select distinct on (a.contact_id) a.id, a.contact_id as "contactId", a.choice, a.source, a.recorded_at as "recordedAt"
      from ${COUNTED_CHOICES} a
      join contact.contact k on k.tenant_id = a.tenant_id and k.id = a.contact_id
     where k.status <> 'erased'
     order by a.contact_id, a.recorded_at desc, a.choice asc, a.id desc`.execute(tx.db);
  return [
    ...r.rows.map(
      ({ kind: _, ...x }): StoredOptOut => ({
        ...x,
        record: 'consent',
        recordedAt: new Date(x.recordedAt),
      }),
    ),
    ...choices.rows.map(
      (x): StoredOptOut => ({
        ...x,
        record: 'ad_sharing',
        recordedAt: new Date(x.recordedAt),
      }),
    ),
  ];
}

/**
 * Takes over opt-outs of the old clinic of a move, with their id and their time: a later choice recorded here still wins, and a
 * second run adds nothing. `unmatched`: the number, or the person who asked, is not here. The evidence id names a row of the old
 * clinic and the person who typed it is no member here, so neither comes along.
 */
export async function takeOverOptOuts(
  c: ContactCtx,
  all: readonly StoredOptOut[],
): Promise<{ copied: number; unmatched: string[] }> {
  const nos = await takeOverAdSharing(
    c,
    all.filter((r): r is StoredAdSharingChoice => r.record === 'ad_sharing'),
  );
  const rows = all.filter((r): r is StoredConsentOptOut => r.record !== 'ad_sharing');
  let copied = nos.copied;
  const unmatched: string[] = [];
  for (const part of batches(rows)) {
    const r = await takeOverConsents(c, part);
    copied += r.copied;
    unmatched.push(...r.unmatched);
  }
  return { copied, unmatched: [...unmatched, ...nos.unmatched] };
}

async function takeOverConsents(
  c: ContactCtx,
  rows: readonly StoredConsentOptOut[],
): Promise<{ copied: number; unmatched: string[] }> {
  const state = await sql<{ id: string; present: boolean; fits: boolean }>`
    select r.id, exists (select 1 from contact.consent k where k.id = r.id) as present,
           case when r."contactId" is null
             then exists (select 1 from contact.contact_point_link l
                            join contact.contact k on k.tenant_id = l.tenant_id and k.id = l.contact_id
                           where l.contact_point_id = r."contactPointId" and k.status = 'active')
             else exists (select 1 from contact.contact_point_link l
                            join contact.contact k on k.tenant_id = l.tenant_id and k.id = l.contact_id
                           where l.contact_point_id = r."contactPointId" and l.contact_id = r."contactId"
                             and k.status = 'active') end as fits
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           as r(id uuid, "contactPointId" uuid, "contactId" uuid)`.execute(c.tx.db);
  const by = new Map(state.rows.map((x) => [x.id, x]));
  const missing = rows.filter((r) => by.get(r.id)?.present === false);
  const fitting = missing.filter((r) => by.get(r.id)?.fits);
  for (const r of fitting) {
    await sql`
      insert into contact.consent (id, contact_point_id, contact_id, channel, purpose, kind, source, recorded_at)
      values (${r.id}, ${r.contactPointId}, ${r.contactId}, ${r.channel}, ${r.purpose}, 'opt_out', ${r.source},
              ${r.recordedAt})`.execute(c.tx.db);
    await logWrite(c, 'consent.opt_out', 'consent', r.id, 1, 'created');
  }
  return { copied: fitting.length, unmatched: missing.filter((r) => !fitting.includes(r)).map((r) => r.id) };
}

/**
 * M16-11a: the old clinic's newest choice of each person (active, or merged away after the export) on sharing results with ad platforms, with its id and its time, onto the
 * same person here (a later choice recorded here still wins; a second run adds nothing). `copied` and `unmatched` count only a
 * "no", as an opt-out: `unmatched` is a "no" whose person is not here, or not active (a "yes" of such a person is not taken). As
 * for an opt-out, neither the evidence id nor the person who typed it comes along.
 */
async function takeOverAdSharing(
  c: ContactCtx,
  all: readonly StoredAdSharingChoice[],
): Promise<{ copied: number; unmatched: string[] }> {
  const out = { copied: 0, unmatched: [] as string[] };
  for (const part of batches(all)) {
    const r = await takeOverAdSharingBatch(c, part);
    out.copied += r.copied;
    out.unmatched.push(...r.unmatched);
  }
  return out;
}

async function takeOverAdSharingBatch(
  c: ContactCtx,
  rows: readonly StoredAdSharingChoice[],
): Promise<{ copied: number; unmatched: string[] }> {
  const state = await sql<{ id: string; present: boolean; fits: boolean }>`
    select r.id, exists (select 1 from contact.ad_sharing a where a.id = r.id) as present,
           exists (select 1 from contact.contact k where k.id = r."contactId" and k.status = 'active') as fits
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(id uuid, "contactId" uuid)`.execute(
    c.tx.db,
  );
  const by = new Map(state.rows.map((x) => [x.id, x]));
  const missing = rows.filter((r) => by.get(r.id)?.present === false);
  const fitting = missing.filter((r) => by.get(r.id)?.fits);
  for (const r of fitting) {
    await sql`
      insert into contact.ad_sharing (id, contact_id, choice, source, recorded_at)
      values (${r.id}, ${r.contactId}, ${r.choice}, ${r.source}, ${r.recordedAt})`.execute(c.tx.db);
    await audit(c.tx, {
      ...c.actor,
      action: `contact.ad_sharing_${r.choice}`,
      entityType: 'contact',
      entityId: r.contactId,
      data: { record_id: r.id, source: r.source },
    });
  }
  return {
    copied: fitting.filter((r) => r.choice === 'no').length,
    unmatched: missing.filter((r) => r.choice === 'no' && !fitting.includes(r)).map((r) => r.id),
  };
}
