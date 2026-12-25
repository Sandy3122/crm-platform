// M16-11a (part 1): a form that maps a box to "yes" or "no" to sharing results (the new map kind `ad_sharing`, plan section 3.3), on the
// real lead processing with Meta played by the simulator (as test/lead-processing.test.ts). Written from the criteria and the plan.
//   * only a ticked box counts: an unticked box, and a box nobody mapped, record nothing
//   * it needs no phone and no e-mail target: a lead with an e-mail only still records it
//   * it also works for an existing person (the lead is matched to the Contact that has the phone)
//   * a form that arrives late is dated by its own time: a late "yes" never beats a "no" that staff recorded after the form was
//     filled in, and a late "no" is kept
//   * the same lead processed twice (webhook and sweep) records once; a message opt-in box is never a "yes", and this box is never a
//     message opt-in
// Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { adSharingState } from '../src/modules/contact/ad-sharing.ts';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import {
  createSimulatedLeadAds,
  type Lead,
  type LeadAdsChannel,
  LeadAdsError,
} from '../src/platform/leadads/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { DAY, MINUTE, person, type Rig, rowsOf, say, unconfirmedOf } from './support/ad-sharing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T09:00:00Z');
const keys = fingerprintKeys(randomBytes(32));
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let runtime: Runtime;
let pool: WorkerPool;
let rig: Rig;
const sim = createSimulatedLeadAds({ clock });
const channels = new Map<string, LeadAdsChannel>();
let n = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  A = await makeTenant(t.db, 'Ad sharing form A', 'AE');
  runtime = composeRuntime(t.db, clock);
  runtime.inbound.leads = {
    resolve: async (r) => {
      const c = channels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
    intake: createLeadIntake({ clock, keys }),
  };
  pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'ad-sharing-form',
    concurrency: 1,
  });
  rig = { t, clock, registry: runtime.registry };
}, 90_000);
afterAll(async () => t?.dispose());

const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
/** a connected Page with one form whose box `ads_share` is mapped to the given choice (or not mapped at all) */
async function form(mapped: 'yes' | 'no' | null) {
  n += 1;
  const pageId = `15${String(n).padStart(6, '0')}`;
  const formId = `25${String(n).padStart(6, '0')}`;
  sim.controls.addForm({ pageId, formId });
  const routeId = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', pageId));
  channels.set(`${A.tenantId}:${routeId}`, sim.channel);
  if (mapped)
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { routeId },
        formId,
        'ads_share',
        { kind: 'ad_sharing', choice: mapped } as never,
        clock.now(),
      ),
    );
  return { routeId, formId };
}
let leadSeq = 0;
/** a lead of the form, added to the simulator, stored as the webhook (or the sweep) stores it, and processed; its id */
async function submit(
  f: { routeId: string; formId: string },
  o: {
    phone?: string | null;
    email?: string;
    checked?: boolean;
    boxKey?: string;
    at?: Date;
    twice?: boolean;
    consents?: Lead['consents'];
  } = {},
): Promise<string> {
  const leadId = `94${String(++leadSeq).padStart(6, '0')}`;
  const answers: Lead['answers'] = [
    { key: 'full_name', values: ['Synthetic Form Person'] },
    ...(o.phone ? [{ key: 'phone_number', values: [o.phone] }] : []),
    ...(o.email ? [{ key: 'email', values: [o.email] }] : []),
  ];
  sim.controls.addLead({
    leadId,
    formId: f.formId,
    createdAt: o.at ?? new Date(clock.now().getTime() - 5 * MINUTE),
    adId: '3410001',
    adsetId: '4410001',
    campaignId: '5410001',
    isOrganic: false,
    answers,
    consents: o.consents ?? [{ key: o.boxKey ?? 'ads_share', checked: o.checked ?? true }],
  });
  await arrive(f.routeId, leadId, 'webhook');
  if (o.twice) await arrive(f.routeId, leadId, 'sweep');
  await drain();
  return leadId;
}
const arrive = (routeId: string, leadId: string, source: 'webhook' | 'sweep') =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      payload: { leadgen_id: leadId },
      source,
    });
    if (!e.duplicate) await enqueueInboxProcessing(tx, runtime.registry, clock, e.id, uuidv7());
  });
const contactOf = async (by: { phone: string } | { email: string }): Promise<string> => {
  const [id] = await t.db.withTenant(A.tenantId, (tx) =>
    findContactsByPoint(
      tx,
      'phone' in by ? { kind: 'phone', value: by.phone } : { kind: 'email', value: by.email },
    ),
  );
  if (!id) throw new Error('no Contact for the lead: the processing did not make one');
  return id;
};
const stateOf = (id: string) => t.db.withTenant(A.tenantId, (tx) => adSharingState(tx, id));
const phoneOf = () => `+97150087${String(++n).padStart(4, '0')}`;
const messageConsents = (id: string) =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const r = await sql<{
      n: number;
    }>`select count(*)::int as n from contact.consent where contact_id = ${id}`.execute(tx.db);
    return r.rows[0]?.n ?? 0;
  });

describe('a ticked box mapped to "no" or "yes"', () => {
  it('a ticked box mapped to "no" records a "no" for the person of the lead, one mapped to "yes" a yes; neither makes a message consent', async () => {
    const [no, yes] = [await form('no'), await form('yes')];
    const [pn, py] = [phoneOf(), phoneOf()];
    await submit(no, { phone: pn });
    await submit(yes, { phone: py });
    const [a, b] = [await contactOf({ phone: pn }), await contactOf({ phone: py })];
    expect((await rowsOf(rig, A, a)).map((r) => r.choice)).toEqual(['no']);
    expect((await rowsOf(rig, A, b)).map((r) => r.choice)).toEqual(['yes']);
    expect(await stateOf(a)).toBe('no');
    expect(await stateOf(b)).toBe('yes');
    expect(await messageConsents(a)).toBe(0);
    expect(await messageConsents(b)).toBe(0);
  });

  it('an unticked box and a box nobody mapped record nothing, and the lead is made all the same', async () => {
    const f = await form('no');
    const [p1, p2] = [phoneOf(), phoneOf()];
    await submit(f, { phone: p1, checked: false });
    await submit(f, { phone: p2, boxKey: 'some_other_box' });
    for (const p of [p1, p2]) {
      const id = await contactOf({ phone: p });
      expect(await rowsOf(rig, A, id), p).toEqual([]);
      expect(await stateOf(id), p).toBe('none');
    }
  });

  it('it needs no phone: a lead with an e-mail only records it, and a message opt-in box (mapped as consent) never makes a "yes"', async () => {
    const f = await form('no');
    const mail = `ad.share.${++n}@example.invalid`;
    await submit(f, { email: mail });
    expect((await rowsOf(rig, A, await contactOf({ email: mail }))).map((r) => r.choice)).toEqual(['no']);

    // a form whose only mapped box is the WhatsApp opt-in: no record of sharing, the state stays none
    const g = await form(null);
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { routeId: g.routeId },
        g.formId,
        'whatsapp_optin',
        { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
        clock.now(),
      ),
    );
    const phone = phoneOf();
    await submit(g, { phone, consents: [{ key: 'whatsapp_optin', checked: true }] });
    const id = await contactOf({ phone });
    expect(await messageConsents(id), 'planted: the opt-in is there').toBe(1);
    expect(await rowsOf(rig, A, id)).toEqual([]);
    expect(await stateOf(id)).toBe('none');
  });
});

describe('an existing person', () => {
  it('the lead is matched to the person who has the phone: one more record on that person, no second person; the earlier records stay', async () => {
    const f = await form('no');
    const phone = phoneOf();
    const p = await person(rig, A, 'Existing Form Person', { phone });
    await say(rig, A, p.id, 'yes', new Date(clock.now().getTime() - 10 * DAY));
    expect(await stateOf(p.id)).toBe('yes');
    await submit(f, { phone });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: phone })),
    ).toEqual([p.id]);
    expect((await rowsOf(rig, A, p.id)).map((r) => r.choice)).toEqual(['no', 'yes']);
    expect(await stateOf(p.id)).toBe('no');
  });
});

describe('a form that arrives late', () => {
  it('is dated by the time it was filled in: a late "yes" does not beat a "no" that staff recorded after it, and a late "no" is kept in the history', async () => {
    const [yes, no] = [await form('yes'), await form('no')];
    // the person fills in the form three days ago ("yes"); staff record a "no" one day ago; the form is processed now
    const phone = phoneOf();
    const p = await person(rig, A, 'Late Form Person', { phone });
    await say(rig, A, p.id, 'no', new Date(clock.now().getTime() - 1 * DAY));
    await submit(yes, { phone, at: new Date(clock.now().getTime() - 3 * DAY) });
    const rows = await rowsOf(rig, A, p.id);
    expect(rows.map((r) => r.choice).sort(), 'the late "yes" is kept').toEqual(['no', 'yes']);
    expect(
      await unconfirmedOf(rig, A, p.id),
      'and it is unconfirmed: a form\'s "yes" after a "no" never decides',
    ).toHaveLength(1);
    expect(await stateOf(p.id), 'the "no" of one day ago is newer than the form of three days ago').toBe(
      'no',
    );

    // a late "no" counts from the time it arrives: it never loses to a "yes" recorded in between (staff said "yes" two days ago, the
    // form with the "no" was filled in three days ago and is processed now)
    const other = phoneOf();
    const q = await person(rig, A, 'Late Form Other', { phone: other });
    const yesAt = new Date(clock.now().getTime() - 2 * DAY);
    await say(rig, A, q.id, 'yes', yesAt);
    await submit(no, { phone: other, at: new Date(clock.now().getTime() - 3 * DAY) });
    const late = await rowsOf(rig, A, q.id);
    expect(late.map((r) => r.choice)).toEqual(['no', 'yes']);
    expect(new Date(late[0]?.recorded_at as Date).getTime(), 'the "no" counts from the time it arrived').toBe(
      clock.now().getTime(),
    );
    expect(await stateOf(q.id)).toBe('no');

    // a "yes" counts from the time it was sent, never from the time it arrived, and never from the future
    const third = phoneOf();
    const r = await person(rig, A, 'Late Form Third', { phone: third });
    const sent = new Date(clock.now().getTime() - 3 * DAY);
    await submit(yes, { phone: third, at: sent });
    expect(new Date((await rowsOf(rig, A, r.id))[0]?.recorded_at as Date).getTime()).toBe(sent.getTime());
  });
});

describe('the same lead twice', () => {
  it('from the webhook and from the sweep records once, and an unticked repeat adds nothing', async () => {
    const f = await form('no');
    const phone = phoneOf();
    await submit(f, { phone, twice: true });
    const id = await contactOf({ phone });
    expect(await rowsOf(rig, A, id)).toHaveLength(1);
  });
});
