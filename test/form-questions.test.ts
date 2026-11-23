// M5-05: a connected Page's lead-form questions are read from Meta after each hourly sweep, so a new question appears
// for mapping before any lead answers it, and the admin is told once. On real PostgreSQL with the Meta simulator.
//
// Criteria:
//   * a successful sweep asks for the Page's questions; the read records every question of the active forms;
//   * a new question that no map covers and that is not a standard field is said once (route id and a count);
//     standard fields (name, phone, e-mail) and mapped fields are not; a second read of the same questions says nothing;
//   * mapping is keyed by the field key, never the label: a renamed label is recorded, the field stays mapped and a
//     lead's answer still follows the map (the M5-05 criterion "a renamed label keeps its mapping");
//   * a Page with no access, or a disconnected route, records nothing and never reaches the dead letters;
//   * over HTTP: `GET /v1/integrations/lead-ads/routes/{id}/questions` lists the questions with `mapped` and
//     `standard`; the unmapped list shows a question's label; tenant B gets the same 404 as an unknown id and sees
//     none of A's questions.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { registerFormSettingsRoutes } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  listFormQuestions,
  loadFormMap,
  recordUnmapped,
  setFieldMapping,
} from '../src/platform/inbound/form-map-store.ts';
import { applyFormMap } from '../src/platform/inbound/form-mapping.ts';
import { connectRoute, disconnectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { scheduleSweep } from '../src/platform/inbound/sweep.ts';
import {
  createSimulatedLeadAds,
  enqueueQuestionRead,
  type FormQuestion,
  type LeadAdsChannel,
  LeadAdsError,
  READ_FORM_QUESTIONS_KIND,
  registerLeadSweep,
} from '../src/platform/leadads/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2026-11-23T11:00:00Z');
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let registry: WorkRegistry;
let pool: WorkerPool;
let A: Tenant;
let B: Tenant;
let viewerA: string;
let viewerB: string;
const sim = createSimulatedLeadAds({ clock });
const channels = new Map<string, LeadAdsChannel>();
const said: { tenantId: string; routeId: string; count: number }[] = [];

const Q = (key: string, label: string, type = 'CUSTOM'): FormQuestion => ({ key, label, type });
let seq = 0;
async function caller(tenantId: string, perms: string[]) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `questions-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  A = await makeTenant(t.db, 'Questions Clinic A', 'AE');
  B = await makeTenant(t.db, 'Questions Clinic B', 'IN');
  // the sweep and the question reader only, with a spy alert (no lead is listed, so no processing item is made)
  registry = new WorkRegistry();
  registerLeadSweep(registry, {
    clock,
    resolve: async (r) => {
      const c = channels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
    questionAlert: { unmapped: (info) => said.push(info) },
  });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm5-q', concurrency: 1 });
  const runtime = composeRuntime(t.db, clock);
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: { uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    configure: (s) => registerFormSettingsRoutes(s.app, s.pipeline, { clock }),
  });
  viewerA = await caller(A.tenantId, ['integrations.view']);
  viewerB = await caller(B.tenantId, ['integrations.view']);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
const connect = async (tenant: Tenant, page: string, channel?: LeadAdsChannel) => {
  const routeId = await t.db.withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
  if (channel) channels.set(`${tenant.tenantId}:${routeId}`, channel);
  return routeId;
};
const sweep = async (tenant: Tenant, routeId: string) => {
  await t.db.withTenant(tenant.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
  await drain();
};
/** a later read (the next sweep would ask for it; the sweep itself is already scheduled an hour on) */
const reread = async (tenant: Tenant, routeId: string) => {
  await t.db.withTenant(tenant.tenantId, (tx) => enqueueQuestionRead(tx, registry, clock, routeId, uuidv7()));
  await drain();
};
const questions = (tenant: Tenant, routeId: string) =>
  t.db.withTenant(tenant.tenantId, (tx) => listFormQuestions(tx, routeId));
const readItems = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'last_error_code'])
      .where('kind', '=', READ_FORM_QUESTIONS_KIND)
      .execute(),
  );
const get = (cookie: string, path: string) =>
  capture(`${api.base}${path}`, { method: 'GET', ...withSession(cookie, {}) });

let routeA: string;

describe('reading a Page form questions', () => {
  it('a sweep asks for the questions; every question of the active forms is recorded', async () => {
    sim.controls.addForm({
      pageId: '1430001',
      formId: '2430001',
      questions: [
        Q('full_name', 'Full name', 'FULL_NAME'),
        Q('phone_number', 'Phone number', 'PHONE'),
        Q('best_time', 'Best time to call'),
        Q('which_clinic', 'Which clinic?'),
      ],
    });
    // an archived form is not read
    sim.controls.addForm({
      pageId: '1430001',
      formId: '2430002',
      status: 'archived',
      questions: [Q('old_question', 'Old')],
    });
    routeA = await connect(A, '1430001', sim.channel);
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(tx, { routeId: routeA }, '2430001', 'which_clinic', { kind: 'ignore' }, clock.now()),
    );
    await sweep(A, routeA);
    const qs = await questions(A, routeA);
    expect(qs.map((q) => [q.fieldKey, q.mapped, q.standard])).toEqual([
      ['best_time', false, false],
      ['full_name', false, true],
      ['phone_number', false, true],
      ['which_clinic', true, false],
    ]);
    expect(qs.every((q) => q.formId === '2430001')).toBe(true);
  });

  it('says once that one new question is unmapped (not the standard or mapped ones); a second read says nothing', async () => {
    expect(said).toEqual([{ tenantId: A.tenantId, routeId: routeA, count: 1 }]);
    await reread(A, routeA);
    expect(said).toHaveLength(1);
  });

  it('a renamed label keeps its mapping: the label is recorded, the key still maps the answer', async () => {
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(tx, { routeId: routeA }, '2430001', 'best_time', { kind: 'ignore' }, clock.now()),
    );
    sim.controls.addForm({
      pageId: '1430001',
      formId: '2430001',
      questions: [
        Q('full_name', 'Full name', 'FULL_NAME'),
        Q('phone_number', 'Phone number', 'PHONE'),
        Q('best_time', 'When should we call you?'),
        Q('which_clinic', 'Which clinic?'),
      ],
    });
    await reread(A, routeA);
    const best = (await questions(A, routeA)).find((q) => q.fieldKey === 'best_time');
    expect(best).toMatchObject({ label: 'When should we call you?', mapped: true });
    expect(said).toHaveLength(1);
    // the lead's answer follows the map by its key, whatever the question is now called
    const map = await t.db.withTenant(A.tenantId, (tx) =>
      loadFormMap(tx, { routeId: routeA }, '2430001', null),
    );
    const out = applyFormMap(
      [
        { key: 'phone_number', values: ['+971500000631'] },
        { key: 'best_time', values: ['After 5'] },
      ],
      [],
      map,
    );
    expect(out.unmapped.map((u) => u.fieldKey)).not.toContain('best_time');
  });

  it('a question added later is said and listed before any lead answers it', async () => {
    sim.controls.addForm({
      pageId: '1430001',
      formId: '2430001',
      questions: [
        Q('full_name', 'Full name', 'FULL_NAME'),
        Q('phone_number', 'Phone number', 'PHONE'),
        Q('best_time', 'When should we call you?'),
        Q('which_clinic', 'Which clinic?'),
        Q('whatsapp_updates', 'Send me offers on WhatsApp'),
      ],
    });
    await reread(A, routeA);
    expect(said.at(-1)).toEqual({ tenantId: A.tenantId, routeId: routeA, count: 1 });
    expect((await questions(A, routeA)).find((q) => q.fieldKey === 'whatsapp_updates')).toMatchObject({
      label: 'Send me offers on WhatsApp',
      mapped: false,
      standard: false,
    });
  });

  it('a Page with no access records nothing and never reaches the dead letters', async () => {
    sim.controls.addForm({ pageId: '1430002', formId: '2430003', questions: [Q('note', 'Note')] });
    const silent = await connect(A, '1430002'); // no channel: the resolver answers auth_failed
    const before = said.length;
    await sweep(A, silent);
    expect(await questions(A, silent)).toEqual([]);
    expect(said).toHaveLength(before);
    expect((await readItems(A)).some((i) => i.state === 'dead')).toBe(false);
  });

  it('a route disconnected before the read records nothing', async () => {
    sim.controls.addForm({ pageId: '1430003', formId: '2430004', questions: [Q('note', 'Note')] });
    const gone = await connect(A, '1430003', sim.channel);
    await t.db.withTenant(A.tenantId, (tx) => enqueueQuestionRead(tx, registry, clock, gone, uuidv7()));
    await t.db.withConnector(A.tenantId, (tx) => disconnectRoute(tx, gone, clock));
    await drain();
    expect(await questions(A, gone)).toEqual([]);
    expect((await readItems(A)).some((i) => i.state === 'dead')).toBe(false);
  });
});

describe('over HTTP', () => {
  it('lists the questions with mapped and standard, labels and keys only', async () => {
    const r = await get(viewerA, `/v1/integrations/lead-ads/routes/${routeA}/questions`);
    expect(r.status, r.body).toBe(200);
    const body: Json = JSON.parse(r.body);
    expect(body.data.find((q: Json) => q.field_key === 'whatsapp_updates')).toEqual({
      form_id: '2430001',
      field_key: 'whatsapp_updates',
      label: 'Send me offers on WhatsApp',
      type: 'CUSTOM',
      mapped: false,
      standard: false,
      first_seen: expect.any(String),
      last_seen: expect.any(String),
    });
  });

  it('the unmapped list shows the label of an answered question', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      const e = await storeInboxEntry(tx, {
        routeId: routeA,
        system: 'meta_leadgen',
        vendorEventId: '9430001',
        eventType: 'leadgen',
        payload: { leadgen_id: '9430001' },
      });
      await recordUnmapped(tx, {
        source: { routeId: routeA },
        formId: '2430001',
        inboxId: e.id,
        contactId: null,
        unmapped: [{ fieldKey: 'whatsapp_updates', values: [], reason: 'no_mapping' }],
      });
    });
    const r = await get(viewerA, `/v1/integrations/lead-ads/routes/${routeA}/unmapped-answers`);
    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body).data).toContainEqual(
      expect.objectContaining({
        field_key: 'whatsapp_updates',
        label: 'Send me offers on WhatsApp',
        count: 1,
      }),
    );
  });

  it("tenant B gets the same 404 for A's route as for an unknown id, and sees none of A's questions", async () => {
    const theirs = await get(viewerB, `/v1/integrations/lead-ads/routes/${routeA}/questions`);
    const unknown = await get(viewerB, `/v1/integrations/lead-ads/routes/${uuidv7()}/questions`);
    expect(theirs.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(theirs.body).toBe(unknown.body);
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        tx.db.selectFrom('inbound.form_question').selectAll().execute(),
      ),
    ).toEqual([]);
  });
});
