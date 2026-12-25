// M16-11a (part 1, audit): a form of the business that anybody can fill in with somebody else's phone must never turn that person's "no"
// into a "yes". A person with a "no" of their own, or with a STOP (an opt-out of marketing messages), stays "no" when a form that matches
// them by phone brings a ticked "yes": the form's "yes" is kept as an unconfirmed row (it never decides; staff confirm it with a "yes" of their
// own), and the lead is made as always. A "no" on a form is still recorded, a new person's "yes" is recorded, and staff can still record a "yes".
// Real lead processing with Meta played by the simulator. Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { adSharingState, recordAdSharing } from '../src/modules/contact/ad-sharing.ts';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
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
import {
  consent,
  ctxOf,
  DAY,
  MINUTE,
  person,
  type Rig,
  rowsOf,
  say,
  unconfirmedOf,
} from './support/ad-sharing.ts';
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

const leadsOf = (id: string) => t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, id));

describe('a stranger\'s form never undoes a person\'s "no"', () => {
  it('a person with a "no" of their own, and a form with the same phone and a ticked "yes": the state stays no, the "yes" is kept unconfirmed, a repeat adds no second one, the lead is made as always', async () => {
    const f = await form('yes');
    const phone = phoneOf();
    const p = await person(rig, A, 'Stranger Victim', { phone });
    await say(rig, A, p.id, 'no', new Date(clock.now().getTime() - DAY));
    const leadsBefore = (await leadsOf(p.id)).length;
    await submit(f, { phone });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: phone })),
    ).toEqual([p.id]);
    expect(await stateOf(p.id)).toBe('no');
    const rows = await rowsOf(rig, A, p.id);
    expect(rows.map((r) => [r.choice, r.source]).sort()).toEqual([
      ['no', 'staff'],
      ['yes', 'meta_lead_form'],
    ]);
    const unsure = await unconfirmedOf(rig, A, p.id);
    expect(unsure, 'the "yes" is unconfirmed').toEqual([rows.find((r) => r.choice === 'yes')?.id]);
    expect((await leadsOf(p.id)).length, 'the lead is made as always').toBe(leadsBefore + 1);
    // the same delivery twice (webhook and sweep), and a second form of the same stranger: still one unconfirmed row
    await submit(f, { phone, twice: true });
    await submit(f, { phone });
    expect(await unconfirmedOf(rig, A, p.id), 'a repeat writes no second one').toHaveLength(1);
    expect(await stateOf(p.id)).toBe('no');
    expect((await leadsOf(p.id)).length, 'every lead is still made').toBe(leadsBefore + 3);
  });

  it('a person who said STOP (an opt-out of marketing messages), the same: the state stays no, the "yes" is kept unconfirmed, once', async () => {
    const f = await form('yes');
    const phone = phoneOf();
    const p = await person(rig, A, 'Stranger Stop Victim', { phone });
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    expect(await stateOf(p.id)).toBe('no');
    await submit(f, { phone });
    await submit(f, { phone });
    expect(await stateOf(p.id)).toBe('no');
    expect((await rowsOf(rig, A, p.id)).map((r) => r.choice)).toEqual(['yes']);
    expect(await unconfirmedOf(rig, A, p.id)).toHaveLength(1);
    expect((await leadsOf(p.id)).length).toBeGreaterThanOrEqual(1);
  });

  it('a ticked "no" on the same form is recorded for such a person (confirmed), and a new person\'s "yes" is recorded (confirmed)', async () => {
    const [yes, no] = [await form('yes'), await form('no')];
    const phone = phoneOf();
    const p = await person(rig, A, 'Stranger Says No', { phone });
    await say(rig, A, p.id, 'no', new Date(clock.now().getTime() - DAY));
    await submit(no, { phone });
    expect(
      (await rowsOf(rig, A, p.id)).map((r) => r.choice),
      'a "no" equal to the newest counted choice writes no new row',
    ).toEqual(['no']);
    expect(await unconfirmedOf(rig, A, p.id)).toEqual([]);
    // a "no" for a person whose newest counted choice is a "yes" is a change, and is written
    const changed = phoneOf();
    const q = await person(rig, A, 'Stranger Changes', { phone: changed });
    await say(rig, A, q.id, 'yes', new Date(clock.now().getTime() - DAY));
    await submit(no, { phone: changed });
    expect((await rowsOf(rig, A, q.id)).map((r) => r.choice)).toEqual(['no', 'yes']);
    expect(await stateOf(q.id)).toBe('no');

    const fresh = phoneOf();
    await submit(yes, { phone: fresh });
    const id = await contactOf({ phone: fresh });
    expect((await rowsOf(rig, A, id)).map((r) => r.choice)).toEqual(['yes']);
    expect(await unconfirmedOf(rig, A, id)).toEqual([]);
    expect(await stateOf(id)).toBe('yes');
  });

  it('a form\'s "yes" for an existing person without any answer counts (decided): it is a confirmed "yes" and the state is yes', async () => {
    const f = await form('yes');
    const phone = phoneOf();
    const p = await person(rig, A, 'Stranger No Answer Yet', { phone });
    expect(await stateOf(p.id), 'planted: no answer yet').toBe('none');
    await submit(f, { phone });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: phone })),
    ).toEqual([p.id]);
    expect((await rowsOf(rig, A, p.id)).map((r) => r.choice)).toEqual(['yes']);
    expect(await unconfirmedOf(rig, A, p.id)).toEqual([]);
    expect(await stateOf(p.id)).toBe('yes');
  });

  it("a form that says what the newest counted choice already says writes no new row; staff's records are always written", async () => {
    const [yes, no] = [await form('yes'), await form('no')];
    const phone = phoneOf();
    const p = await person(rig, A, 'Stranger Repeats', { phone });
    await submit(yes, { phone });
    await submit(yes, { phone });
    await submit(yes, { phone });
    expect(
      (await rowsOf(rig, A, p.id)).map((r) => r.choice),
      'three "yes" forms, one record',
    ).toEqual(['yes']);
    // staff: every record is written, also when it says the same
    for (const choice of ['yes', 'yes', 'no', 'no'] as const) {
      clock.advance(MINUTE);
      await t.db.withTenant(A.tenantId, (tx) =>
        recordAdSharing(ctxOf(rig, tx), { contactId: p.id, choice, source: 'staff' }),
      );
    }
    expect((await rowsOf(rig, A, p.id)).map((r) => r.choice)).toEqual(['no', 'no', 'yes', 'yes', 'yes']);
    await submit(no, { phone });
    expect((await rowsOf(rig, A, p.id)).length, 'a "no" form after a staff "no" writes nothing').toBe(5);
  });

  it('five forms of one source, no and yes in turn, leave one counted "no" and one waiting "yes"', async () => {
    const [yes, no] = [await form('yes'), await form('no')];
    const phone = phoneOf();
    for (const f of [no, yes, no, yes, no]) await submit(f, { phone });
    const id = await contactOf({ phone });
    const rows = await rowsOf(rig, A, id);
    expect(rows.map((r) => r.choice).sort()).toEqual(['no', 'yes']);
    expect(await unconfirmedOf(rig, A, id), 'the "yes" waits').toEqual([
      rows.find((r) => r.choice === 'yes')?.id,
    ]);
    expect(await stateOf(id)).toBe('no');
    expect((await leadsOf(id)).length, 'every lead is made').toBe(5);
  });

  it('staff can still record a "yes" for a person with a "no" of their own (the person is then yes)', async () => {
    const p = await person(rig, A, 'Stranger Staff Yes', { phone: phoneOf() });
    await say(rig, A, p.id, 'no', new Date(clock.now().getTime() - DAY));
    await say(rig, A, p.id, 'yes', clock.now());
    expect(await stateOf(p.id)).toBe('yes');
  });
});
