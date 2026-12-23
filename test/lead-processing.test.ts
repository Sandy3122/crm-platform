// M5-06: a Meta lead in the inbox becomes a Contact and an Inquiry with attribution, through the composed runtime and
// the real modules, with Meta played by the simulator (A10 (d) on product code; the claude/14 M5 exit "a test lead
// becomes Contact + Inquiry with attribution"). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { findContactsByPoint, listContactPoints } from '../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { connectRoute, disconnectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { type LeadWiring, NOT_CONNECTED_WAIT_MS } from '../src/platform/inbound/lead-processing.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from '../src/platform/inbound/process.ts';
import { scheduleSweep } from '../src/platform/inbound/sweep.ts';
import {
  createSimulatedLeadAds,
  type Lead,
  type LeadAdsChannel,
  LeadAdsError,
  notConnectedResolver,
} from '../src/platform/leadads/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-11-23T09:00:00Z');
const keys = fingerprintKeys(randomBytes(32));
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let runtime: Runtime;
let pool: WorkerPool;
const sim = createSimulatedLeadAds({ clock });
const channels = new Map<string, LeadAdsChannel>();

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Leads A', 'AE');
  B = await makeTenant(t.db, 'Clinic Leads B', 'IN');
  runtime = composeRuntime(t.db, clock);
  runtime.inbound.leads = {
    resolve: async (r) => {
      const c = channels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
    intake: createLeadIntake({ clock, keys }),
  };
  pool = new WorkerPool(t.db, runtime.registry, clock, { pool: 'b', workerId: 'm5-06', concurrency: 1 });
});
afterAll(async () => t?.dispose());

const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
const connect = async (tenant: typeof A, page: string, channel: LeadAdsChannel = sim.channel) => {
  const routeId = await t.db.withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
  channels.set(`${tenant.tenantId}:${routeId}`, channel);
  return routeId;
};
/** what the webhook (or the sweep) stores: the pointer, then the processing item */
const arrive = (tenant: typeof A, routeId: string, leadId: string, source: 'webhook' | 'sweep' = 'webhook') =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      payload: { leadgen_id: leadId },
      source,
    });
    if (!e.duplicate) await enqueueInboxProcessing(tx, runtime.registry, clock, e.id, uuidv7());
    return e.id;
  });
const lead = (id: string, formId: string, over: Partial<Lead> = {}): Lead => ({
  leadId: id,
  formId,
  createdAt: new Date(clock.now().getTime() - 5 * 60_000),
  adId: '3410001',
  adsetId: '4410001',
  campaignId: '5410001',
  isOrganic: false,
  answers: [
    { key: 'full_name', values: ['Synthetic Lead Person'] },
    { key: 'phone_number', values: ['+971500000501'] },
    { key: 'email', values: ['lead.person@example.invalid'] },
    { key: 'best_time', values: ['After 5'] },
  ],
  consents: [{ key: 'whatsapp_optin', checked: true }],
  ...over,
});
const contactsByPhone = (tenant: typeof A, e164: string) =>
  t.db.withTenant(tenant.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: e164 }));
const entry = (tenant: typeof A, id: string) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db.selectFrom('inbound.inbox').select(['processed']).where('id', '=', id).executeTakeFirst(),
  );

describe('a Meta lead becomes a Contact and an Inquiry', () => {
  it('with first-touch attribution, the lead id kept apart, and the mapped consent on its phone only', async () => {
    sim.controls.addForm({ pageId: '1410001', formId: '2410001' });
    const routeId = await connect(A, '1410001');
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { routeId },
        '2410001',
        'whatsapp_optin',
        { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
        clock.now(),
      ),
    );
    sim.controls.addLead(lead('9410001', '2410001'));
    const id = await arrive(A, routeId, '9410001');
    await drain();
    expect((await entry(A, id))?.processed).toBe(true);
    const [contactId, ...more] = await contactsByPhone(A, '+971500000501');
    expect(more).toEqual([]);
    const inquiries = await t.db.withTenant(A.tenantId, (tx) =>
      listInquiriesOfContact(tx, contactId as string),
    );
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]?.firstTouch).toMatchObject({
      sourceCategory: 'meta_ads',
      adId: '3410001',
      adsetId: '4410001',
      campaignId: '5410001',
      formId: '2410001',
      organic: false,
      provenance: 'captured',
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      const points = await listContactPoints(tx, contactId as string);
      expect(points.map((p) => p.kind).sort()).toEqual(['email', 'phone']);
      const consents = await tx.db
        .selectFrom('contact.consent')
        .select(['contact_point_id', 'channel', 'purpose', 'kind', 'source', 'evidence_ref'])
        .where('contact_id', '=', contactId as string)
        .execute();
      const phone = points.find((p) => p.kind === 'phone');
      expect(consents).toEqual([
        {
          contact_point_id: phone?.id,
          channel: 'whatsapp',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'meta_lead_form',
          evidence_ref: '9410001',
        },
      ]);
      // the answer no map covers is listed, with the Contact so an erasure can remove it
      const unmapped = await tx.db
        .selectFrom('inbound.unmapped_answer')
        .select(['field_key', 'reason', 'raw_values', 'contact_id'])
        .where('inbox_id', '=', id)
        .execute();
      expect(unmapped).toEqual([
        { field_key: 'best_time', reason: 'no_mapping', raw_values: ['After 5'], contact_id: contactId },
      ]);
    });
  });

  it('no consent without the mapped box: an unmapped box is only listed', async () => {
    sim.controls.addForm({ pageId: '1410002', formId: '2410002' });
    const routeId = await connect(A, '1410002');
    sim.controls.addLead(
      lead('9410002', '2410002', { answers: [{ key: 'phone_number', values: ['+971500000502'] }] }),
    );
    await arrive(A, routeId, '9410002');
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000502');
    const n = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select('id')
        .where('contact_id', '=', contactId as string)
        .execute(),
    );
    expect(n).toEqual([]);
  });

  it('the same lead from the webhook and the sweep creates one Inquiry (A10 d)', async () => {
    sim.controls.addForm({ pageId: '1410003', formId: '2410003' });
    const routeId = await connect(A, '1410003');
    sim.controls.addLead(
      lead('9410003', '2410003', { answers: [{ key: 'phone_number', values: ['+971500000503'] }] }),
    );
    await arrive(A, routeId, '9410003', 'webhook');
    await arrive(A, routeId, '9410003', 'sweep');
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000503');
    const inquiries = await t.db.withTenant(A.tenantId, (tx) =>
      listInquiriesOfContact(tx, contactId as string),
    );
    expect(inquiries).toHaveLength(1);
  });

  it('a known person gets a NEW Inquiry on their existing Contact (PADR-014)', async () => {
    sim.controls.addForm({ pageId: '1410004', formId: '2410004' });
    const routeId = await connect(A, '1410004');
    const answers = [{ key: 'phone_number', values: ['+971500000504'] }];
    sim.controls.addLead(lead('9410004', '2410004', { answers }));
    sim.controls.addLead(lead('9410005', '2410004', { answers, adId: '3419999' }));
    await arrive(A, routeId, '9410004');
    await drain();
    await arrive(A, routeId, '9410005');
    await drain();
    const ids = await contactsByPhone(A, '+971500000504');
    expect(ids).toHaveLength(1);
    const inquiries = await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, ids[0] as string));
    expect(inquiries.map((i) => i.firstTouch.adId).sort()).toEqual(['3410001', '3419999']);
  });

  it('an organic form lead is organic social, with no ad ids', async () => {
    sim.controls.addForm({ pageId: '1410006', formId: '2410006' });
    const routeId = await connect(A, '1410006');
    sim.controls.addLead(
      lead('9410006', '2410006', {
        answers: [{ key: 'phone_number', values: ['+971500000506'] }],
        adId: null,
        adsetId: null,
        campaignId: null,
        isOrganic: true,
      }),
    );
    await arrive(A, routeId, '9410006');
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000506');
    const [inq] = await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, contactId as string));
    expect(inq?.firstTouch).toMatchObject({ sourceCategory: 'organic_social', organic: true, adId: null });
  });
});

describe('what creates nothing', () => {
  it("an erased person's phone creates nothing and keeps none of their answers", async () => {
    sim.controls.addForm({ pageId: '1410010', formId: '2410010' });
    const routeId = await connect(A, '1410010');
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        keys,
        { entityType: 'contact', recordId: uuidv7(), phones: ['+971500000510'] },
      ),
    );
    sim.controls.addLead(
      lead('9410010', '2410010', {
        answers: [
          { key: 'phone_number', values: ['+971500000510'] },
          { key: 'story', values: ['words of an erased person'] },
        ],
      }),
    );
    const id = await arrive(A, routeId, '9410010');
    await drain();
    expect((await entry(A, id))?.processed).toBe(true);
    expect(await contactsByPhone(A, '+971500000510')).toEqual([]);
    const kept = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.unmapped_answer').select('id').where('inbox_id', '=', id).execute(),
    );
    expect(kept).toEqual([]);
  });

  it('a lead with no usable phone or e-mail creates nothing and goes to the clinic dead letters (never silently done)', async () => {
    sim.controls.addForm({ pageId: '1410011', formId: '2410011' });
    const routeId = await connect(A, '1410011');
    sim.controls.addLead(
      lead('9410011', '2410011', {
        answers: [
          { key: 'full_name', values: ['Only A Name'] },
          { key: 'phone_number', values: ['not a phone'] },
        ],
      }),
    );
    const id = await arrive(A, routeId, '9410011');
    await drain();
    expect((await entry(A, id))?.processed).toBe(false);
    const [item] = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('kind', '=', INBOUND_PROCESS_KIND)
        .where('ref_id', '=', id)
        .execute(),
    );
    expect(item).toEqual({ state: 'dead', last_error_code: 'lead_not_identified' });
  });

  it('what a lead made is counted on its entry: created, or erased (ids and a code only)', async () => {
    const outcomes = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.inbox')
        .select(['vendor_event_id', 'lead_outcome'])
        .where('vendor_event_id', 'in', ['9410001', '9410010'])
        .orderBy('vendor_event_id')
        .execute(),
    );
    expect(outcomes).toEqual([
      { vendor_event_id: '9410001', lead_outcome: 'created' },
      { vendor_event_id: '9410010', lead_outcome: 'erased' },
    ]);
  });
});

describe('the inbox was lost, the Lead was not (M12-05)', () => {
  it('the same Meta lead again makes no second Lead, Contact or feed entry; another lead of the same person does, and so does the same id in another tenant', async () => {
    sim.controls.addForm({ pageId: '1410170', formId: '2410170' });
    sim.controls.addForm({ pageId: '1410171', formId: '2410171' });
    const [routeA, routeB] = [await connect(A, '1410170'), await connect(B, '1410171')];
    const phone = '+971500000670';
    const answers = [
      { key: 'full_name', values: ['Synthetic Twice'] },
      { key: 'phone_number', values: [phone] },
      { key: 'best_time', values: ['After 5'] },
    ];
    for (const id of ['9410170', '9410171']) sim.controls.addLead(lead(id, '2410170', { answers }));
    const first = await arrive(A, routeA, '9410170');
    await drain();
    const [contactId] = await contactsByPhone(A, phone);
    const root = await t.raw('postgres');
    const written = async () =>
      (
        await root.query(
          `select (select count(*)::int from inquiry.inquiry where tenant_id = $1) as leads,
                  (select count(*)::int from contact.contact where tenant_id = $1) as contacts,
                  (select count(*)::int from inbound.unmapped_answer where tenant_id = $1) as answers,
                  (select count(*)::int from platform.change_entry where tenant_id = $1) as feed`,
          [A.tenantId],
        )
      ).rows[0];
    // a restore in place after a disaster: the Lead and its id came back, the inbox did not
    await root.query('delete from inbound.unmapped_answer where inbox_id = $1', [first]);
    await root.query("delete from platform.work_item where ref_type = 'inbox_entry' and ref_id = $1", [
      first,
    ]);
    await root.query('delete from inbound.inbox where id = $1', [first]);
    const before = await written();
    const said: unknown[] = [];
    const wiring = runtime.inbound.leads as LeadWiring;
    runtime.inbound.leads = { ...wiring, alreadyHere: (i) => said.push(i) };

    const again = await arrive(A, routeA, '9410170', 'sweep');
    expect(again).not.toBe(first);
    await drain();
    expect((await entry(A, again))?.processed).toBe(true);
    expect(await written()).toEqual(before);
    // such an entry carries no lead_outcome: it is said, by its id only
    expect(said).toEqual([{ tenantId: A.tenantId, workItemId: expect.any(String), entryId: again }]);

    await arrive(A, routeA, '9410171', 'sweep');
    await drain();
    expect(said).toHaveLength(1);
    runtime.inbound.leads = wiring;
    const leadsOf = (tenant: typeof A, id: string) =>
      t.db.withTenant(tenant.tenantId, (tx) => listInquiriesOfContact(tx, id));
    expect(await leadsOf(A, contactId as string)).toHaveLength(2);

    // clinic B's Page has a lead with an id clinic A already holds: B gets its Lead
    sim.controls.addLead(lead('9410172', '2410171', { answers }));
    await root.query(
      'update inquiry.first_touch_identifier set meta_lead_id = $2 where tenant_id = $1 and meta_lead_id = $3',
      [A.tenantId, '9410172', '9410171'],
    );
    await arrive(B, routeB, '9410172');
    await drain();
    const [ofB] = await contactsByPhone(B, phone);
    expect(await leadsOf(B, ofB as string)).toHaveLength(1);
  });
});

describe('waiting and failing loudly', () => {
  it('a Page not connected HOLDS the lead (rescheduled an hour later, never marked done)', async () => {
    const routeId = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1410020'));
    const saved = runtime.inbound.leads;
    runtime.inbound.leads = { resolve: notConnectedResolver, intake: createLeadIntake({ clock }) };
    try {
      const id = await arrive(A, routeId, '9410020');
      await drain();
      expect((await entry(A, id))?.processed).toBe(false);
      const [item] = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('platform.work_item')
          .select(['state', 'not_before'])
          .where('kind', '=', INBOUND_PROCESS_KIND)
          .where('ref_id', '=', id)
          .execute(),
      );
      expect(item?.state).toBe('ready');
      expect(item?.not_before?.getTime()).toBe(clock.now().getTime() + NOT_CONNECTED_WAIT_MS);
    } finally {
      runtime.inbound.leads = saved;
    }
  });

  it('a lead of a Page disconnected before processing goes to the clinic dead letters, never silently done', async () => {
    sim.controls.addForm({ pageId: '1410021', formId: '2410021' });
    const routeId = await connect(A, '1410021');
    sim.controls.addLead(lead('9410021', '2410021'));
    const id = await arrive(A, routeId, '9410021');
    await t.db.withConnector(A.tenantId, (tx) => disconnectRoute(tx, routeId, clock));
    await drain();
    expect((await entry(A, id))?.processed).toBe(false);
    const [item] = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('kind', '=', INBOUND_PROCESS_KIND)
        .where('ref_id', '=', id)
        .execute(),
    );
    expect(item).toEqual({ state: 'dead', last_error_code: 'route_disconnected' });
  });

  it("tenant B's lead is processed in B only, with B's own channel", async () => {
    const simB = createSimulatedLeadAds({ clock });
    simB.controls.addForm({ pageId: '1410030', formId: '2410030' });
    simB.controls.addLead(
      lead('9410030', '2410030', { answers: [{ key: 'phone_number', values: ['+919800000530'] }] }),
    );
    const routeId = await connect(B, '1410030', simB.channel);
    await arrive(B, routeId, '9410030');
    await drain();
    expect(await contactsByPhone(B, '+919800000530')).toHaveLength(1);
    expect(await contactsByPhone(A, '+919800000530')).toEqual([]);
  });
});

describe('mapped answers fill the Inquiry custom fields (PADR-037)', () => {
  it('a choice by its label and a text field are written; a health field and an unknown option are listed, never written', async () => {
    const permissions = buildPermissionCatalogue();
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    const defs = await t.db.withTenant(A.tenantId, async (tx) => ({
      treatment: await createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'treatment',
        label: 'Treatment',
        type: 'choice',
        permission: null,
        options: [{ label: 'Implants' }, { label: 'Whitening' }],
      }),
      note: await createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'call_note',
        label: 'Call note',
        type: 'text',
        permission: null,
      }),
      health: await createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'pain_note',
        label: 'Pain note',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      }),
    }));
    const saved = runtime.inbound.leads;
    runtime.inbound.leads = {
      resolve: saved?.resolve ?? notConnectedResolver,
      intake: createLeadIntake({ clock, keys, permissions }),
    };
    try {
      sim.controls.addForm({ pageId: '1410040', formId: '2410040' });
      const routeId = await connect(A, '1410040');
      await t.db.withTenant(A.tenantId, async (tx) => {
        const src = { routeId };
        await setFieldMapping(
          tx,
          src,
          '2410040',
          'which_treatment',
          {
            kind: 'inquiry_field',
            fieldKey: 'treatment',
            options: { implants: 'Implants', braces: 'Braces' },
          },
          clock.now(),
        );
        await setFieldMapping(
          tx,
          src,
          '2410040',
          'note',
          { kind: 'inquiry_field', fieldKey: 'call_note' },
          clock.now(),
        );
        await setFieldMapping(
          tx,
          src,
          '2410040',
          'pain',
          { kind: 'inquiry_field', fieldKey: 'pain_note' },
          clock.now(),
        );
      });
      sim.controls.addLead(
        lead('9410040', '2410040', {
          answers: [
            { key: 'phone_number', values: ['+971500000540'] },
            { key: 'which_treatment', values: ['implants', 'braces'] },
            { key: 'note', values: ['call after 5'] },
            { key: 'pain', values: ['a health detail'] },
          ],
        }),
      );
      const id = await arrive(A, routeId, '9410040');
      await drain();
      const [contactId] = await contactsByPhone(A, '+971500000540');
      const [inq] = await t.db.withTenant(A.tenantId, (tx) =>
        listInquiriesOfContact(tx, contactId as string),
      );
      const implants = defs.treatment.options.find((o) => o.label === 'Implants')?.id;
      expect(inq?.customValues[defs.treatment.id]).toBe(implants);
      expect(inq?.customValues[defs.note.id]).toBe('call after 5');
      expect(inq?.customValues[defs.health.id]).toBeUndefined();
      const listed = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.unmapped_answer')
          .select(['field_key', 'reason'])
          .where('inbox_id', '=', id)
          .execute(),
      );
      expect(listed).toEqual(
        expect.arrayContaining([
          { field_key: 'treatment', reason: 'extra_value' }, // one value per field: the second answer is listed
          { field_key: 'pain_note', reason: 'no_mapping' }, // a restricted field is never filled by an integration
        ]),
      );
    } finally {
      runtime.inbound.leads = saved;
    }
  });
});

describe('milestone review fixes', () => {
  it("a known person's new phone is added to their Contact, and the ticked box binds to it", async () => {
    sim.controls.addForm({ pageId: '1410050', formId: '2410050' });
    const routeId = await connect(A, '1410050');
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { routeId },
        '2410050',
        'whatsapp_optin',
        { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
        clock.now(),
      ),
    );
    // first known by e-mail only
    sim.controls.addLead(
      lead('9410050', '2410050', {
        answers: [{ key: 'email', values: ['known.person@example.invalid'] }],
        consents: [],
      }),
    );
    await arrive(A, routeId, '9410050');
    await drain();
    // then a lead with the same e-mail and a new mobile, the box ticked
    sim.controls.addLead(
      lead('9410051', '2410050', {
        answers: [
          { key: 'email', values: ['known.person@example.invalid'] },
          { key: 'phone_number', values: ['+971500000550'] },
        ],
      }),
    );
    await arrive(A, routeId, '9410051');
    await drain();
    const byPhone = await contactsByPhone(A, '+971500000550');
    expect(byPhone).toHaveLength(1);
    const consents = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select(['channel'])
        .where('contact_id', '=', byPhone[0] as string)
        .execute(),
    );
    expect(consents).toEqual([{ channel: 'whatsapp' }]);
  });

  it('a vendor that keeps failing never sends the lead to the dead letters: after a few tries it waits an hour', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1410060', formId: '2410060' });
    s.controls.addLead(lead('9410060', '2410060'));
    s.controls.failAll('unavailable');
    const routeId = await connect(A, '1410060', s.channel);
    const id = await arrive(A, routeId, '9410060');
    for (let i = 0; i < 6; i += 1) {
      await drain();
      clock.advance(5 * 60_000); // past any quick retry
    }
    const [item] = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['state', 'not_before'])
        .where('kind', '=', INBOUND_PROCESS_KIND)
        .where('ref_id', '=', id)
        .execute(),
    );
    expect(item?.state).toBe('ready');
    expect((item?.not_before?.getTime() ?? 0) - clock.now().getTime()).toBeGreaterThan(30 * 60_000);
    // when Meta answers again, the lead is processed
    s.controls.failAll(null);
    clock.advance(NOT_CONNECTED_WAIT_MS);
    await drain();
    expect((await entry(A, id))?.processed).toBe(true);
  });
});

describe('the sweep and processing together (milestone review M2)', () => {
  it('a lead whose webhook was lost is swept, then becomes a Contact and an Inquiry', async () => {
    sim.controls.addForm({ pageId: '1410070', formId: '2410070' });
    const routeId = await connect(A, '1410070');
    sim.controls.addLead(
      lead('9410070', '2410070', {
        answers: [{ key: 'phone_number', values: ['+971500000570'] }],
        createdAt: new Date(clock.now().getTime() - 10 * 60_000),
      }),
    );
    // no webhook arrives: the hourly sweep (registered by the composed runtime) finds it
    await t.db.withTenant(A.tenantId, (tx) => scheduleSweep(tx, runtime.registry, clock, routeId, uuidv7()));
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000570');
    expect(contactId).toBeDefined();
    const [inq] = await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, contactId as string));
    expect(inq?.firstTouch).toMatchObject({ sourceCategory: 'meta_ads', formId: '2410070' });
  });
});

describe('no erasure key configured', () => {
  it('no erasure key: a clinic that erased somebody keeps the lead waiting, longer than its retries last, and says so every time; with the key it is one lead; another clinic goes on', async () => {
    sim.controls.addForm({ pageId: '1410090', formId: '2410090' });
    sim.controls.addForm({ pageId: '1410091', formId: '2410091' });
    const routeA = await connect(A, '1410090');
    const routeB = await connect(B, '1410091');
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        keys,
        { entityType: 'contact', recordId: uuidv7(), phones: ['+971500000530'] },
      ),
    );
    const [phoneA, phoneB] = ['+971500000531', '+919800000531'];
    sim.controls.addLead(
      lead('9410090', '2410090', { answers: [{ key: 'phone_number', values: [phoneA] }] }),
    );
    sim.controls.addLead(
      lead('9410091', '2410091', { answers: [{ key: 'phone_number', values: [phoneB] }] }),
    );
    const saved = runtime.inbound.leads as LeadWiring;
    const logs: string[] = [];
    runtime.inbound.leads = { ...saved, intake: createLeadIntake({ clock }) };
    runtime.inbound.logger = createLogger({
      clock,
      destination: { write: (l: string) => logs.push(l) > 0 } as never,
    });
    let id: string;
    try {
      id = await arrive(A, routeA, '9410090');
      await arrive(B, routeB, '9410091');
      await drain();
      // more rounds than the 10 failures that end an item
      for (let i = 0; i < 12; i++) {
        clock.advance(NOT_CONNECTED_WAIT_MS);
        await drain();
      }
      expect((await entry(A, id))?.processed).toBe(false);
      expect(await contactsByPhone(A, phoneA)).toEqual([]);
      expect(await contactsByPhone(B, phoneB)).toHaveLength(1);
      const [item] = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('platform.work_item')
          .select(['state', 'not_before', 'failures', 'attempt'])
          .where('ref_id', '=', id)
          .execute(),
      );
      expect(item).toMatchObject({ state: 'ready', failures: 0, attempt: 13 });
      expect(item?.not_before?.getTime()).toBe(clock.now().getTime() + NOT_CONNECTED_WAIT_MS);
      const said = logs.filter((l) => l.includes('inbound.held_without_erasure_key'));
      expect(said).toHaveLength(13);
      for (const l of said) expect(JSON.parse(l)).toMatchObject({ reason_code: 'fingerprint_key_missing' });
      expect(logs.join()).not.toContain(phoneA.slice(1));
    } finally {
      runtime.inbound.leads = saved;
      runtime.inbound.logger = undefined;
    }
    clock.advance(NOT_CONNECTED_WAIT_MS);
    await drain();
    expect((await entry(A, id))?.processed).toBe(true);
    const made = await contactsByPhone(A, phoneA);
    expect(made).toHaveLength(1);
    clock.advance(NOT_CONNECTED_WAIT_MS);
    await drain();
    const leads = await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, made[0] as string));
    expect(leads).toHaveLength(1);
  });
});
