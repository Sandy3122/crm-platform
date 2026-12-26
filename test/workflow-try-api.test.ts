// M16-08e, "Try it" (server part): `POST /v1/workflows/{id}/try` says, for one lead the person may see, which Setups of an
// automation fit it, without running anything. Written from the approved outline (.local/m16-plans/m16-08e-try-outline.md,
// section 7) and the two changes the coordinator added (a Contact's tags are judged when the person has `contacts.view` in that
// Contact's Location; a visit (the Contact's BOOKINGS) only with `bookings.view` for the whole business; otherwise `not_shown`), not from the code.
// Real PostgreSQL 18, the real routes, the real engine run by the real worker. Synthetic data only; time from the TestClock.
//   1  works: Setup 1 "Google" fits a Google lead, Setup 2 "Facebook" does not, with the condition's id, position and a code;
//      the answer holds no value of the lead and no Setup title
//   2  WRITES NOTHING: every tenant table keeps its row count, the lead and the automation keep every byte
//   3  SAME AS THE ENGINE: one table of Setups (custom field eq / neq / contains / in / is_empty / is_set, the lead facts, office
//      hours open and closed, Contact tag, visit, an archived field, an unknown operator, a row that is no condition, the three
//      modes, blocked ones); the try's result and code for each Setup and condition equal what the real worker then records
//      for the same lead (two leads, so both answers occur)
//   4  isolation: another business's lead and automation, a lead at a Location the person may not see, a held lead (also for a
//      holder, with no audit row), an erased lead and an erased Contact all answer the same 404 as an unknown id; a merged lead
//      answers as it is now
//   5  rights: no `workflows.manage` 403, a service client 403, a field the person may not read `not_shown`, the Contact's tags
//      `not_shown` without `contacts.view` in the Contact's Location, a visit only with `bookings.view` for the whole business
//   6  a booking-start automation 400 `not_supported`, an unsaved definition is tried, an invalid one is 400 with the errors of a
//      save, `published` uses the live version, none published 400, the 21st try in a minute 429, a start filter `not_judged`
//
// NAMES THE TESTS ASSUME (one place each, a different name is a one-line change): the body `{ entity_id, version, definition }`,
// the answer fields of the outline (`setups[].result|reason|conditions[]|steps[]`, `not_checked`, `start_filter`, `judged_at`),
// the codes `condition_true` / `setup_condition_false` / `setup_not_matched` as the engine's own history codes (a try says the
// same words as the history), `bookings`-free lead facts, and that `limiter` is the dependency name of the route.
// Not covered: the screen, the wording of anything, a lead of another record type, a try of an automation the person may not
// read at all (`workflows.view` is not asked by the outline).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { confirmMerge, createContact, proposeMerge } from '../src/modules/contact/index.ts';
import { createInquiry, registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { archiveFieldDefinition, catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import { treats } from '../src/platform/relationship/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  grantTreatingPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { testKeys } from './support/identity.ts';
import { type Json, type Lab, startLab, type World, world } from './support/workflow-lead.ts';

const DAY = 86_400_000;
const catalogue = buildPermissionCatalogue();
const keys = testKeys();
const TRIGGER = 'inquiry.created';
const NOT_CHECKED = [
  'messages_checked_when_it_runs',
  'changes_by_earlier_setups',
  'already_running',
  'step_guards',
];

let lab: Lab;
let api: ApiHarness;
beforeAll(async () => {
  // a Monday, 11:00 UTC
  lab = await startLab('2026-12-14T11:00:00Z');
  api = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: catalogue,
    configure: (server) => {
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        automation: lab.api.automation,
        identityKeys: keys,
        limiter: server.limiter,
      } as never);
      // the visit route is the oracle of "who may see this lead's visit" (the outline's one rule for who sees a lead)
      registerInquiryRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        permissions: catalogue,
        bus: lab.api.bus,
        reporting: lab.api.reporting,
      });
    },
  });
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

// ---- people and requests -----------------------------------------------------------------------------------------------------
/** what a person who tries holds: the right to build, and to see leads */
const TRIES = ['workflows.view', 'workflows.manage', 'inquiries.view', 'locations.view'];
/** a person of this business: tenant-wide permissions, and more at one Location each (`scoped`) */
async function person(w: World, perms: string[], scoped: [string[], string][] = []): Promise<string> {
  const m = await w.member([]);
  for (const [p, loc] of scoped) await grantPermissions(lab.t.db, w.tenant.tenantId, m, p, loc);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), perms);
}
interface Answer {
  status: number;
  body: Json;
  text: string;
  headers: Headers;
}
async function send(
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  bearer?: string,
): Promise<Answer> {
  const res = await fetch(`${api.base}${path}`, {
    method,
    ...(bearer
      ? { headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } }
      : withSession(cookie, {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          // NO Idempotency-Key on a try (it changes nothing); the routes that save do take one
          ...(method === 'GET' || path.endsWith('/try') ? {} : { 'idempotency-key': uuidv7() }),
        })),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? {} : (JSON.parse(text) as Json),
    text,
    headers: res.headers,
  };
}
const tryIt = (cookie: string, workflowId: string, body: Json) =>
  send(cookie, 'POST', `/v1/workflows/${workflowId}/try`, body);
/** the refusal as a person sees it: the status and the fields that are the same for every 404 */
const refusalOf = (a: Answer) => ({
  status: a.status,
  code: a.body.code,
  title: a.body.title,
  errors: a.body.errors ?? null,
});

// ---- definitions -------------------------------------------------------------------------------------------------------------
const wait = (id: string): Json => ({ id, type: 'wait', durationMs: 30 * DAY });
const setup = (
  id: string,
  mode: string,
  conditions: Json[],
  steps: Json[] = [wait(`w_${id}`)],
  title = '',
): Json => ({
  id,
  title,
  mode,
  conditions,
  steps,
});
const fieldC = (id: string, field: string, op: string, o: Json = {}): Json => ({
  id,
  type: 'condition',
  kind: 'field',
  field,
  op,
  ...o,
});
const factC = (id: string, fact: string, op: string, o: Json = {}): Json => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact,
  op,
  ...o,
});
const hoursC = (id: string, when: 'open' | 'closed'): Json => ({
  id,
  type: 'condition',
  kind: 'business_hours',
  when,
});
const tagC = (id: string, tag: string, has: boolean): Json => ({
  id,
  type: 'condition',
  kind: 'contact_tag',
  tag,
  has,
});
const visitC = (id: string, is: 'present' | 'absent'): Json => ({
  id,
  type: 'condition',
  kind: 'visit',
  test: 'upcoming_booking',
  is,
});
const daysC = (id: string, op: 'gte' | 'lt', days: number): Json => ({
  id,
  type: 'condition',
  kind: 'visit',
  test: 'days_since_attended',
  op,
  days,
});
const definitionOf = (...setups: Json[]): Json => ({ setups });

// ---- a business with its leads -------------------------------------------------------------------------------------------------
async function business(label: string) {
  const w = await world(lab, label);
  await w.newField('seg');
  const builder = await w.member([
    'workflows.manage',
    'workflows.publish',
    'workflows.view',
    'tasks.manage',
    'inquiries.manage',
    'inquiries.view',
    'contacts.view',
    'locations.view',
  ]);
  return { w, builder, cookie: await person(w, TRIES) };
}
interface Lead {
  id: string;
  contactId: string;
}
async function lead(
  w: World,
  o: {
    category?: 'google_ads' | 'meta_ads' | 'website';
    locationId?: string;
    contactLocationId?: string;
    name?: string;
  } = {},
): Promise<Lead> {
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: o.name ?? `Hesperia Quillfeather-Moreau ${++w.seq}`,
      locationId: o.contactLocationId ?? o.locationId ?? w.loc1,
    });
    const i = await createInquiry(w.ctx(tx), {
      contactId: c.id,
      locationId: o.locationId ?? w.loc1,
      ...(o.category ? { sourceCategory: o.category } : {}),
    } as never);
    return { id: i.id, contactId: c.id };
  });
}
/** a published automation with one trivial Setup; `plant` then stores the real definition below the application (both rows) */
async function automation(
  w: World,
  builder: Awaited<ReturnType<World['member']>>,
  definition: Json,
  trigger = TRIGGER,
): Promise<string> {
  const id = await w.publish(builder, definition as never, { trigger });
  return id;
}

/** an upcoming visit of this Contact, made through the real command */
async function bookFor(
  w: World,
  contactId: string,
  locationId: string,
  doctorMembershipId?: string,
): Promise<void> {
  const sched = await w.member(['contacts.view', 'contacts.manage', 'locations.view', 'scheduling.overbook']);
  const [service, resource] = await w.t.db.withTenant(w.tenant.tenantId, async (tx) => [
    (
      await tx.db
        .insertInto('platform.booking_service')
        .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30, group_capacity: 6 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id,
    (
      await tx.db
        .insertInto('platform.bookable_resource')
        .values({
          location_id: locationId,
          name: 'Chair',
          ...(doctorMembershipId ? { membership_id: doctorMembershipId } : {}),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id,
  ]);
  const startsAt = new Date(lab.clock.now().getTime() + 3 * DAY);
  startsAt.setUTCMinutes(0, 0, 0);
  await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    createBooking(
      tx,
      {
        clock: lab.clock,
        access: createAccess({ tx, catalogue, actor: sched, clock: lab.clock }),
        events: { bus: lab.api.bus, origin: 'user', correlationId: uuidv7() },
      },
      {
        locationId,
        serviceId: service as string,
        startsAt,
        resourceIds: [resource as string],
        contactIds: [contactId],
      },
    ),
  );
}

// ---- what a try must not change ---------------------------------------------------------------------------------------------
/** the row count of every table that has a tenant id, for this business (the owner role reads past row level security) */
async function counts(w: World): Promise<Record<string, number>> {
  const tables = (
    await w.root.query(
      `select c.table_schema as s, c.table_name as t
         from information_schema.columns c join information_schema.tables t
           on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
        where c.column_name = 'tenant_id' and c.table_schema not in ('pg_catalog', 'information_schema')
        order by 1, 2`,
    )
  ).rows as { s: string; t: string }[];
  const out: Record<string, number> = {};
  for (const { s, t } of tables)
    out[`${s}.${t}`] = (
      await w.root.query(`select count(*)::int as n from "${s}"."${t}" where tenant_id = $1`, [
        w.tenant.tenantId,
      ])
    ).rows[0].n;
  return out;
}
const snapshotOf = async (w: World, leadId: string, workflowId: string) => ({
  lead: (await w.root.query('select to_jsonb(i) as r from inquiry.inquiry i where id = $1', [leadId])).rows[0]
    .r,
  workflow: (
    await w.root.query('select to_jsonb(x) as r from platform.workflow x where id = $1', [workflowId])
  ).rows[0].r,
  versions: (
    await w.root.query('select count(*)::int as n from platform.workflow_version where workflow_id = $1', [
      workflowId,
    ])
  ).rows[0].n,
});

// ================================================================================================================================
describe('what a try answers', () => {
  it('Setup 1 "Google" fits a Google lead, Setup 2 "Facebook" does not: ids, positions and codes only, no value of the lead, no title', async () => {
    const { w, builder, cookie } = await business('works');
    const L = await lead(w, { category: 'google_ads', name: 'Zephyrine Marker-Ladislaw' });
    await w.write(L.id, [[w.field('seg'), 'ValueMarker-Quince']]);
    const wf = await automation(
      w,
      builder,
      definitionOf(
        setup(
          'setup_1',
          'all',
          [factC('c_google', 'inquiry.source_category', 'eq', { value: 'google_ads' })],
          [wait('w1')],
          'TitleMarker-Google',
        ),
        setup(
          'setup_a1b2c3d4e5f6',
          'all',
          [factC('c_facebook', 'inquiry.source_category', 'eq', { value: 'meta_ads' })],
          [wait('w2')],
          'TitleMarker-Facebook',
        ),
      ),
    );
    const a = await tryIt(cookie, wf, { entity_id: L.id });
    expect(a.status, a.text).toBe(200);
    expect(a.headers.get('cache-control')).toBe('no-store');
    expect(a.body.trigger_event).toBe(TRIGGER);
    expect(a.body.judged_at, 'the platform clock').toBe(lab.clock.now().toISOString());
    expect(a.body.not_checked).toEqual(NOT_CHECKED);
    expect(a.body.start_filter ?? null).toBeNull();
    const [s1, s2] = a.body.setups as Json[];
    expect(s1).toMatchObject({ setup_id: 'setup_1', result: 'match' });
    expect(s2).toMatchObject({ setup_id: 'setup_a1b2c3d4e5f6', result: 'no_match' });
    // the Setup's own position and its condition's id, position and code
    const positions = (a.body.setups as { position: number }[]).map((s) => s.position);
    expect([0, 1]).toContain(positions[0]);
    expect(positions[1]).toBe((positions[0] as number) + 1);
    expect(((s1 as Json).conditions as Json[])[0]).toMatchObject({
      condition_id: 'c_google',
      result: 'true',
      reason: 'condition_true',
    });
    expect(((s2 as Json).conditions as Json[])[0]).toMatchObject({
      condition_id: 'c_facebook',
      result: 'false',
      reason: 'setup_condition_false',
    });
    expect(typeof (((s2 as Json).conditions as Json[])[0] as Json).position).toBe('number');
    expect(s2?.reason, 'a Setup that does not fit is named as the history names it').toBe(
      'setup_not_matched',
    );
    // steps only for the Setup that fits
    expect(s1?.steps).toEqual([{ step_id: 'w1', type: 'wait', action: null }]);
    expect(s2?.steps ?? []).toEqual([]);
    // the lead's values and the Setup titles are not in the answer
    for (const secret of [
      'Zephyrine',
      'Ladislaw',
      'ValueMarker',
      'Quince',
      'TitleMarker',
      'google_ads',
      'meta_ads',
    ])
      expect(a.text, `"${secret}" is not in the answer`).not.toContain(secret);
  });
});

// ================================================================================================================================
describe('a try writes nothing at all', () => {
  it('a matching Setup with a task, a notice and a "set a field" step: every table keeps its rows, the lead and the automation keep every byte', async () => {
    const { w, builder, cookie } = await business('writes nothing');
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [], [wait('w0')])));
    const L = await lead(w, { category: 'google_ads' });
    // the steps of a Setup that fits: stored below the application, so no publish rule decides what a try may see
    await w.plant(
      wf,
      definitionOf(
        setup(
          'setup_1',
          'all',
          [factC('c1', 'inquiry.source_category', 'eq', { value: 'google_ads' })],
          [
            { id: 'make_task', type: 'action', action: 'create_task', params: { type_code: 'welcome_call' } },
            { id: 'tell', type: 'action', action: 'notify_staff', params: { notice: 'try_probe' } },
            {
              id: 'fill',
              type: 'action',
              action: 'change_field',
              params: { field: catalogueId(w.field('seg')), from: 'value', value: 'written-by-a-run' },
            },
            wait('w1'),
          ],
        ),
      ),
    );
    const before = { rows: await counts(w), ...(await snapshotOf(w, L.id, wf)) };
    const a = await tryIt(cookie, wf, { entity_id: L.id, version: 'published' });
    expect(a.status, a.text).toBe(200);
    expect((a.body.setups as Json[])[0]).toMatchObject({ result: 'match' });
    expect((a.body.setups as { steps: { step_id: string }[] }[])[0]?.steps.map((s) => s.step_id)).toEqual([
      'make_task',
      'tell',
      'fill',
      'w1',
    ]);
    const after = { rows: await counts(w), ...(await snapshotOf(w, L.id, wf)) };
    // control: the counts really see a run's writes (the worker takes the lead's own event and the table changes)
    expect(after.rows, 'a try changes no table').toEqual(before.rows);
    expect(after.lead, 'the lead, version included, is as it was').toEqual(before.lead);
    expect(after.workflow).toEqual(before.workflow);
    expect(after.versions).toBe(before.versions);
    expect(Object.keys(before.rows).length, 'many tables were counted').toBeGreaterThan(50);
    await w.drain();
    const ran = await counts(w);
    expect(ran['platform.workflow_run'], 'control: the real run does write').toBeGreaterThan(
      before.rows['platform.workflow_run'] as number,
    );
    expect(ran['platform.workflow_run_step']).toBeGreaterThan(
      before.rows['platform.workflow_run_step'] as number,
    );
    // several tries in a row change nothing either
    const mid = await counts(w);
    for (let i = 0; i < 3; i++) expect((await tryIt(cookie, wf, { entity_id: L.id })).status).toBe(200);
    expect(await counts(w)).toEqual(mid);
  });
});

// ================================================================================================================================
describe('the same answer as the engine, for the same lead, in one table', () => {
  it('every Setup and condition: the try says what the real worker then records', async () => {
    const { w, builder } = await business('engine table');
    // the person who tries sees the Contact's tags (`contacts.view`) and its bookings (`bookings.view`, whole business): the rights
    // are proved in their own test below
    const cookie = await person(w, [...TRIES, 'contacts.view', 'bookings.view']);
    // the automation is live BEFORE the leads are made, so their events start its runs
    const wf = await automation(
      w,
      builder,
      definitionOf(setup('placeholder', 'none', [], [wait('w_placeholder')])),
    );
    // two Locations: the first open all day (UTC), the second with no opening hours
    const base = (
      await w.root.query(
        'select settings, pack_code, pack_version from platform.location_locale where location_id = $1',
        [w.loc1],
      )
    ).rows[0];
    const hours = async (loc: string, list: unknown[]) => {
      await w.root.query("update platform.location set time_zone = 'UTC' where id = $1", [loc]);
      await w.root.query('delete from platform.location_locale where location_id = $1', [loc]);
      await w.root.query(
        `insert into platform.location_locale (tenant_id, location_id, pack_code, pack_version, settings, updated_at)
         values ($1, $2, $3, $4, jsonb_set(jsonb_set($5::jsonb, '{businessHours}', $6::jsonb), '{holidays}', '[]'::jsonb), $7)`,
        [
          w.tenant.tenantId,
          loc,
          base.pack_code,
          base.pack_version,
          JSON.stringify(base.settings),
          JSON.stringify(list),
          lab.clock.now(),
        ],
      );
    };
    await hours(
      w.loc1,
      [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '23:59' })),
    );
    await hours(w.loc2, []);
    // the leads: L1 Google at the open Location, L2 Facebook at the closed one
    const L1 = await lead(w, { category: 'google_ads', locationId: w.loc1 });
    const L2 = await lead(w, { category: 'meta_ads', locationId: w.loc2 });
    await w.write(L1.id, [[w.field('seg'), 'alpha beta']]);
    // a tag on L1's Contact, a retired tag, an upcoming visit for L1's Contact
    const tag = async (code: string, retired = false) =>
      (
        await w.root.query(
          'insert into contact.tag_definition (tenant_id, code, label, retired) values ($1, $2, $2, $3) returning id',
          [w.tenant.tenantId, code, retired],
        )
      ).rows[0].id as string;
    const T1 = await tag('try_tag');
    const T2 = await tag('try_retired', true);
    await w.root.query(
      "insert into contact.contact_tag (tenant_id, contact_id, tag_id, added_at, added_by_origin) values ($1, $2, $3, $4, 'user')",
      [w.tenant.tenantId, L1.contactId, T1, lab.clock.now()],
    );
    await bookFor(w, L1.contactId, w.loc1);
    const seg = catalogueId(w.field('seg'));
    const note = catalogueId(w.field('note_b'));
    const gone = await w.newField('gone_soon');
    await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        lab.clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        gone.id,
      ),
    );
    const stage = (await w.row(L1.id)).stage_id;
    const otherStage = [...w.stages.values()].find((s) => s !== stage) as string;
    const cases: [string, string, Json[]][] = [
      ['f_eq', 'all', [fieldC('f_eq_1', seg, 'eq', { value: 'alpha beta' })]],
      ['f_eq_no', 'all', [fieldC('f_eq_no_1', seg, 'eq', { value: 'zzz' })]],
      ['f_neq', 'all', [fieldC('f_neq_1', seg, 'neq', { value: 'zzz' })]],
      ['f_contains', 'all', [fieldC('f_contains_1', seg, 'contains', { value: 'pha' })]],
      ['f_contains_no', 'all', [fieldC('f_contains_no_1', seg, 'contains', { value: 'omega' })]],
      ['f_in', 'all', [fieldC('f_in_1', seg, 'in', { values: ['alpha beta', 'x'] })]],
      ['f_in_no', 'all', [fieldC('f_in_no_1', seg, 'in', { values: ['x', 'y'] })]],
      ['f_is_empty', 'all', [fieldC('f_is_empty_1', note, 'is_empty')]],
      ['f_is_set', 'all', [fieldC('f_is_set_1', note, 'is_set')]],
      ['f_seg_is_set', 'all', [fieldC('f_seg_is_set_1', seg, 'is_set')]],
      ['k_stage', 'all', [factC('k_stage_1', 'inquiry.stage', 'eq', { value: stage })]],
      ['k_stage_no', 'all', [factC('k_stage_no_1', 'inquiry.stage', 'eq', { value: otherStage })]],
      [
        'k_source_cat',
        'all',
        [factC('k_source_cat_1', 'inquiry.source_category', 'eq', { value: 'google_ads' })],
      ],
      [
        'k_source_cat_in',
        'all',
        [factC('k_source_cat_in_1', 'inquiry.source_category', 'in', { values: ['meta_ads', 'website'] })],
      ],
      ['k_source_empty', 'all', [factC('k_source_empty_1', 'inquiry.source', 'is_empty')]],
      ['k_kind_new', 'all', [factC('k_kind_new_1', 'inquiry.customer_kind', 'eq', { value: 'new' })]],
      [
        'k_kind_existing',
        'all',
        [factC('k_kind_existing_1', 'inquiry.customer_kind', 'eq', { value: 'existing' })],
      ],
      ['k_repeated', 'all', [factC('k_repeated_1', 'inquiry.repeated', 'eq', { value: true })]],
      ['h_open', 'all', [hoursC('h_open_1', 'open')]],
      ['h_closed', 'all', [hoursC('h_closed_1', 'closed')]],
      ['t_has', 'all', [tagC('t_has_1', T1, true)]],
      ['t_has_not', 'all', [tagC('t_has_not_1', T1, false)]],
      ['t_retired', 'all', [tagC('t_retired_1', T2, true)]],
      ['t_unknown', 'all', [tagC('t_unknown_1', uuidv7(), true)]],
      ['v_present', 'all', [visitC('v_present_1', 'present')]],
      ['v_absent', 'all', [visitC('v_absent_1', 'absent')]],
      ['v_days', 'all', [daysC('v_days_1', 'gte', 1)]],
      ['b_archived', 'all', [fieldC('b_archived_1', catalogueId(gone), 'is_set')]],
      ['b_operator', 'all', [factC('b_operator_1', 'inquiry.stage', 'between', { value: stage })]],
      ['b_not_condition', 'all', [{ id: 'b_not_condition_1', type: 'wait', durationMs: 1 }]],
      ['m_all', 'all', [fieldC('m_all_1', seg, 'is_set'), fieldC('m_all_2', note, 'is_set')]],
      ['m_any', 'any', [fieldC('m_any_1', note, 'is_set'), fieldC('m_any_2', seg, 'is_set')]],
      ['m_any_none', 'any', [fieldC('m_any_none_1', note, 'is_set'), fieldC('m_any_none_2', note, 'is_set')]],
      ['m_none', 'none', [fieldC('m_none_1', note, 'is_set')]],
      [
        'm_blocked_any',
        'any',
        [fieldC('m_blocked_any_1', seg, 'is_set'), fieldC('m_blocked_any_2', catalogueId(gone), 'is_set')],
      ],
      [
        'm_two_blocked',
        'all',
        [
          fieldC('m_two_blocked_1', note, 'is_set'),
          factC('m_two_blocked_2', 'inquiry.stage', 'between', { value: stage }),
          fieldC('m_two_blocked_3', catalogueId(gone), 'is_set'),
        ],
      ],
      ['m_empty', 'none', []],
    ];
    const full = definitionOf(...cases.map(([id, mode, conds]) => setup(id, mode, conds)));
    await w.plant(wf, full);

    // THE TRY, before the worker has looked at anything: no run exists yet
    const answers = new Map<string, Json>();
    for (const L of [L1, L2]) {
      const a = await tryIt(cookie, wf, { entity_id: L.id, version: 'published' });
      expect(a.status, a.text).toBe(200);
      answers.set(L.id, a.body);
    }
    expect((await w.runs(wf)).length, 'a try made no run').toBe(0);
    // THE ENGINE: the worker takes each lead's `inquiry.created` and judges every Setup
    await w.drain();
    const seen = new Set<string>();
    // every difference is collected, so one run shows the whole picture
    const mismatches: string[] = [];
    for (const L of [L1, L2]) {
      const runs = new Map((await w.runs(wf, L.id)).map((r) => [r.setup_id, r]));
      const stepRows = await w.q<{ setup_id: string; step_id: string; outcome_code: string }>(
        `select r.setup_id, s.step_id, s.outcome_code from platform.workflow_run_step s
           join platform.workflow_run r on r.id = s.run_id and r.tenant_id = s.tenant_id
          where s.tenant_id = $1 and r.workflow_id = $2 and r.entity_id = $3 order by s.id`,
        [wf, L.id],
      );
      const setups = answers.get(L.id)?.setups as {
        setup_id: string;
        result: string;
        reason: string | null;
        conditions: { condition_id: string; result: string; reason: string | null }[];
      }[];
      expect(
        setups.map((s) => s.setup_id),
        'every Setup is answered, in order',
      ).toEqual(cases.map(([id]) => id));
      for (const s of setups) {
        try {
          const run = runs.get(s.setup_id);
          const lines = stepRows.filter((r) => r.setup_id === s.setup_id && !r.step_id.startsWith('w_'));
          const where = `${L === L1 ? 'lead 1' : 'lead 2'}, Setup ${s.setup_id}`;
          expect(run, `${where}: the engine made a run`).toBeDefined();
          if (run?.state === 'blocked') {
            expect(s.result, where).toBe('blocked');
            expect(s.reason, where).toBe(run.reason);
            // the engine names the FIRST condition it could not read, and says why
            const first = s.conditions.find((c) => c.result === 'blocked');
            expect(lines, where).toEqual([
              { setup_id: s.setup_id, step_id: first?.condition_id, outcome_code: run.reason },
            ]);
            expect(first?.reason, where).toBe(run.reason);
            seen.add(`blocked:${run.reason}`);
          } else {
            const noMatch = run?.reason === 'setup_not_matched';
            expect(s.result, where).toBe(noMatch ? 'no_match' : 'match');
            expect(s.reason, where).toBe(noMatch ? 'setup_not_matched' : null);
            expect(
              s.conditions.map((c) => ({ id: c.condition_id, code: c.reason, result: c.result })),
              where,
            ).toEqual(
              lines.map((l) => ({
                id: l.step_id,
                code: l.outcome_code,
                result: l.outcome_code === 'condition_true' ? 'true' : 'false',
              })),
            );
            for (const l of lines) seen.add(l.outcome_code);
            seen.add(noMatch ? 'no_match' : 'match');
          }
        } catch (e) {
          mismatches.push((e as Error).message.split('\n')[0] as string);
        }
      }
    }
    expect(mismatches, 'the try and the engine agree on every Setup and condition').toEqual([]);
    // the table is not trivial: both answers, a no match, and every kind of "cannot be read" the engine has
    for (const must of [
      'condition_true',
      'setup_condition_false',
      'match',
      'no_match',
      'blocked:blocked_unknown_field',
      'blocked:blocked_unknown_operator',
      'blocked:blocked_unknown_tag',
      'blocked:blocked_unreadable',
    ])
      expect(seen, `the table holds ${must}`).toContain(must);
  });
});

// ================================================================================================================================
describe('who may try on which lead: the other business, the Location, a hold, an erasure, a merge', () => {
  it("another business's automation and lead answer the same 404 as an unknown id; its own business is answered (control)", async () => {
    const a = await business('iso A');
    const b = await business('iso B');
    const la = await lead(a.w, { category: 'google_ads' });
    const lb = await lead(b.w, { category: 'google_ads' });
    const def = definitionOf(
      setup('setup_1', 'all', [factC('c', 'inquiry.source_category', 'eq', { value: 'google_ads' })]),
    );
    const wa = await automation(a.w, a.builder, def);
    const wb = await automation(b.w, b.builder, def);
    expect((await tryIt(a.cookie, wa, { entity_id: la.id })).status, 'control: A on its own').toBe(200);
    expect((await tryIt(b.cookie, wb, { entity_id: lb.id })).status, 'control: B on its own').toBe(200);
    const unknownLead = await tryIt(a.cookie, wa, { entity_id: uuidv7() });
    const otherLead = await tryIt(a.cookie, wa, { entity_id: lb.id });
    expect(unknownLead.status).toBe(404);
    expect(refusalOf(otherLead), "B's lead is like an unknown one").toEqual(refusalOf(unknownLead));
    const unknownWf = await tryIt(a.cookie, uuidv7(), { entity_id: la.id });
    const otherWf = await tryIt(a.cookie, wb, { entity_id: la.id });
    expect(unknownWf.status).toBe(404);
    expect(refusalOf(otherWf), "B's automation is like an unknown one").toEqual(refusalOf(unknownWf));
    // not a uuid at all
    expect((await tryIt(a.cookie, wa, { entity_id: 'not-a-uuid' })).status).toBe(400);
  });

  it('a lead at a Location the person may not see is 404; the person who may, and the visit route, agree', async () => {
    const { w, builder } = await business('location');
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [])));
    const L = await lead(w, { locationId: w.loc1 });
    const atOne = await person(
      w,
      ['workflows.view', 'workflows.manage', 'locations.view'],
      [[['inquiries.view'], w.loc1]],
    );
    const atTwo = await person(
      w,
      ['workflows.view', 'workflows.manage', 'locations.view'],
      [[['inquiries.view'], w.loc2]],
    );
    const nowhere = await person(w, ['workflows.view', 'workflows.manage', 'locations.view']);
    const route = (cookie: string) => send(cookie, 'GET', `/v1/inquiries/${L.id}/visit`);
    expect((await tryIt(atOne, wf, { entity_id: L.id })).status, 'the Location of the lead').toBe(200);
    expect((await route(atOne)).status).toBe(200);
    expect((await tryIt(atTwo, wf, { entity_id: L.id })).status, "another Location's lead").toBe(404);
    expect((await route(atTwo)).status, 'the visit route says the same').toBe(404);
    expect((await tryIt(nowhere, wf, { entity_id: L.id })).status, 'no `inquiries.view` anywhere').not.toBe(
      200,
    );
    expect((await route(nowhere)).status).not.toBe(200);
  });

  it('a held lead is 404 also for the person who may read held records, and no audit row is made; an erased lead and an erased Contact are 404', async () => {
    const { w, builder, cookie } = await business('hold erase');
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [])));
    const holder = await person(w, [...TRIES, 'retention_hold.view', 'contacts.view']);
    const held = await lead(w);
    const erasedLead = await lead(w);
    const erasedContact = await lead(w);
    const fine = await lead(w);
    for (const l of [held, erasedLead, erasedContact, fine])
      expect(
        (await tryIt(cookie, wf, { entity_id: l.id })).status,
        'control: before the hold or erasure',
      ).toBe(200);
    await w.root.query(
      `insert into platform.retention_hold (tenant_id, entity_type, record_id, reason, review_on, placed_by, placed_at)
       values ($1, 'contact', $2, 'other', '2027-06-30', $3, $4)`,
      [w.tenant.tenantId, held.contactId, w.admin.id, lab.clock.now()],
    );
    const ledger = (type: string, id: string) =>
      w.root.query(
        `insert into platform.erasure_ledger (tenant_id, entity_type, record_id, erased_at, keep_until)
         values ($1, $2, $3, $4, $5)`,
        [w.tenant.tenantId, type, id, lab.clock.now(), new Date(lab.clock.now().getTime() + 30 * DAY)],
      );
    await ledger('inquiry', erasedLead.id);
    await ledger('contact', erasedContact.contactId);
    const auditBefore = (await counts(w))['platform.audit_log'];
    const unknown = await tryIt(cookie, wf, { entity_id: uuidv7() });
    for (const [name, who, l] of [
      ['held, ordinary person', cookie, held],
      ['held, a person who may read held records', holder, held],
      ['erased lead', cookie, erasedLead],
      ['erased Contact', cookie, erasedContact],
    ] as const)
      expect(refusalOf(await tryIt(who, wf, { entity_id: l.id })), name).toEqual(refusalOf(unknown));
    expect(
      (await tryIt(holder, wf, { entity_id: fine.id })).status,
      'control: the holder can try a lead that is not held',
    ).toBe(200);
    expect((await counts(w))['platform.audit_log'], 'a held lead is refused without an audited read').toBe(
      auditBefore,
    );
  });

  it('a merged lead answers, judged as it is now (its Contact is merged away: what needs the Contact is blocked, not guessed)', async () => {
    const { w, builder } = await business('merged');
    const cookie = await person(w, [...TRIES, 'bookings.view']);
    const loser = await lead(w);
    const survivor = await lead(w);
    await bookFor(w, loser.contactId, w.loc1);
    const stage = (await w.row(loser.id)).stage_id;
    const wf = await automation(
      w,
      builder,
      definitionOf(
        setup('setup_1', 'all', [factC('c_stage', 'inquiry.stage', 'eq', { value: stage })]),
        setup('setup_2', 'all', [visitC('c_visit', 'present')]),
      ),
    );
    const before = await tryIt(cookie, wf, { entity_id: loser.id });
    expect(before.status).toBe(200);
    expect(
      (((before.body.setups as Json[])[1] as Json).conditions as Json[])[0],
      'before: the visit to come is found',
    ).toMatchObject({ result: 'true' });
    const p = await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      proposeMerge(w.ctx(tx), { loserId: loser.contactId, survivorId: survivor.contactId }),
    );
    await w.t.db.withTenant(w.tenant.tenantId, (tx) => confirmMerge(w.ctx(tx), p.id));
    const after = await tryIt(cookie, wf, { entity_id: loser.id });
    expect(after.status, 'the lead keeps its id and is still answered').toBe(200);
    const [s1, s2] = after.body.setups as Json[];
    expect(s1).toMatchObject({ result: 'match' });
    expect(s2, 'the merged Contact is not read as "no visits"').toMatchObject({
      result: 'blocked',
      reason: 'blocked_no_contact',
    });
  });
});

// ================================================================================================================================
describe('rights: what a person is shown', () => {
  it('no `workflows.manage` is 403; a service client is 403; both with a lead they could otherwise try', async () => {
    const { w, builder } = await business('rights');
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [])));
    const L = await lead(w);
    const viewer = await person(w, ['workflows.view', 'inquiries.view', 'locations.view']);
    expect((await tryIt(viewer, wf, { entity_id: L.id })).status).toBe(403);
    await makeServiceClient(lab.t.db, w.tenant.tenantId, 'svc-try', [
      'workflows.view',
      'workflows.manage',
      'inquiries.view',
      'locations.view',
    ]);
    const token = await api.token({ tenantId: w.tenant.tenantId, clientId: 'svc-try' });
    const a = await send('', 'POST', `/v1/workflows/${wf}/try`, { entity_id: L.id }, token);
    expect(a.status, 'a service client, even with the permissions').toBe(403);
    expect(
      (await tryIt(await person(w, TRIES), wf, { entity_id: L.id })).status,
      'control: a person who may',
    ).toBe(200);
  });

  it('a field the person may not read: the condition and its Setup are `not_shown`, nothing true or false, the other Setups answer', async () => {
    const { w } = await business('hidden field');
    const secret = await w.newField('secret_seg', {
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    } as never);
    const publisher = await w.member([
      'workflows.manage',
      'workflows.publish',
      'workflows.view',
      'inquiries.view',
      'locations.view',
      'sensitive_data.view',
    ]);
    const L = await lead(w, { category: 'google_ads' });
    await w.write(L.id, [[secret, 'classified']], ['locations.view', 'sensitive_data.view']);
    const wf = await automation(
      w,
      publisher,
      definitionOf(
        setup('setup_1', 'all', [fieldC('c_secret', catalogueId(secret), 'is_set')]),
        setup('setup_2', 'all', [
          factC('c_plain', 'inquiry.source_category', 'eq', { value: 'google_ads' }),
          fieldC('c_secret_b', catalogueId(secret), 'is_set'),
        ]),
        setup('setup_3', 'all', [
          factC('c_plain_b', 'inquiry.source_category', 'eq', { value: 'google_ads' }),
        ]),
      ),
    );
    const without = await tryIt(await person(w, TRIES), wf, { entity_id: L.id });
    expect(without.status, without.text).toBe(200);
    const [s1, s2, s3] = without.body.setups as { result: string; conditions: Json[] }[];
    expect(s1?.result).toBe('not_shown');
    expect(s1?.conditions[0]).toMatchObject({ condition_id: 'c_secret', result: 'not_shown' });
    expect(s2?.result, 'a Setup that holds one hidden condition').toBe('not_shown');
    expect(s2?.conditions[0], 'the other condition keeps its own answer').toMatchObject({ result: 'true' });
    expect(s2?.conditions[1]).toMatchObject({ result: 'not_shown' });
    expect(s3?.result, 'a Setup with nothing hidden is answered').toBe('match');
    expect(without.text, 'the value is not in the answer').not.toContain('classified');
    // control: with the right, the same lead and automation are judged
    const withRight = await tryIt(await person(w, [...TRIES, 'sensitive_data.view']), wf, {
      entity_id: L.id,
    });
    const [t1, t2] = withRight.body.setups as { result: string }[];
    expect([t1?.result, t2?.result]).toEqual(['match', 'match']);
  });

  it('a field or a fact that never existed answers like one the person may not read (`not_shown`, so a try never confirms a name), and is told apart from an archived field the engine also names', async () => {
    const { w, builder, cookie } = await business('ghost');
    const L = await lead(w, { category: 'google_ads' });
    const ghostField = `inquiry.cf_${'0'.repeat(32)}`;
    const wf = await automation(w, builder, definitionOf(setup('placeholder', 'none', [])));
    await w.plant(
      wf,
      definitionOf(
        setup('ghost_field', 'all', [fieldC('c_ghost', ghostField, 'is_set')]),
        setup('ghost_fact', 'all', [factC('c_ghost_fact', 'inquiry.nothing', 'eq', { value: 'x' })]),
        setup('plain', 'all', [factC('c_plain', 'inquiry.source_category', 'eq', { value: 'google_ads' })]),
      ),
    );
    const a = await tryIt(cookie, wf, { entity_id: L.id, version: 'published' });
    expect(a.status, a.text).toBe(200);
    const [g1, g2, p] = a.body.setups as {
      result: string;
      conditions: { result: string; reason: string | null }[];
    }[];
    expect([g1?.result, g2?.result], 'a name that was never there is not confirmed as unknown').toEqual([
      'not_shown',
      'not_shown',
    ]);
    expect(g1?.conditions[0]?.reason ?? null).not.toBe('blocked_unknown_field');
    expect(p?.result, 'control: a Setup next to them is answered').toBe('match');
  });

  it("the Contact's tags need `contacts.view` in that Contact's Location; a visit needs `bookings.view` for the whole business, and the answer does not depend on whether the Contact has a booking", async () => {
    const { w, builder } = await business('contact rights');
    // both leads are at the first Location, their Contacts at the SECOND: "that Contact's Location" is the second
    const bare = await lead(w, { locationId: w.loc1, contactLocationId: w.loc2 });
    const booked = await lead(w, { locationId: w.loc1, contactLocationId: w.loc2 });
    await bookFor(w, booked.contactId, w.loc1);
    const tag = (
      await w.root.query(
        "insert into contact.tag_definition (tenant_id, code, label) values ($1, 'rights_tag', 'Rights') returning id",
        [w.tenant.tenantId],
      )
    ).rows[0].id as string;
    for (const l of [bare, booked])
      await w.root.query(
        "insert into contact.contact_tag (tenant_id, contact_id, tag_id, added_at, added_by_origin) values ($1, $2, $3, $4, 'user')",
        [w.tenant.tenantId, l.contactId, tag, lab.clock.now()],
      );
    const wf = await automation(
      w,
      builder,
      definitionOf(
        setup('setup_tag', 'all', [tagC('c_tag', tag, true)]),
        setup('setup_visit', 'all', [visitC('c_visit', 'present')]),
        setup('setup_both', 'all', [tagC('c_tag_b', tag, true), visitC('c_visit_b', 'present')]),
      ),
    );
    const base = ['workflows.view', 'workflows.manage', 'locations.view', 'inquiries.view'];
    const people: Record<string, string> = {
      everything: await person(w, [...base, 'contacts.view', 'bookings.view']),
      bookingsAtOneLocation: await person(w, [...base, 'contacts.view'], [[['bookings.view'], w.loc1]]),
      bookingsAtTheContactsLocation: await person(
        w,
        [...base, 'contacts.view'],
        [[['bookings.view'], w.loc2]],
      ),
      noBookings: await person(w, [...base, 'contacts.view']),
      bookingsNoContacts: await person(w, [...base, 'bookings.view']),
      contactsAtLeadLocation: await person(w, [...base, 'bookings.view'], [[['contacts.view'], w.loc1]]),
      contactsAtContactLocation: await person(w, [...base, 'bookings.view'], [[['contacts.view'], w.loc2]]),
    };
    type Rows = { result: string; conditions: { result: string }[] }[];
    const answer = async (who: string, l: Lead): Promise<Rows> => {
      const a = await tryIt(who, wf, { entity_id: l.id });
      expect(a.status, a.text).toBe(200);
      return a.body.setups as Rows;
    };
    const shown = (r: Rows | undefined) => r?.map((x) => x.result) ?? [];
    // whole business for both: judged, and the booking decides (control: the table can say both)
    const [bareAll, bookedAll] = [
      await answer(people.everything as string, bare),
      await answer(people.everything as string, booked),
    ];
    expect(shown(bareAll), 'no booking: the visit is judged and false').toEqual([
      'match',
      'no_match',
      'no_match',
    ]);
    expect(shown(bookedAll), 'a booking: the visit is judged and true').toEqual(['match', 'match', 'match']);
    // the visit is not shown without `bookings.view` for the whole business, and says the same for both Contacts
    for (const name of ['bookingsAtOneLocation', 'bookingsAtTheContactsLocation', 'noBookings']) {
      const [a, b] = [
        await answer(people[name] as string, bare),
        await answer(people[name] as string, booked),
      ];
      expect(a, `${name}: a Contact with a booking and one without get the same answer`).toEqual(b);
      expect(
        shown(a),
        `${name}: the visit and the Setup holding it are not shown, the tags are judged`,
      ).toEqual(['match', 'not_shown', 'not_shown']);
      expect(a[1]?.conditions[0]?.result).toBe('not_shown');
      expect(
        a[2]?.conditions.map((c) => c.result),
        'the tag in the same Setup keeps its own answer',
      ).toEqual(['true', 'not_shown']);
    }
    // the tags: only with `contacts.view` in the Contact's own Location; the visit is judged for these (they hold bookings.view)
    for (const name of ['bookingsNoContacts', 'contactsAtLeadLocation']) {
      const rows = await answer(people[name] as string, booked);
      expect(shown(rows), `${name}: the tags are not shown, the visit is`).toEqual([
        'not_shown',
        'match',
        'not_shown',
      ]);
      expect(
        rows[2]?.conditions.map((c) => c.result),
        'the visit in the same Setup keeps its own answer',
      ).toEqual(['not_shown', 'true']);
    }
    expect(
      shown(await answer(people.contactsAtContactLocation as string, booked)),
      'contacts.view where the Contact is',
    ).toEqual(['match', 'match', 'match']);
    // a treating doctor may open the Contact, but the tags route refuses them: a try must not tell them the tags either
    const doctor = await w.member([]);
    await grantTreatingPermissions(lab.t.db, w.tenant.tenantId, doctor, ['contacts.view']);
    await bookFor(w, booked.contactId, w.loc2, doctor.id);
    expect(
      await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
        treats(tx, doctor.id, booked.contactId, lab.clock.now()),
      ),
      'control: the doctor treats this Contact now',
    ).toBe(true);
    const asDoctor = await makeSession(lab.t.db, w.tenant.tenantId, doctor.id, lab.clock.now(), [
      ...base,
      'bookings.view',
    ]);
    expect(shown(await answer(asDoctor, booked)), 'treating only').toEqual([
      'not_shown',
      'match',
      'not_shown',
    ]);
  });
});

// ================================================================================================================================
describe('which starts, which definition, how often', () => {
  it('a booking-start automation is 400 not_supported on trigger_event; nothing is judged', async () => {
    const { w, builder, cookie } = await business('booking start');
    const L = await lead(w);
    const id = await w.draft(builder, definitionOf(setup('setup_1', 'none', [])) as never, {
      trigger: 'booking.created',
    });
    const a = await tryIt(cookie, id, { entity_id: L.id });
    expect(a.status, a.text).toBe(400);
    expect(a.body.errors).toEqual([{ field: 'trigger_event', code: 'not_supported' }]);
    expect(a.body.setups).toBeUndefined();
  });

  it('an unsaved definition is tried (and is not saved); an invalid one is 400 with the errors a save gives, nothing judged', async () => {
    const { w, builder, cookie } = await business('unsaved');
    const L = await lead(w, { category: 'google_ads' });
    const stored = definitionOf(
      setup('setup_1', 'all', [factC('c_meta', 'inquiry.source_category', 'eq', { value: 'meta_ads' })]),
    );
    const wf = await w.draft(builder, stored as never);
    const unsaved = definitionOf(
      setup('setup_1', 'all', [factC('c_google', 'inquiry.source_category', 'eq', { value: 'google_ads' })]),
    );
    const before = await snapshotOf(w, L.id, wf);
    const a = await tryIt(cookie, wf, { entity_id: L.id });
    expect(a.status, a.text).toBe(200);
    expect(((a.body.setups as Json[])[0] as Json).result, 'control: the stored one does not fit').toBe(
      'no_match',
    );
    const b = await tryIt(cookie, wf, { entity_id: L.id, definition: unsaved });
    expect(b.status, b.text).toBe(200);
    expect(((b.body.setups as Json[])[0] as Json).result, 'the unsaved work fits').toBe('match');
    expect(await snapshotOf(w, L.id, wf), 'and was not saved').toEqual(before);
    // an invalid one: a condition with no operator
    const broken = definitionOf(
      setup('setup_1', 'all', [
        { id: 'c_bad', type: 'condition', kind: 'fact', fact: 'inquiry.source_category' },
      ]),
    );
    const c = await tryIt(cookie, wf, { entity_id: L.id, definition: broken });
    expect(c.status, c.text).toBe(400);
    expect(c.body.setups).toBeUndefined();
    const draftId = await w.draft(builder, unsaved as never);
    const etag = (await send(cookie, 'GET', `/v1/workflows/${draftId}`)).headers.get('etag') ?? '';
    const saved = await fetch(`${api.base}/v1/workflows/${draftId}/draft`, {
      method: 'PUT',
      ...withSession(await person(w, ['workflows.view', 'workflows.manage']), {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': etag,
      }),
      body: JSON.stringify({ trigger_event: TRIGGER, definition: broken }),
    });
    expect(saved.status, 'the same definition is refused by a save').toBe(400);
    expect(c.body.errors, 'with the same list of errors').toEqual(((await saved.json()) as Json).errors);
  });

  it('published uses the live version, draft the stored draft; none published is 400 not_published', async () => {
    const { w, builder, cookie } = await business('versions');
    const L = await lead(w, { category: 'google_ads' });
    const live = definitionOf(
      setup('setup_1', 'all', [factC('c_meta', 'inquiry.source_category', 'eq', { value: 'meta_ads' })]),
    );
    const wf = await automation(w, builder, live);
    // a draft that differs from the live version
    const draftOnly = definitionOf(
      setup('setup_1', 'all', [factC('c_google', 'inquiry.source_category', 'eq', { value: 'google_ads' })]),
    );
    await w.root.query(
      'update platform.workflow set draft_definition = $2::jsonb, draft_trigger_event = $3, draft_updated_at = $4 where id = $1',
      [wf, JSON.stringify(draftOnly), TRIGGER, lab.clock.now()],
    );
    const resultOf = async (version?: string) => {
      const a = await tryIt(cookie, wf, { entity_id: L.id, ...(version ? { version } : {}) });
      expect(a.status, a.text).toBe(200);
      return { result: ((a.body.setups as Json[])[0] as Json).result, version: a.body.version };
    };
    expect(await resultOf('published')).toMatchObject({ result: 'no_match', version: 1 });
    expect(await resultOf('draft')).toMatchObject({ result: 'match', version: 'draft' });
    expect((await resultOf()).result, 'draft is the default').toBe('match');
    // an automation never published
    const fresh = await w.draft(builder, draftOnly as never);
    const none = await tryIt(cookie, fresh, { entity_id: L.id, version: 'published' });
    expect(none.status).toBe(400);
    expect(none.body.errors).toEqual([{ field: 'version', code: 'not_published' }]);
    expect((await tryIt(cookie, fresh, { entity_id: L.id })).status, 'control: its draft can be tried').toBe(
      200,
    );
    expect(
      (await tryIt(cookie, wf, { entity_id: L.id, version: 'latest' })).status,
      'a version that does not exist',
    ).toBe(400);
  });

  it('a start filter on a field change is named by its field id and `not_judged` (a try has no change)', async () => {
    const { w, builder, cookie } = await business('start filter');
    const L = await lead(w);
    const field = catalogueId(w.field('seg'));
    const id = await w.draft(
      builder,
      { triggerFilter: { changedField: field }, setups: [setup('setup_1', 'none', [])] } as never,
      { trigger: 'inquiry.field_changed' },
    );
    const a = await tryIt(cookie, id, { entity_id: L.id });
    expect(a.status, a.text).toBe(200);
    expect(a.body.start_filter).toEqual({ field, result: 'not_judged' });
    expect(((a.body.setups as Json[])[0] as Json).result, 'the Setups are judged all the same').toBe('match');
  });

  it('the 21st try of one person in a minute is 429 with Retry-After; another person is not held back', async () => {
    const { w, builder } = await business('rate');
    const L = await lead(w);
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [])));
    const busy = await person(w, TRIES);
    for (let i = 1; i <= 20; i++)
      expect((await tryIt(busy, wf, { entity_id: L.id })).status, `try ${i}`).toBe(200);
    const over = await tryIt(busy, wf, { entity_id: L.id });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(
      (await tryIt(await person(w, TRIES), wf, { entity_id: L.id })).status,
      'control: another person',
    ).toBe(200);
  });

  it('a body with something else in it, or no lead, is 400', async () => {
    const { w, builder, cookie } = await business('body');
    const L = await lead(w);
    const wf = await automation(w, builder, definitionOf(setup('setup_1', 'none', [])));
    expect((await tryIt(cookie, wf, {})).status).toBe(400);
    expect((await tryIt(cookie, wf, { entity_id: L.id, surprise: true })).status).toBe(400);
    expect((await tryIt(cookie, wf, { entity_id: L.id })).status, 'control').toBe(200);
  });
});
