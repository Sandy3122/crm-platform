// M16-01a: a lead from outside (a Meta form, a website form) publishes `inquiry.created`, so a "new lead" automation
// starts for it and the reports count it. Both processes are composed as in production; only Meta itself is played by
// the simulator, so the test fails when the composition root (or the intake) drops the bus. The public form route and
// `POST /v1/form-submissions` accept a submission through one function, used here for both. Synthetic data only.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { createInquiry } from '../src/modules/inquiry/index.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { catalogueId, createFieldDefinition } from '../src/platform/fields/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { acceptHostedSubmission } from '../src/platform/inbound/hosted-accept.ts';
import { connectRoute, createHostedForm, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createSimulatedLeadAds } from '../src/platform/leadads/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const clock = new TestClock('2026-12-23T09:00:00Z');
const catalogue = buildPermissionCatalogue();
const sim = createSimulatedLeadAds({ clock });
let t: TestDb;
let api: Runtime;
let worker: Runtime;
let A: Tenant;
let B: Tenant;
let adminA: Actor;
let adminB: Actor;
let formA: string;
let formB: string;
let pageA: string;
let interest: string;
let implants: string;
let whitening: string;
let anyLeadA: string;
let implantsOnlyA: string;
let anyLeadB: string;

const publish = async (tenant: Tenant, actor: Actor, name: string, conditions: object[] = []) => {
  const access = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) =>
    createAccess({ tx, catalogue, actor, clock });
  const { id } = await t.db.withTenant(tenant.tenantId, (tx) =>
    createDraft(tx, { access: access(tx), automation: api.automation }, clock, {
      name,
      triggerEvent: 'inquiry.created',
      definition: {
        steps: [
          ...conditions,
          { id: 'tell', type: 'action', action: 'notify_staff', params: { notice: 'new_enquiry' } },
        ] as never,
      },
    }),
  );
  await t.db.withTenant(tenant.tenantId, (tx) =>
    publishDraft(
      tx,
      { clock, access: access(tx), automation: api.automation, actor, correlationId: uuidv7() },
      id,
    ),
  );
  return id;
};

beforeAll(async () => {
  t = await createTestDb();
  api = composeRuntime(t.db, clock);
  worker = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv),
    db: t.db,
    clock,
    logger: createLogger({ clock }),
  });
  // Meta is the simulator; the intake stays the one the worker's composition root built
  const wired = worker.inbound.leads;
  if (!wired) throw new Error('the worker has no lead wiring');
  worker.inbound.leads = { ...wired, resolve: async () => sim.channel };
  A = await makeTenant(t.db, 'Leads A', 'AE');
  B = await makeTenant(t.db, 'Leads B', 'IN');
  const admin = async (tenant: Tenant, label: string): Promise<Actor> => {
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId: tenant.tenantId,
      email: `${label}@example.invalid`,
    });
    const a: Actor = { kind: 'membership', id: m.membershipId };
    await grantPermissions(t.db, tenant.tenantId, a, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
    ]);
    return a;
  };
  adminA = await admin(A, 'leads-a');
  adminB = await admin(B, 'leads-b');
  await t.db.withTenant(A.tenantId, async (tx) => {
    const def = await createFieldDefinition(
      tx,
      clock,
      catalogue,
      { actorType: 'membership', actorId: adminA.id, correlationId: uuidv7() },
      {
        entityType: 'inquiry',
        key: 'interest',
        label: 'Interest',
        type: 'choice',
        permission: null,
        filterable: true,
        options: [{ label: 'Implants' }, { label: 'Whitening' }],
      },
    );
    interest = catalogueId(def);
    implants = def.options.find((o) => o.label === 'Implants')?.id as string;
    whitening = def.options.find((o) => o.label === 'Whitening')?.id as string;
    formA = await createHostedForm(tx, {
      formKey: `site-${uuidv7()}`,
      allowedOrigins: ['https://business-a.example.com'],
    });
    await setFieldMapping(
      tx,
      { hostedFormId: formA },
      HOSTED_FORM_ID,
      'interest',
      { kind: 'inquiry_field', fieldKey: 'interest' },
      clock.now(),
    );
  });
  formB = await t.db.withTenant(B.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey: `site-${uuidv7()}`,
      allowedOrigins: ['https://business-b.example.com'],
    }),
  );
  sim.controls.addForm({ pageId: '1410900', formId: '2410900' });
  pageA = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1410900'));
  anyLeadA = await publish(A, adminA, 'any new lead');
  implantsOnlyA = await publish(A, adminA, 'implants only', [
    { id: 'is_implants', type: 'condition', kind: 'field', field: interest, op: 'eq', value: implants },
  ]);
  anyLeadB = await publish(B, adminB, 'any new lead');
}, 120_000);
afterAll(async () => t?.dispose());

const drain = async (pool: 'b' | 'd' = 'b') => {
  const workers = new WorkerPool(t.db, worker.registry, clock, { pool, workerId: 'm16-01a', concurrency: 2 });
  for (let i = 0; i < 80; i += 1) if ((await workers.runOnce()).length === 0) return;
  throw new Error('the queue did not empty');
};
/** one submission through the function both form routes call (the public form and `POST /v1/form-submissions`) */
const website = async (
  submissionId: string,
  phone: string,
  more: { key: string; values: string[] }[] = [],
  to: { tenant: Tenant; form: string } = { tenant: A, form: formA },
) => {
  const r = await t.db.withTenant(to.tenant.tenantId, (tx) =>
    acceptHostedSubmission(
      tx,
      { clock, registry: api.registry, correlationId: uuidv7() },
      {
        hostedFormId: to.form,
        submissionId,
        answers: [
          { key: 'full_name', values: ['Synthetic Person'] },
          { key: 'phone', values: [phone] },
          ...more,
        ],
        checkboxes: [],
      },
    ),
  );
  if (r.kind !== 'stored') throw new Error('the form does not identify the person');
  return r;
};
const meta = (leadId: string, source: 'webhook' | 'sweep') =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId: pageA,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      payload: { leadgen_id: leadId },
      source,
    });
    if (!e.duplicate) await enqueueInboxProcessing(tx, api.registry, clock, e.id, uuidv7());
  });
/** every lead of a phone, with its `inquiry.created` events and the runs of the two automations */
const leadsOf = (phone: string) =>
  t.db.withTenant(
    A.tenantId,
    async ({ db }) =>
      (
        await sql<{
          id: string;
          events: string[];
          any_runs: string;
          implants_told: string;
          implants_run: string | null;
        }>`
        select i.id,
          array(select e.origin from platform.business_event e
            where e.entity_id = i.id and e.type = 'inquiry.created') as events,
          (select count(*) from platform.workflow_run r
            where r.entity_id = i.id and r.workflow_id = ${anyLeadA}) as any_runs,
          (select count(*) from platform.workflow_run r
            join platform.workflow_run_step s on s.run_id = r.id
            where r.entity_id = i.id and r.workflow_id = ${implantsOnlyA} and s.step_id = 'tell') as implants_told,
          (select string_agg(r.state || ':' || coalesce(r.reason, ''), ',') from platform.workflow_run r
            where r.entity_id = i.id and r.workflow_id = ${implantsOnlyA}) as implants_run
        from inquiry.inquiry i
          join contact.contact_point_link l on l.contact_id = i.contact_id
          join contact.contact_point p on p.id = l.contact_point_id
        where p.value = ${phone}`.execute(db)
      ).rows,
  );
/** what the report by source says for this month */
const reported = async () => {
  clock.advance(5 * 60_000); // the recompute waits a moment, so that many leads cost one
  await drain('d');
  return t.db.withTenant(A.tenantId, async ({ db }) => {
    const r = await sql<{ dimension: string; n: string }>`
      select dimension, sum(("values"->'activity'->>'inquiries')::int) as n from platform.rollup
      where kind = 'funnel_source' and period = '2026-12-01' group by dimension`.execute(db);
    return Object.fromEntries(r.rows.map((x) => [x.dimension, Number(x.n)]));
  });
};

describe('a lead from outside starts "new lead" automations and counts in the reports', () => {
  it('a website lead: one event, one run, the mapped answer is readable at the first condition; sent twice, nothing twice', async () => {
    const send = () => website('sub-1000001', '+971500000901', [{ key: 'interest', values: ['Implants'] }]);
    await send();
    await send();
    await drain();
    const leads = await leadsOf('+971500000901');
    expect(leads).toHaveLength(1);
    // the condition held, so the action after it ran
    expect(leads[0]).toMatchObject({ events: ['integration'], any_runs: '1', implants_told: '1' });
    expect((await reported()).website).toBe(1);
  });

  it('a website lead with another answer, or none, stops at the condition', async () => {
    await website('sub-1000002', '+971500000902', [{ key: 'interest', values: ['Whitening'] }]);
    await website('sub-1000003', '+971500000903');
    await drain();
    expect(whitening).not.toBe(implants);
    for (const phone of ['+971500000902', '+971500000903']) {
      const [lead] = await leadsOf(phone);
      expect(lead).toMatchObject({ events: ['integration'], any_runs: '1', implants_told: '0' });
      expect(lead?.implants_run).toBe('exited:condition_false');
    }
    expect((await reported()).website).toBe(3);
  });

  it('a Meta lead: one event and one run, also when the hourly sweep brings the same lead again', async () => {
    sim.controls.addLead({
      leadId: '9410901',
      formId: '2410900',
      createdAt: new Date(clock.now().getTime() - 60_000),
      adId: '3410001',
      adsetId: '4410001',
      campaignId: '5410001',
      isOrganic: false,
      answers: [
        { key: 'full_name', values: ['Synthetic Person'] },
        { key: 'phone_number', values: ['+971500000904'] },
      ],
      consents: [],
    });
    await meta('9410901', 'webhook');
    await drain();
    await meta('9410901', 'sweep');
    await drain();
    const leads = await leadsOf('+971500000904');
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ events: ['integration'], any_runs: '1' });
    expect((await reported()).meta_ads).toBe(1);
  });

  it('after a restore in place: a Meta lead whose Lead is here but whose inbox entry is lost publishes nothing again', async () => {
    const root = await t.raw('postgres');
    const { rows } = await root.query("select id from inbound.inbox where vendor_event_id = '9410901'");
    expect(rows).toHaveLength(1);
    await root.query('delete from inbound.unmapped_answer where inbox_id = $1', [rows[0].id]);
    await root.query("delete from platform.work_item where ref_type = 'inbox_entry' and ref_id = $1", [
      rows[0].id,
    ]);
    await root.query('delete from inbound.inbox where id = $1', [rows[0].id]);
    await meta('9410901', 'sweep');
    await drain();
    const leads = await leadsOf('+971500000904');
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ events: ['integration'], any_runs: '1' });
  });

  it('the numbers came from the events: no rebuild of the reports ran', async () => {
    const root = await t.raw('postgres');
    const { rows } = await root.query(
      "select state from platform.work_item where tenant_id = $1 and kind = 'reporting.rollup_rebuild'",
      [A.tenantId],
    );
    expect(rows).toEqual([]);
  });

  it('a Lead written by a restore, a move, an import or a changed setting publishes nothing and starts nothing', async () => {
    const [known] = await leadsOf('+971500000901');
    const made = await t.db.withTenant(A.tenantId, async (tx) => {
      const from = await tx.db
        .selectFrom('inquiry.inquiry')
        .select(['contact_id', 'location_id'])
        .where('id', '=', known?.id as string)
        .executeTakeFirstOrThrow();
      const ids: string[] = [];
      for (const origin of ['restore', 'migration', 'import', 'parameter_change'] as const) {
        const inquiry = await createInquiry(
          {
            tx,
            clock,
            registry: worker.registry,
            actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
            origin,
            bus: worker.bus,
          },
          { contactId: from.contact_id, locationId: from.location_id, sourceCategory: 'website' },
        );
        ids.push(inquiry.id);
      }
      return ids;
    });
    await drain();
    const mine = (await leadsOf('+971500000901')).filter((l) => made.includes(l.id));
    expect(mine).toHaveLength(4);
    for (const l of mine) expect(l).toMatchObject({ events: [], any_runs: '0', implants_run: null });
  });

  it('isolation: a lead starts the automation of its own business only', async () => {
    const runs = (tenant: Tenant) =>
      t.db.withTenant(tenant.tenantId, ({ db }) =>
        db.selectFrom('platform.workflow_run').select(['id', 'workflow_id']).orderBy('id').execute(),
      );
    const before = await runs(A);
    expect(before.length).toBeGreaterThan(0);
    expect(await runs(B)).toEqual([]); // none of the leads of A reached B
    await website('sub-1000001', '+971500000901', [], { tenant: B, form: formB });
    await drain();
    expect((await runs(B)).map((x) => x.workflow_id)).toEqual([anyLeadB]);
    expect(await runs(A)).toEqual(before);
  });
});
