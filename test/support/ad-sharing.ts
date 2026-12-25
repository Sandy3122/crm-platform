// Helpers for the tests of M16-11a: a person's "yes" or "no" to sharing results with ad platforms (contact.ad_sharing).
// Rows are written as the application role (the table is append-only: select and insert) with a time of the test's own,
// so a test controls which record is the newest. The one answer is read through the module's own function.
// Synthetic data only.
import { adSharingState } from '../../src/modules/contact/ad-sharing.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
} from '../../src/modules/contact/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import type { makeTenant, TestDb } from './db.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
export type Choice = 'yes' | 'no';
export type State = 'no' | 'yes' | 'none';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface Rig {
  t: TestDb;
  clock: TestClock;
  registry: ContactCtx['registry'];
}

let seq = 0;
/** a synthetic phone number in the reserved range of the tests */
export const phone = (): string => `+97150088${String(++seq).padStart(4, '0')}`;
export const email = (tag = 'p'): string => `${tag}.${++seq}@example.invalid`;

export const ctxOf = (rig: Rig, tx: TenantTx): ContactCtx => ({
  tx,
  clock: rig.clock,
  registry: rig.registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

/** a person, optionally with a phone and an e-mail; the ids of the points come back too */
export async function person(
  rig: Rig,
  tn: Tenant,
  name: string,
  o: { phone?: string | true; email?: string | true; locationId?: string } = {},
): Promise<{ id: string; phoneId?: string; emailId?: string; phone?: string; email?: string }> {
  return rig.t.db.withTenant(tn.tenantId, async (tx) => {
    const c = ctxOf(rig, tx);
    const k = await createContact(c, { name, locationId: o.locationId ?? (tn.locationIds[0] as string) });
    const out: Awaited<ReturnType<typeof person>> = { id: k.id };
    if (o.phone) {
      const value = o.phone === true ? phone() : o.phone;
      out.phone = value;
      out.phoneId = (await addContactPoint(c, k.id, { kind: 'phone', value })).id;
    }
    if (o.email) {
      const value = o.email === true ? email() : o.email;
      out.email = value;
      out.emailId = (await addContactPoint(c, k.id, { kind: 'email', value })).id;
    }
    return out;
  });
}

/** one row of contact.ad_sharing, written as the application role at the given time; the id of the row */
export async function say(
  rig: Rig,
  tn: Tenant,
  contactId: string,
  choice: Choice,
  at: Date = rig.clock.now(),
  o: { source?: string; id?: string; evidenceRef?: string | null; confirmed?: boolean } = {},
): Promise<string> {
  const id = o.id ?? uuidv7();
  await rig.t.db.withTenant(tn.tenantId, async (tx) => {
    // `confirmed` is written only when it is false (a stranger's "yes"): every other row is written as before the column existed
    if (o.confirmed === false)
      await sql`insert into contact.ad_sharing (id, contact_id, choice, source, evidence_ref, recorded_at, confirmed)
        values (${id}, ${contactId}, ${choice}, ${o.source ?? 'staff'}, ${o.evidenceRef ?? null}, ${at}, false)`.execute(
        tx.db,
      );
    else
      await sql`insert into contact.ad_sharing (id, contact_id, choice, source, evidence_ref, recorded_at)
        values (${id}, ${contactId}, ${choice}, ${o.source ?? 'staff'}, ${o.evidenceRef ?? null}, ${at})`.execute(
        tx.db,
      );
  });
  return id;
}

/** the ids of a person's rows that are not confirmed (a "yes" of a form that came after a "no"), newest first */
export async function unconfirmedOf(rig: Rig, tn: Tenant, contactId: string): Promise<string[]> {
  return rig.t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{
      id: string;
    }>`select id from contact.ad_sharing where contact_id = ${contactId} and confirmed = false
      order by recorded_at desc, id desc`.execute(tx.db);
    return r.rows.map((x) => x.id);
  });
}

/** a marketing (or transactional) consent record on a point, at the clock's moment, for a person or, with no person, for the number itself */
export function consent(
  rig: Rig,
  tn: Tenant,
  o: {
    pointId: string;
    contactId?: string | null;
    channel: 'whatsapp' | 'sms' | 'email' | 'voice';
    kind: 'opt_in' | 'opt_out';
    purpose?: 'marketing' | 'transactional';
  },
): Promise<void> {
  return rig.t.db.withTenant(tn.tenantId, async (tx) => {
    await recordConsent(ctxOf(rig, tx), {
      contactPointId: o.pointId,
      ...(o.contactId ? { contactId: o.contactId } : {}),
      channel: o.channel,
      purpose: o.purpose ?? 'marketing',
      kind: o.kind,
      source: 'staff',
    });
  });
}

/** the one answer: `no`, `yes` or `none` */
export const stateOf = (rig: Rig, tn: Tenant, contactId: string): Promise<State> =>
  rig.t.db.withTenant(tn.tenantId, async (tx) => (await adSharingState(tx, contactId)) as State);

/** the rows of a person, newest first, as the database holds them */
export async function rowsOf(
  rig: Rig,
  tn: Tenant,
  contactId: string,
): Promise<{ id: string; choice: Choice; source: string; recorded_at: Date; evidence_ref: string | null }[]> {
  return rig.t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{
      id: string;
      choice: Choice;
      source: string;
      recorded_at: Date;
      evidence_ref: string | null;
    }>`select id, choice, source, recorded_at, evidence_ref from contact.ad_sharing
        where contact_id = ${contactId} order by recorded_at desc, choice, id desc`.execute(tx.db);
    return r.rows;
  });
}
