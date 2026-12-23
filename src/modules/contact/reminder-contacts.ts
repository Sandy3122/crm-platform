// What the reminders step before a clinic opens again asks the Contact module (M12-02c; src/platform/restore/reminders.ts): who can
// be reminded, and the opt-outs the old clinic of a move recorded after its export. Set-based: a clinic has thousands of visits.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { type ContactCtx, getContacts, listContactPointsFor, logWrite } from './commands.ts';

/** A phone number a message can go to, as the send action reads it (src/app/workflow-messaging.ts). */
const SENDABLE = /^\+?[1-9]\d{5,14}$/;

export interface ReminderContact {
  /** the send path would write to this person now: active, not held, a phone number, no opt-out from messages about visits */
  usable: boolean;
  /** every phone number, to recognise a message from it */
  phones: string[];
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
  const refused = await optedOutPoints(
    tx,
    [...first.values()].map((p) => p.id),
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
            !refused.has(p.id),
          phones: (points.get(c.id) ?? []).filter((x) => x.kind === 'phone').map((x) => x.value),
        },
      ];
    }),
  );
}

// a voice on a point, its newest record: the rule of `effectiveConsent`, for many points at once
const VOICE = sql`coalesce(co.contact_id, '00000000-0000-0000-0000-000000000000'::uuid)`;
const COUNTS = sql`(co.contact_id is null or exists (
  select 1 from contact.contact_point_link l
    join contact.contact k on k.tenant_id = l.tenant_id and k.id = l.contact_id
   where l.contact_point_id = co.contact_point_id and l.contact_id = co.contact_id and k.status = 'active'))`;

async function optedOutPoints(tx: TenantTx, pointIds: readonly string[]): Promise<Set<string>> {
  const r = await sql<{ id: string }>`
    select distinct id from (
      select distinct on (co.contact_point_id, ${VOICE}) co.contact_point_id as id, co.kind
        from contact.consent co
       where co.contact_point_id = any(${[...pointIds]}::uuid[]) and co.channel = 'whatsapp'
         and co.purpose = 'transactional' and ${COUNTS}
       order by co.contact_point_id, ${VOICE}, co.recorded_at desc, co.kind desc, co.id desc) newest
     where kind = 'opt_out'`.execute(tx.db);
  return new Set(r.rows.map((x) => x.id));
}

export interface StoredOptOut {
  id: string;
  contactPointId: string;
  contactId: string | null;
  channel: string;
  purpose: string;
  source: string;
  recordedAt: Date;
}

/** Every opt-out that is in force in the transaction's tenant, of every channel and purpose. */
export async function optOutsInForce(tx: TenantTx): Promise<StoredOptOut[]> {
  const r = await sql<StoredOptOut & { kind: string }>`
    select * from (
      select distinct on (co.contact_point_id, ${VOICE}, co.channel, co.purpose)
             co.id, co.contact_point_id as "contactPointId", co.contact_id as "contactId", co.channel, co.purpose, co.kind,
             co.source, co.recorded_at as "recordedAt"
        from contact.consent co
       where ${COUNTS}
       order by co.contact_point_id, ${VOICE}, co.channel, co.purpose, co.recorded_at desc, co.kind desc, co.id desc) newest
     where kind = 'opt_out'`.execute(tx.db);
  return r.rows.map(({ kind: _, ...x }) => ({ ...x, recordedAt: new Date(x.recordedAt) }));
}

/**
 * Takes over opt-outs of the old clinic of a move, with their id and their time: a later choice recorded here still wins, and a
 * second run adds nothing. `unmatched`: the number, or the person who asked, is not here. The evidence id names a row of the old
 * clinic and the person who typed it is no member here, so neither comes along.
 */
export async function takeOverOptOuts(
  c: ContactCtx,
  rows: readonly StoredOptOut[],
): Promise<{ copied: number; unmatched: string[] }> {
  if (rows.length === 0) return { copied: 0, unmatched: [] };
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
