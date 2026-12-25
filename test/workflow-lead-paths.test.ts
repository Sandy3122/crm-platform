// M16-08c part 2: paths such as `{{lead.utm_params.gclid}}` as the value of the automation action "set a lead field". Written
// before the code, from the task criteria (docs/build/TASKS-M16.md, M16-08c), the plan (.local/m16-plans/m16-08c-plan.md: its two
// top sections win, section 4 "Paths", tests 9 to 12) and the owner's list for this part, not from the implementation. Real
// PostgreSQL; the production wiring on both sides (`composeRuntime` publishes, `composeWorkerRuntime` runs); synthetic data only.
//
// Criteria and where each is proved:
//   `{{lead.utm_params.gclid}}` lands in the field; a lead without one leaves it and says no_value  -> `a path copies the click id`
//   the same path works for the other click ids (18), a UTM value, a URL value the business keeps,
//     an ordinary lead field                                                                          -> `every click id`, `other values`
//   utm_params = latest visit or the only one; first_utm_params = first visit, no fallback; the
//     first source is the same before and after                                                       -> `latest and first`
//   an unknown path warns and publishing succeeds; a field with a special right is no source and
//     gives the same warning; name, phone, e-mail, ... never give a value                             -> `warnings and rights`
//   a copied click id is in no log, run history, audit, feed, event, notice, report; it goes with
//     the person; an erasure racing the step leaves nothing                                           -> `privacy and erasure`
//   a value that does not fit is skipped with its reason and never cut                                -> `a value that does not fit`
//   the same step repeated writes once                                                                -> `repeated`
//   isolation                                                                                         -> `isolation`
//
// What these tests assume about the code (the plan names each; one place to change, `PATH` below):
//   params `{ field, from: 'path', path: '{{lead.utm_params.gclid}}' }`; warning codes `path_unknown` (also for a field with a
//   special right) and `path_personal`; refusal codes `path_invalid` (text around a path) and `value_personal` (a path that
//   looks like a phone number or e-mail); run codes `no_value`, `value_does_not_fit`, `value_duplicate`; the picker's `paths`
//   hold `{ path, label, group, type }` with or without the braces; `lead.created_at` is a path of the type datetime.
//
// NOT covered here (said so, not hidden): a live webhook endpoint (the scan reads every table, including the delivery tables,
// but no endpoint is subscribed, so no delivery exists to read); the words of any warning; the editor; paths other than the
// ones named; `fitValue`'s table (a unit test of its own); the 90-day deletion of a click id (test/click-id-purge.test.ts);
// the oasdiff / contract test for the picker (a contract change; `paths` is already in the spec).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { addContactPoint, createContact, eraseContact } from '../src/modules/contact/index.ts';
import {
  addUrlValue,
  addUrlValueMap,
  createInquiry,
  getInquiry,
  inquiryErasureHook,
  setUrlValue,
} from '../src/modules/inquiry/index.ts';
import {
  OTHER_CLICK_IDS,
  STANDARD_URL_VALUES,
  VISIT_CLICK_IDS,
  type VisitInput,
} from '../src/modules/inquiry/visit.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { catalogueId, type FieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { scanText } from '../tools/checks/privacy-scan.ts';
import type { SyntheticSet } from '../tools/checks/synthetic-pii.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import {
  DAY,
  FULL,
  HOUR,
  type Json,
  type Lab,
  outcome,
  startLab,
  step,
  steps,
  type World,
  wait,
  world,
} from './support/workflow-lead.ts';

const catalogue = buildPermissionCatalogue();
let lab: Lab;
let http: ApiHarness;
beforeAll(async () => {
  lab = await startLab();
  http = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: catalogue,
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        automation: lab.api.automation,
      }),
  });
}, 180_000);
afterAll(async () => {
  await http?.stop();
  await lab?.dispose();
});

// ---- the one place that knows the form of a path step -------------------------------------------------------------------
const PATH = (f: FieldDefinition, path: string, extra: Record<string, string> = {}) => ({
  field: catalogueId(f),
  from: 'path',
  path: `{{${path}}}`,
  ...extra,
});
/** a picker answer may carry the braces or not */
const bare = (p: string) => p.replace(/^\{\{/, '').replace(/\}\}$/, '');

// ---- data ------------------------------------------------------------------------------------------------------------------
const FIRST_AT = new Date('2026-12-01T09:30:00.250Z');
const LATEST_AT = new Date('2026-12-09T18:00:00.000Z');
const CLICKED_AT = new Date('2026-12-08T10:15:30.123Z');
/** byte for byte: a plus, a slash, equals signs, an escape, both cases */
const GCLID = 'Cj0KCQ+iAZq/09==_Aa-Zz.%2B';
/** the 18 names: our six, the WhatsApp one and the eleven of other platforms */
const ALL_CLICKS: string[] = [...VISIT_CLICK_IDS, 'ctwa_clid', ...OTHER_CLICK_IDS];
const clickValue = (n: string): string =>
  n === 'gclid'
    ? GCLID
    : n === 'fbc'
      ? 'fb.1.1765000000123.IwAR0aBcD_eF-gH1' // digit chains that look like a phone number: a click id is never judged that way
      : n === 'fbp'
        ? 'fb.1.1765000000456.1234567890'
        : `${n.toUpperCase()}.Plant+Zq/${n.length}==x`;
/** the names a business keeps: the standard ones, the eleven click ids and one URL value of its own */
const KEEP = new Set<string>([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS, 'ref_partner', 'ref_vip']);

interface LeadSpec {
  visit?: VisitInput;
  ctwa?: string;
  sourceCategory?: string;
  campaignId?: string;
  phone?: string;
  email?: string;
}
/** a lead through the real commands, with a visit, a WhatsApp click id and contact points when asked */
async function leadV(w: World, s: LeadSpec = {}): Promise<{ id: string; contactId: string }> {
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: `Ottoline Brackenridge-Vasquez ${++w.seq}`,
      locationId: w.loc1,
    });
    if (s.phone) await addContactPoint(w.ctx(tx), c.id, { kind: 'phone', value: s.phone });
    if (s.email) await addContactPoint(w.ctx(tx), c.id, { kind: 'email', value: s.email });
    const i = await createInquiry(w.ctx(tx), {
      contactId: c.id,
      locationId: w.loc1,
      ...(s.visit ? { visit: s.visit } : {}),
      ...(s.ctwa ? { identifiers: { ctwaClid: s.ctwa } } : {}),
      ...(s.sourceCategory ? { sourceCategory: s.sourceCategory } : {}),
      ...(s.campaignId ? { campaignId: s.campaignId } : {}),
    } as never);
    return { id: (i as { id: string }).id, contactId: c.id };
  });
}
const trackingCtx = (w: World, tx: never) =>
  ({
    tx,
    clock: w.clock,
    actor: { actorType: 'membership', actorId: w.admin.id, correlationId: uuidv7() },
  }) as never;
/** the business keeps (or ignores) one more URL name */
const urlName = (w: World, name: string, state: 'kept' | 'ignored' = 'kept', label?: string) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    addUrlValue(trackingCtx(w, tx as never), { name, state, ...(label ? { label } : {}) }),
  );
const setUrlState = (w: World, name: string, state: 'kept' | 'ignored') =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) => setUrlValue(trackingCtx(w, tx as never), name, { state }));
const ft = () => ({ at: FIRST_AT, page: 'https://shop.example.com/landing' });
const visit = (o: Partial<VisitInput> = {}): VisitInput => ({
  visitorId: 'v_path_0001',
  keep: KEEP,
  ...o,
});
/** a tenant with its own URL value `ref_partner` kept */
async function pathWorld(label: string, o: { fields?: boolean } = {}): Promise<World> {
  const w = await world(lab, label, o);
  await urlName(w, 'ref_partner', 'kept', 'Partner');
  return w;
}

// ---- http ------------------------------------------------------------------------------------------------------------------
const session = async (w: World, perms: string[]): Promise<string> => {
  const m = await w.member([]);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), perms);
};
const getJson = async (cookie: string, path: string) => {
  const r = await capture(`${http.base}${path}`, { ...withSession(cookie) });
  return { status: r.status, body: r.body.length > 0 ? (JSON.parse(r.body) as Json) : ({} as Json) };
};
type Warning = { step_id: string; field: string; code: string };
const warningsOf = async (w: World, wf: string, perms = ['workflows.view']): Promise<Warning[]> => {
  const r = await getJson(await session(w, perms), `/v1/workflows/${wf}/warnings`);
  expect(r.status).toBe(200);
  return r.body.data as Warning[];
};
type PickerPath = { path: string; label: string; group: string; type: string };
const pickerOf = async (w: World, perms = ['workflows.view']) => {
  const r = await getJson(await session(w, perms), '/v1/workflow-action-fields?entity_type=inquiry');
  expect(r.status).toBe(200);
  return {
    body: r.body,
    paths: ((r.body.paths ?? []) as PickerPath[]).map((p) => ({ ...p, path: bare(p.path) })),
    fieldIds: ((r.body.fields ?? []) as { id: string }[]).map((f) => f.id),
  };
};

// ---- a scan of every table, as text ----------------------------------------------------------------------------------------
/** Every table whose rows hold one of the needles (case-insensitive); the change feed without its transaction number. */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const tables = (
    await lab.root.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const text = name === 'platform.change_entry' ? "(to_jsonb(x) - 'xid')::text" : 'x::text';
    const r = await lab.root.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(${text}), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}
/** where a copied value may live: the lead's own value, its index, and the visit tables */
const HOMES = [
  'inquiry.inquiry',
  'platform.field_value_index',
  'inquiry.first_touch_identifier',
  'inquiry.touch_click_id',
  'inquiry.touch_value',
];
const deadOrFailed = (w: World) =>
  w.q<{ n: number }>(
    `select count(*)::int as n from platform.work_item where tenant_id = $1 and (state = 'dead' or failures > 0)`,
  );
const keys = fingerprintKeys(randomBytes(32));
const erase = (w: World, contactId: string) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    eraseContact(w.ctx(tx), contactId, {
      keys,
      grants: new Grants(
        [
          'contacts.erase',
          'retention_hold.view',
          'retention.manage',
          'health_data.view',
          'sensitive_data.view',
        ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
      ),
      hooks: [inquiryErasureHook],
    }),
  );
/** the erasure's own work (pool d) as well as the automations (pool b) */
async function drainAll(w: World): Promise<void> {
  await w.drain();
  for (let i = 0; i < 50; i++) {
    const done = await new WorkerPool(w.t.db, lab.worker.registry, w.clock, {
      pool: 'd',
      workerId: 'path-d',
      concurrency: 2,
    }).runOnce();
    if (done.length === 0) break;
  }
  await w.drain();
}

// ================================================================================================================================
describe('a path copies the click id (criterion: {{lead.utm_params.gclid}})', () => {
  it('lands byte for byte in the chosen text field; a lead without one keeps the field as it was and the history says no_value', async () => {
    const w = await pathWorld('gclid');
    const target = w.field('note_a');
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(target, 'lead.utm_params.gclid'))),
    );
    const withId = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'google' } },
        clickIds: { gclid: GCLID },
        clickedAt: CLICKED_AT,
      }),
    });
    const visitNoClick = await leadV(w, {
      visit: visit({ first: { at: FIRST_AT, values: { utm_source: 'google' } } }),
    });
    const plain = await leadV(w); // no visit at all
    for (const l of [visitNoClick, plain]) await w.write(l.id, [[target, 'as it was']]);
    await w.drain();

    expect(await w.value(withId.id, 'note_a')).toBe(GCLID);
    expect(await w.lines(wf, withId.id)).toEqual(['s1:done']);
    for (const l of [visitNoClick, plain]) {
      expect(await w.value(l.id, 'note_a'), 'the field stays as it was').toBe('as it was');
      expect(await w.lines(wf, l.id)).toEqual(['s1:no_value']);
      expect((await w.runs(wf, l.id))[0]?.state).toBe('completed');
      // nothing was written by the automation: no audit row of it, no event, no step logged as done
      expect((await w.auditOf(l.id)).filter((a) => a.actor_type === 'automation')).toEqual([]);
      expect(await w.eventsOf(l.id, 'inquiry.field_changed')).toHaveLength(1); // the staff write only
    }
    expect(await w.done(wf, 's1')).toBe(1);
    expect(
      (await w.auditOf(withId.id)).filter((a) => a.action !== 'inquiry.created').map((a) => a.actor_type),
    ).toEqual(expect.arrayContaining(['automation']));
    expect((await w.eventsOf(withId.id, 'inquiry.field_changed')).map((e) => e.origin)).toEqual([
      'automation',
    ]);
  });

  it('every click id works the same way, all 18 names (one table): byte for byte, also a cookie value that looks like a phone number; none for a lead without them', async () => {
    expect(ALL_CLICKS).toHaveLength(18);
    const w = await pathWorld('clicks');
    const targets = new Map<string, FieldDefinition>();
    for (const n of ALL_CLICKS) targets.set(n, await w.newField(`c_${n}`));
    const wf = await w.publish(
      w.admin,
      steps(
        ...ALL_CLICKS.map((n) =>
          step(`s_${n}`, 'change_field', PATH(targets.get(n) as FieldDefinition, `lead.utm_params.${n}`)),
        ),
      ),
    );
    const clickIds = Object.fromEntries(
      [...VISIT_CLICK_IDS, ...OTHER_CLICK_IDS].map((n) => [n, clickValue(n)]),
    );
    const full = await leadV(w, {
      ctwa: clickValue('ctwa_clid'),
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'google' } },
        clickIds,
        clickedAt: CLICKED_AT,
      }),
    });
    const none = await leadV(w, {
      visit: visit({ first: { at: FIRST_AT, values: { utm_source: 'google' } } }),
    });
    await w.drain();
    for (const n of ALL_CLICKS)
      expect(await w.value(full.id, `c_${n}`), `lead with every click id: ${n}`).toBe(clickValue(n));
    expect(await w.lines(wf, full.id)).toEqual(ALL_CLICKS.map((n) => `s_${n}:done`));
    for (const n of ALL_CLICKS)
      expect(await w.value(none.id, `c_${n}`), `lead without: ${n}`).toBeUndefined();
    expect(await w.lines(wf, none.id)).toEqual(ALL_CLICKS.map((n) => `s_${n}:no_value`));
    // a click id is not a UTM-style value: it is not under first_utm_params, and the click id of one lead is not another's
    expect(await w.done(wf)).toBe(ALL_CLICKS.length);
  });

  it('a UTM value, a URL value the business keeps and an ordinary lead field are copied byte for byte too', async () => {
    const w = await pathWorld('others');
    const [fSource, fCampaign, fPartner] = [
      await w.newField('t_source'),
      await w.newField('t_campaign'),
      await w.newField('t_partner'),
    ];
    const ORDINARY = 'Café Müller ✓ (two  spaces)';
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(fSource, 'lead.utm_params.utm_source')),
        step('s2', 'change_field', PATH(fCampaign, 'lead.utm_params.utm_campaign')),
        step('s3', 'change_field', PATH(fPartner, 'lead.utm_params.ref_partner')),
        step('s4', 'change_field', PATH(w.field('note_a'), 'lead.fields.note_b')),
      ),
    );
    const l = await leadV(w, {
      visit: visit({
        first: {
          at: FIRST_AT,
          values: { utm_source: 'Google', utm_campaign: 'Summer Sale', ref_partner: 'Partner_42/x-ö' },
        },
      }),
    });
    await w.write(l.id, [[w.field('note_b'), ORDINARY]]);
    expect(await w.value(l.id, 'note_b'), 'the source value is stored as written').toBe(ORDINARY);
    const bare2 = await leadV(w); // a lead with none of them
    await w.drain();
    expect(await w.value(l.id, 't_source')).toBe('Google');
    expect(await w.value(l.id, 't_campaign')).toBe('Summer Sale');
    expect(await w.value(l.id, 't_partner')).toBe('Partner_42/x-ö');
    expect(await w.value(l.id, 'note_a')).toBe(ORDINARY);
    expect(await w.lines(wf, l.id)).toEqual(['s1:done', 's2:done', 's3:done', 's4:done']);
    expect(await w.lines(wf, bare2.id)).toEqual(['s1:no_value', 's2:no_value', 's3:no_value', 's4:no_value']);
    expect((await w.row(bare2.id)).custom_values).toEqual({});
  });
});

// ================================================================================================================================
describe('latest and first (utm_params = latest visit or the only one; first_utm_params = first visit, no fallback)', () => {
  it('four leads: both visits, only a first, only a latest, and a mix that must never be mixed value by value', async () => {
    const w = await pathWorld('latest-first');
    const f = {
      a: await w.newField('lat_source'),
      b: await w.newField('fst_source'),
      c: await w.newField('lat_campaign'),
      d: await w.newField('fst_campaign'),
    };
    await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(f.a, 'lead.utm_params.utm_source')),
        step('s2', 'change_field', PATH(f.b, 'lead.first_utm_params.utm_source')),
        step('s3', 'change_field', PATH(f.c, 'lead.utm_params.utm_campaign')),
        step('s4', 'change_field', PATH(f.d, 'lead.first_utm_params.utm_campaign')),
      ),
    );
    const both = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'first-src', utm_campaign: 'first-camp' } },
        latest: { at: LATEST_AT, values: { utm_source: 'latest-src', utm_campaign: 'latest-camp' } },
      }),
    });
    const onlyFirst = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'only-src', utm_campaign: 'only-camp' } },
      }),
    });
    const onlyLatest = await leadV(w, {
      visit: visit({
        latest: { at: LATEST_AT, values: { utm_source: 'late-src', utm_campaign: 'late-camp' } },
      }),
    });
    const mixed = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'f-src', utm_campaign: 'f-camp' } },
        latest: { at: LATEST_AT, values: { utm_source: 'l-src' } },
      }),
    });
    await w.drain();
    const got = async (id: string) => [
      await w.value(id, 'lat_source'),
      await w.value(id, 'fst_source'),
      await w.value(id, 'lat_campaign'),
      await w.value(id, 'fst_campaign'),
    ];
    expect(await got(both.id), 'both: latest and first').toEqual([
      'latest-src',
      'first-src',
      'latest-camp',
      'first-camp',
    ]);
    expect(await got(onlyFirst.id), 'only one visit: utm_params falls back to it').toEqual([
      'only-src',
      'only-src',
      'only-camp',
      'only-camp',
    ]);
    expect(await got(onlyLatest.id), 'only a latest: first_utm_params has no fallback').toEqual([
      'late-src',
      undefined,
      'late-camp',
      undefined,
    ]);
    expect(
      await got(mixed.id),
      'a latest without that name gives nothing: never mixed value by value',
    ).toEqual(['l-src', 'f-src', undefined, 'f-camp']);
  });

  it("the first source and the first-touch record are the same before and after the run, and so is the lead's own answer", async () => {
    const w = await pathWorld('first-source');
    await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.gclid')),
        step('s2', 'change_field', PATH(w.field('note_b'), 'lead.utm_params.utm_source')),
      ),
    );
    const l = await leadV(w, {
      sourceCategory: 'meta_ads',
      campaignId: 'cmp_path_first_1',
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'google' } },
        latest: { at: LATEST_AT, values: { utm_source: 'newsletter' } },
        clickIds: { gclid: GCLID },
      }),
    });
    const touch = async () =>
      (
        await w.q<{ j: string }>(
          `select to_jsonb(f)::text as j from inquiry.first_touch f where f.tenant_id = $1 and f.inquiry_id = $2`,
          [l.id],
        )
      )[0]?.j;
    const answer = async () =>
      JSON.stringify(
        (
          (await w.t.db.withTenant(w.tenant.tenantId, (tx) => getInquiry(tx, l.id))) as {
            firstTouch?: unknown;
          }
        ).firstTouch,
      );
    const [touchBefore, answerBefore] = [await touch(), await answer()];
    expect(touchBefore).toContain('meta_ads'); // the control: there is a first source to compare
    await w.drain();
    expect(await w.value(l.id, 'note_a')).toBe(GCLID); // and the run really copied
    expect(await w.value(l.id, 'note_b')).toBe('newsletter');
    expect(await touch()).toBe(touchBefore);
    expect(await answer()).toBe(answerBefore);
  });
});

// ================================================================================================================================
describe('warnings and rights', () => {
  it('an unknown path warns at its step and publishing succeeds; a known one warns about nothing; at run time the field stays and the history says no_value', async () => {
    const w = await pathWorld('unknown');
    const bad = [
      'lead.utm_params.gclidd', // misspelt
      'lead.utm_params.ref_other', // a name the business has not chosen (the lead brought it)
      'lead.utm_params.utm_content', // ignored now (below)
      'lead.first_utm_params.gclid', // a click id is one set per lead, not under first_
      'lead.nonsense.thing', // no such group
      'lead.fields.does_not_exist',
    ];
    await setUrlState(w, 'utm_content', 'ignored'); // a standard name, ignored now; the lead below still carries a value of it
    const target = w.field('note_a');
    const wf = await w.publish(
      w.admin,
      steps(...bad.map((p, i) => step(`s${i}`, 'change_field', PATH(target, p)))),
    );
    // the control: a known path on the same field, in a workflow of its own, has no warning at all; a known click id has at
    // most the builder's own "kept" notice, never "unknown"
    const good = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_b'), 'lead.utm_params.utm_source'))),
    );
    expect(await warningsOf(w, good)).toEqual([]);
    const goodClick = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_b'), 'lead.utm_params.gclid'))),
    );
    for (const x of await warningsOf(w, goodClick)) expect(x.code).toBe('path_click_id_kept');
    const ws = await warningsOf(w, wf);
    expect(ws.map((x) => x.step_id).sort()).toEqual(bad.map((_, i) => `s${i}`).sort());
    for (const x of ws) expect(x.code, x.step_id).toBe('path_unknown');
    // one lead that brought every one of those, and a value in `note_a` that must survive
    const l = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_content: 'banner-7', ref_other: 'zz', utm_source: 'google' } },
        clickIds: { gclid: GCLID },
      }),
    });
    await w.write(l.id, [[target, 'as it was']]);
    await w.drain();
    expect(await w.value(l.id, 'note_a')).toBe('as it was');
    expect((await w.lines(wf, l.id)).sort()).toEqual(bad.map((_, i) => `s${i}:no_value`).sort());
    expect((await w.runs(wf, l.id))[0]?.state).toBe('completed');
  });

  it('a path of a field with a special right copies nothing and gives exactly the warning of an unknown path, to every viewer; an ordinary field of the same shape is copied', async () => {
    const w = await pathWorld('special');
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const holder = await w.member([...FULL, 'contacts.view']); // a publisher who holds the right: still no source
    const target = w.field('note_a');
    const wfRight = await w.publish(
      holder,
      steps(step('s1', 'change_field', PATH(target, 'lead.fields.vip_note'))),
    );
    const wfUnknown = await w.publish(
      holder,
      steps(step('s1', 'change_field', PATH(target, 'lead.fields.never_made'))),
    );
    await w.newField('note_b2');
    const wfOrdinary = await w.publish(
      holder,
      steps(step('s1', 'change_field', PATH(w.field('note_b'), 'lead.fields.note_b2'))),
    );
    const l = await w.lead();
    await w.write(l, [[special, 'gold card']], ['locations.view', 'contacts.view']);
    await w.write(l, [[w.field('note_b2'), 'plain value']]);
    await w.drain();
    expect(await w.value(l, 'vip_note'), 'the precondition: the lead holds the value').toBe('gold card');
    expect(await w.value(l, 'note_a'), 'nothing of a field with a right is copied').toBeUndefined();
    expect(await w.lines(wfRight, l)).toEqual(['s1:no_value']);
    expect(await w.lines(wfUnknown, l)).toEqual(['s1:no_value']);
    expect(await w.value(l, 'note_b'), 'the same shape with an ordinary field is copied').toBe('plain value');
    for (const perms of [['workflows.view'], ['workflows.view', 'contacts.view']]) {
      const [right, unknown] = [await warningsOf(w, wfRight, perms), await warningsOf(w, wfUnknown, perms)];
      expect(unknown).toHaveLength(1);
      expect(right).toHaveLength(1);
      expect(right[0]?.code).toBe('path_unknown');
      expect(Object.keys(right[0] ?? {}).sort()).toEqual(Object.keys(unknown[0] ?? {}).sort());
      expect(right[0]?.step_id).toBe(unknown[0]?.step_id);
      expect(right[0]?.code).toBe(unknown[0]?.code);
      // `field` says the same thing for both: it never tells a hidden field from a missing one
      expect(right[0]?.field).toBe(unknown[0]?.field);
    }
    expect(await warningsOf(w, wfOrdinary)).toEqual([]);
  });

  it('a URL value whose mapping points to a field with a special right is no source either: not listed, the same warning as an unknown path, nothing copied', async () => {
    const w = await pathWorld('url-right');
    const vip = await w.newField('vip_kind', {
      type: 'choice',
      options: [{ label: 'Gold' }, { label: 'Silver' }],
    });
    await urlName(w, 'ref_vip', 'kept');
    await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      addUrlValueMap(trackingCtx(w, tx as never), {
        urlName: 'ref_vip',
        fieldId: vip.id,
        optionId: (vip.options[0] as { id: string }).id,
        match: 'starts_with',
        pattern: 'gold',
      }),
    );
    // a mapping is only made to a field without a right; the field gets one later
    await w.root.query("update platform.field_definition set permission = 'contacts.view' where id = $1", [
      vip.id,
    ]);
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.ref_vip')),
        step('s2', 'change_field', PATH(w.field('note_b'), 'lead.utm_params.ref_partner')),
      ),
    );
    const l = await leadV(w, {
      visit: visit({
        first: { at: FIRST_AT, values: { ref_vip: 'gold-circle-7', ref_partner: 'open-partner' } },
      }),
    });
    await w.drain();
    expect(await w.lines(wf, l.id)).toEqual(['s1:no_value', 's2:done']);
    expect(await w.value(l.id, 'note_a')).toBeUndefined();
    expect(await w.value(l.id, 'note_b'), 'the control: an open URL value on the same lead is copied').toBe(
      'open-partner',
    );
    expect((await warningsOf(w, wf)).filter((x) => x.code === 'path_unknown').map((x) => x.step_id)).toEqual([
      's1',
    ]);
    const listed = (await pickerOf(w)).paths.map((p) => p.path);
    expect(listed).not.toContain('lead.utm_params.ref_vip');
    expect(listed).toContain('lead.utm_params.ref_partner');
  });

  it('a field that gets a right AFTER publishing stops giving a value; before it the same step copied', async () => {
    const w = await pathWorld('right-later');
    const src = await w.newField('later_src');
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_a'), 'lead.fields.later_src'))),
    );
    const before = await w.lead();
    await w.write(before, [[src, 'copied']]);
    await w.drain();
    expect(await w.value(before, 'note_a'), 'the control: it works before the right exists').toBe('copied');
    await w.root.query("update platform.field_definition set permission = 'contacts.view' where id = $1", [
      src.id,
    ]);
    const after = await w.lead();
    await w.write(after, [[src, 'must stay']], ['locations.view', 'contacts.view']);
    await w.drain();
    expect(await w.value(after, 'later_src')).toBe('must stay');
    expect(await w.value(after, 'note_a')).toBeUndefined();
    expect(await w.lines(wf, after)).toEqual(['s1:no_value']);
  });

  it('name, phone, e-mail, notes, page, referrer, visitor id, sensitive and health fields never give a value: warned at save, no_value at run, nothing of them in any field', async () => {
    const w = await pathWorld('never');
    const sens = await w.newField('sens_note', {
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const health = await w.newField('health_note', {
      classification: 'health',
      permission: 'health_data.view',
    });
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const never = [
      'lead.name',
      'lead.contact.name',
      'lead.phone',
      'lead.email',
      'lead.notes',
      'lead.page',
      'lead.referrer',
      'lead.visitor_id',
      'lead.utm_params.page',
      'lead.utm_params.referrer',
      'lead.utm_params.visitor_id',
      'lead.first_utm_params.page',
      'lead.meta_lead_id',
      'lead.result_seed',
      'lead.utm_params.email', // a personal URL name
      'lead.utm_params.phone',
      'lead.fields.sens_note',
      'lead.fields.health_note',
      'lead.fields.vip_note',
    ];
    // a publisher who may read the sensitive and the health field: they are still no source
    const all = await w.member([...FULL, 'contacts.view', 'sensitive_data.view', 'health_data.view']);
    const target = w.field('note_a');
    const wf = await w.publish(
      all,
      steps(...never.map((p, i) => step(`s${i}`, 'change_field', PATH(target, p)))),
    );
    const l = await leadV(w, {
      phone: '+971500000147',
      email: 'ottoline.b@example.invalid',
      visit: visit({
        first: {
          at: FIRST_AT,
          page: 'https://shop.example.com/neverpagezq',
          referrer: 'https://ref.example.com/neverrefzq',
          values: { utm_source: 'google' },
        },
      }),
    });
    await w.write(
      l.id,
      [
        [sens, 'sensitive text'],
        [health, 'health text'],
        [special, 'special text'],
      ],
      ['locations.view', 'contacts.view', 'sensitive_data.view', 'health_data.view'],
    );
    await w.drain();
    const ws = await warningsOf(w, wf);
    expect(ws.map((x) => x.step_id).sort()).toEqual(never.map((_, i) => `s${i}`).sort());
    for (const x of ws)
      expect(['path_unknown', 'path_personal'], `${x.step_id}: ${x.code}`).toContain(x.code);
    expect(await w.value(l.id, 'note_a')).toBeUndefined();
    expect((await w.lines(wf, l.id)).sort()).toEqual(never.map((_, i) => `s${i}:no_value`).sort());
    const stored = JSON.stringify((await w.row(l.id)).custom_values);
    for (const secret of [
      'Ottoline',
      '971500000147',
      'example.invalid',
      'v_path_0001',
      'neverpagezq',
      'neverrefzq',
    ])
      expect(stored, secret).not.toContain(secret);
  });

  it('a path that looks like a phone number or an e-mail address is refused, and so is a path with text around it, two paths, or one that is too long; a clean one is accepted', async () => {
    const w = await pathWorld('refused');
    const target = w.field('note_a');
    const refuse = async (raw: string) => {
      const r = await outcome(
        w.publish(
          w.admin,
          steps(step('s1', 'change_field', { field: catalogueId(target), from: 'path', path: raw })),
        ),
      );
      return r === 'accepted' ? r : r.code;
    };
    for (const p of ['{{lead.fields.call_971500000123}}', '{{lead.fields.ottoline@example.invalid}}'])
      expect(['value_personal', 'path_invalid'], p).toContain(await refuse(p));
    for (const p of [
      'copy {{lead.utm_params.gclid}}',
      '{{lead.utm_params.gclid}} ',
      '{{lead.utm_params.gclid}}{{lead.utm_params.gbraid}}',
      `{{lead.fields.${'x'.repeat(220)}}}`,
    ])
      expect(await refuse(p), p).not.toBe('accepted');
    expect(await refuse('{{lead.utm_params.gclid}}'), 'the control: a clean path is accepted').toBe(
      'accepted',
    );
    expect(await refuse('copy {{lead.utm_params.gclid}}')).toBe('path_invalid');
  });

  it('warns at save when the path can never fit the field (a date-time into a number), still publishes; a path that fits has no warning', async () => {
    const w = await pathWorld('never-fits');
    const num = await w.newField('amount', { type: 'number' });
    const wfNever = await w.publish(w.admin, steps(step('s1', 'change_field', PATH(num, 'lead.created_at'))));
    const wfFits = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_a'), 'lead.created_at'))),
    );
    const ws = await warningsOf(w, wfNever);
    expect(ws.filter((x) => x.step_id === 's1').length).toBeGreaterThan(0);
    for (const x of ws) expect(x.code).not.toBe('path_unknown'); // a known path: another warning, not "unknown"
    expect(await warningsOf(w, wfFits)).toEqual([]);
  });
});

// ================================================================================================================================
describe('a value that does not fit the target is skipped with its reason and never cut', () => {
  it('a click id into a number, yes/no, date or date-time field: value_does_not_fit, the field stays, the run goes on to its next step', async () => {
    const w = await pathWorld('fit-types');
    const kinds = ['number', 'boolean', 'date', 'datetime'] as const;
    const fs = new Map<string, FieldDefinition>();
    for (const k of kinds) fs.set(k, await w.newField(`as_${k}`, { type: k }));
    const wf = await w.publish(
      w.admin,
      steps(
        ...kinds.map((k) =>
          step(`s_${k}`, 'change_field', PATH(fs.get(k) as FieldDefinition, 'lead.utm_params.gclid')),
        ),
        step('s_after', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.gclid')),
      ),
    );
    const l = await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: GCLID } }) });
    await w.drain();
    expect(await w.lines(wf, l.id)).toEqual([
      ...kinds.map((k) => `s_${k}:value_does_not_fit`),
      's_after:done',
    ]);
    for (const k of kinds) expect(await w.value(l.id, `as_${k}`), k).toBeUndefined();
    expect(await w.value(l.id, 'note_a')).toBe(GCLID);
    expect((await deadOrFailed(w))[0]?.n).toBe(0);
  });

  it('longer than the field allows: skipped, the field is not set and nothing is cut; one that fits the same field is copied (the rule is not blanket)', async () => {
    const w = await pathWorld('fit-length');
    const short = await w.newField('short_code', { validation: { maxLength: 8 } });
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(short, 'lead.utm_params.gclid'))),
    );
    const tooLong = await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: GCLID } }) });
    const fits = await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: 'ab12cd34' } }) });
    await w.drain();
    expect(await w.lines(wf, tooLong.id)).toEqual(['s1:value_does_not_fit']);
    expect(await w.value(tooLong.id, 'short_code')).toBeUndefined();
    expect(JSON.stringify((await w.row(tooLong.id)).custom_values)).not.toContain(GCLID.slice(0, 8));
    expect(await w.lines(wf, fits.id)).toEqual(['s1:done']);
    expect(await w.value(fits.id, 'short_code')).toBe('ab12cd34');
  });

  it('a unique target that another lead already holds: value_duplicate, the run goes on; the first lead keeps its value', async () => {
    const w = await pathWorld('fit-unique');
    const uniq = await w.newField('click_u', { unique: true });
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(uniq, 'lead.utm_params.gclid')),
        step('s2', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.utm_source')),
      ),
    );
    const mk = () =>
      leadV(w, {
        visit: visit({
          first: { at: FIRST_AT, values: { utm_source: 'google' } },
          clickIds: { gclid: GCLID },
        }),
      });
    const first = await mk();
    await w.drain();
    const second = await mk(); // the same ad click again
    await w.drain();
    expect(await w.lines(wf, first.id)).toEqual(['s1:done', 's2:done']);
    expect(await w.lines(wf, second.id)).toEqual(['s1:value_duplicate', 's2:done']);
    expect(await w.value(first.id, 'click_u')).toBe(GCLID);
    expect(await w.value(second.id, 'click_u')).toBeUndefined();
    expect((await deadOrFailed(w))[0]?.n).toBe(0);
  });

  it('a value that does not fit raises the notice automation.value_does_not_fit once a day, with no value in it', async () => {
    const w = await pathWorld('fit-notice');
    const num = await w.newField('amount', { type: 'number' });
    await w.publish(w.admin, steps(step('s1', 'change_field', PATH(num, 'lead.utm_params.gclid'))));
    const NEEDLE = 'GclidNoticePlantZq51';
    const mk = () => leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: NEEDLE } }) });
    const tasks = () =>
      w.q<{ title: string }>(
        `select title from task.task where tenant_id = $1 and title = 'automation.value_does_not_fit'`,
      );
    await mk();
    await mk();
    await w.drain();
    expect(await tasks(), 'two leads, one day, one notice').toHaveLength(1);
    lab.clock.advance(DAY);
    await mk();
    await w.drain();
    expect(await tasks(), 'a new day, a new notice').toHaveLength(2);
    const leaked = await w.q<{ n: number }>(
      `select count(*)::int as n from task.task x where x.tenant_id = $1 and row_to_json(x)::text ilike $2`,
      [`%${NEEDLE}%`],
    );
    expect(leaked[0]?.n).toBe(0);
  });
});

// ================================================================================================================================
describe('what a wrong value could do silently (a choice and a date field filled by a path)', () => {
  it('{{lead.repeated}} is no path any more: warned as unknown, no value at run, not in the picker', async () => {
    const w = await pathWorld('repeated-path');
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_a'), 'lead.repeated'))),
    );
    const l = await leadV(w);
    await w.drain();
    expect((await warningsOf(w, wf)).map((x) => `${x.step_id}:${x.code}`)).toEqual(['s1:path_unknown']);
    expect(await w.lines(wf, l.id)).toEqual(['s1:no_value']);
    expect(await w.value(l.id, 'note_a')).toBeUndefined();
    expect((await pickerOf(w)).paths.map((p) => p.path)).not.toContain('lead.repeated');
  });

  it('a choice field takes only an option of its own field (by id or by label, capitals ignored); anything else is value_does_not_fit and the field stays empty', async () => {
    const w = await pathWorld('choice');
    const pick = await w.newField('pick', {
      type: 'choice',
      options: [{ label: 'Gold' }, { label: 'Silver' }],
    });
    const elsewhere = await w.newField('pick_elsewhere', { type: 'choice', options: [{ label: 'Gold' }] });
    const src = await w.newField('src_text');
    const [gold, silver] = [pick.options[0]?.id as string, pick.options[1]?.id as string];
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(pick, 'lead.fields.src_text'))),
    );
    const cases: [string, string, string | undefined][] = [
      ['its label', 'Gold', gold],
      ['its label in other capitals', 'SILVER', silver],
      ['its own option id', silver, silver],
      ['a label it has not got', 'Platinum', undefined],
      ['the id of an option of another field', elsewhere.options[0]?.id as string, undefined],
      ['a label with something added', 'Gold plus', undefined],
    ];
    const made: [string, string, string | undefined, string][] = [];
    for (const [name, text, want] of cases) {
      const l = await leadV(w);
      await w.write(l.id, [[src, text]]);
      made.push([name, text, want, l.id]);
    }
    await w.drain();
    for (const [name, , want, id] of made) {
      expect(await w.value(id, 'pick'), name).toBe(want);
      expect(await w.lines(wf, id), name).toEqual([want === undefined ? 's1:value_does_not_fit' : 's1:done']);
    }
  });

  it("a date field from an instant takes the day at the lead's Location (not the UTC day); a plain date is taken as it is; anything else does not fit", async () => {
    const w = await pathWorld('date');
    const due = await w.newField('due_day', { type: 'date' });
    const src = await w.newField('src_day');
    // 20:30 UTC: already the next day in Dubai (+4), still the same day in Los Angeles (-8)
    const at = new Date(lab.clock.now());
    at.setUTCDate(at.getUTCDate() + 1);
    at.setUTCHours(20, 30, 0, 0);
    lab.clock.set(at);
    const utcDay = at.toISOString().slice(0, 10);
    const nextDay = new Date(at.getTime() + 24 * 3_600_000).toISOString().slice(0, 10);
    await w.root.query("update platform.location set time_zone = 'Asia/Dubai' where id = $1", [w.loc1]);
    await w.root.query("update platform.location set time_zone = 'America/Los_Angeles' where id = $1", [
      w.loc2,
    ]);
    const fromInstant = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(due, 'lead.created_at'))),
    );
    const dubai = await leadV(w);
    const la = await w.lead({ locationId: w.loc2 });
    await w.drain();
    expect(await w.value(dubai.id, 'due_day'), 'Dubai: the next day').toBe(nextDay);
    expect(await w.value(la, 'due_day'), 'Los Angeles: the same day').toBe(utcDay);
    expect(await w.lines(fromInstant, dubai.id)).toEqual(['s1:done']);

    const fromText = await w.newField('due_from_text', { type: 'date' });
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(fromText, 'lead.fields.src_day'))),
    );
    const rows: [string, string | undefined][] = [
      ['2026-12-24', '2026-12-24'],
      ['2026-02-30', undefined], // no such day
      ['tomorrow', undefined],
      ['24/12/2026', undefined],
    ];
    const ids: string[] = [];
    for (const [text] of rows) {
      const l = await leadV(w);
      await w.write(l.id, [[src, text]]);
      ids.push(l.id);
    }
    await w.drain();
    for (const [i, [text, want]] of rows.entries()) {
      expect(await w.value(ids[i] as string, 'due_from_text'), text).toBe(want);
      expect(await w.lines(wf, ids[i] as string), text).toEqual([
        want === undefined ? 's1:value_does_not_fit' : 's1:done',
      ]);
    }
  });
});

// ================================================================================================================================
describe('the same step repeated writes once', () => {
  it('a step called twice, twice at the same moment and again later, changes the lead once (one version step, one audit row, one event); a no_value step writes nothing; three rounds', async () => {
    const w = await pathWorld('repeated');
    const params = PATH(w.field('note_a'), 'lead.utm_params.gclid');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', params)));
    for (let round = 0; round < 3; round++) {
      const needle = `${GCLID}-r${round}`;
      const l = await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: needle } }) });
      const before = await w.row(l.id);
      const req = await w.request(wf, l.id, 'change_field', params);
      await Promise.all([w.callAction(req), w.callAction(req)]);
      await w.callAction(req);
      const after = await w.row(l.id);
      expect(after.custom_values[w.field('note_a').id], `round ${round}`).toBe(needle);
      expect(after.version, `round ${round}`).toBe(before.version + 1);
      const changed = (await w.auditOf(l.id)).filter((a) => a.action !== 'inquiry.created');
      expect(changed, `round ${round}`).toHaveLength(1);
      expect(changed[0]?.actor_type).toBe('automation');
      expect(await w.eventsOf(l.id, 'inquiry.field_changed'), `round ${round}`).toHaveLength(1);

      const empty = await leadV(w, { visit: visit({ first: ft() }) });
      const emptyBefore = await w.row(empty.id);
      const emptyReq = await w.request(wf, empty.id, 'change_field', params);
      await Promise.all([w.callAction(emptyReq), w.callAction(emptyReq)]);
      expect((await w.row(empty.id)).version, `round ${round}: no value, nothing written`).toBe(
        emptyBefore.version,
      );
      expect((await w.auditOf(empty.id)).filter((a) => a.action !== 'inquiry.created')).toEqual([]);
    }
  });

  it('two workers at the same moment: every lead is written once and every step is logged once', async () => {
    const w = await pathWorld('two-workers');
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.gclid'))),
    );
    const leads: string[] = [];
    for (let i = 0; i < 4; i++)
      leads.push(
        (await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: `${GCLID}-w${i}` } }) })).id,
      );
    await w.drainTogether();
    for (const [i, id] of leads.entries()) {
      expect(await w.value(id, 'note_a')).toBe(`${GCLID}-w${i}`);
      expect(await w.lines(wf, id)).toEqual(['s1:done']);
      expect(await w.eventsOf(id, 'inquiry.field_changed')).toHaveLength(1);
    }
    expect(await w.done(wf, 's1')).toBe(4);
  });
});

// ================================================================================================================================
describe('privacy and erasure: a copied click id is an ordinary value of the business, in no other place, and it goes with the person', () => {
  /** unique per test: the scan reads every tenant of this file's database */
  const needlesOf = (tag: string) => ({
    gclid: `GclidPathPlant${tag}`,
    fbc: `fb.1.1765000000999.FbcPathPlant${tag}`,
    msclkid: `MsclkidPathPlant${tag}`,
    ctwa: `CtwaPathPlant${tag}`,
    utm: `UtmPathPlant${tag}`,
  });
  type Needles = ReturnType<typeof needlesOf>;
  const denyOf = (n: Needles): SyntheticSet => ({
    names: Object.values(n),
    phones: [],
    emails: [],
    messages: [],
    searches: [],
  });

  async function planted(w: World, NEEDLES: Needles) {
    const fields = {
      gclid: w.field('note_a'),
      fbc: await w.newField('t_fbc'),
      msclkid: await w.newField('t_ms'),
      ctwa: await w.newField('t_ctwa'),
      utm: await w.newField('t_utm'),
    };
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', PATH(fields.gclid, 'lead.utm_params.gclid')),
        step('s2', 'change_field', PATH(fields.fbc, 'lead.utm_params.fbc')),
        step('s3', 'change_field', PATH(fields.msclkid, 'lead.utm_params.msclkid')),
        step('s4', 'change_field', PATH(fields.ctwa, 'lead.utm_params.ctwa_clid')),
        step('s5', 'change_field', PATH(fields.utm, 'lead.utm_params.utm_campaign')),
      ),
    );
    const l = await leadV(w, {
      ctwa: NEEDLES.ctwa,
      visit: visit({
        first: { at: FIRST_AT, values: { utm_campaign: NEEDLES.utm } },
        clickIds: { gclid: NEEDLES.gclid, fbc: NEEDLES.fbc, msclkid: NEEDLES.msclkid },
        clickedAt: CLICKED_AT,
      }),
    });
    return { wf, lead: l };
  }

  it('is in no log line, run history, audit row, change-feed entry, event, notice, work item, report or delivery table (a scan of every table); it is only where the lead keeps it', async () => {
    const w = await pathWorld('privacy');
    const NEEDLES = needlesOf('Zq41');
    const deny = denyOf(NEEDLES);
    const { wf, lead } = await planted(w, NEEDLES);
    await w.drain();
    expect(await w.lines(wf, lead.id)).toEqual(['s1:done', 's2:done', 's3:done', 's4:done', 's5:done']);
    expect(await w.value(lead.id, 'note_a')).toBe(NEEDLES.gclid); // the copy is there to be found
    const needles = Object.values(NEEDLES);
    const hits = await scan(needles);
    // the scan is trusted because it finds the value where the lead keeps it
    expect(Object.keys(hits)).toEqual(
      expect.arrayContaining(['inquiry.inquiry', 'inquiry.first_touch_identifier']),
    );
    expect(
      Object.keys(hits).filter((t) => !HOMES.includes(t)),
      'a copied value is in a table it should not be in',
    ).toEqual([]);
    // the same channels as text, with the privacy scan's own rules
    const text = async (sqlText: string) => (await w.q<{ j: string }>(sqlText)).map((r) => r.j).join('\n');
    const channels: [string, string][] = [
      ['log', lab.logLines.join('\n')],
      [
        'run history',
        await text(`select to_jsonb(s)::text as j from platform.workflow_run_step s where s.tenant_id = $1`),
      ],
      ['audit', await text(`select to_jsonb(a)::text as j from platform.audit_log a where a.tenant_id = $1`)],
      [
        'events',
        await text(`select to_jsonb(e)::text as j from platform.business_event e where e.tenant_id = $1`),
      ],
      [
        'feed',
        await text(
          `select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c where c.tenant_id = $1`,
        ),
      ],
      [
        'work items',
        await text(`select to_jsonb(i)::text as j from platform.work_item i where i.tenant_id = $1`),
      ],
      ['tasks', await text(`select to_jsonb(t)::text as j from task.task t where t.tenant_id = $1`)],
      ['rollups', await text(`select to_jsonb(r)::text as j from platform.rollup r where r.tenant_id = $1`)],
    ];
    expect(
      (await text(`select to_jsonb(c)::text as j from platform.change_entry c where c.tenant_id = $1`))
        .length,
      'the feed has entries',
    ).toBeGreaterThan(0);
    expect(channels[3]?.[1].length, 'there are events').toBeGreaterThan(0);
    for (const [name, body] of channels) {
      for (const n of needles) expect(body, `${name} holds ${n}`).not.toContain(n);
      expect(scanText('app-log', body, deny), name).toEqual([]);
    }
    // the privacy scan is trusted because it fails on a planted value
    expect(scanText('app-log', JSON.stringify({ gclid: NEEDLES.gclid }), deny).length).toBeGreaterThan(0);
  });

  it('erasing the person removes the copy and every click id; a scan of every table finds none', async () => {
    const w = await pathWorld('erase');
    const NEEDLES = needlesOf('Zq42');
    const { lead } = await planted(w, NEEDLES);
    await w.drain();
    const needles = Object.values(NEEDLES);
    expect(Object.keys(await scan(needles))).toContain('inquiry.inquiry'); // found first
    await erase(w, lead.contactId);
    await drainAll(w);
    expect(await scan(needles)).toEqual({});
    expect(await w.value(lead.id, 'note_a')).toBeUndefined();
  });

  it('an erased person is not written to by a step that was waiting: the run ends, nothing is copied, nothing is left', async () => {
    const w = await pathWorld('erase-held');
    const wf = await w.publish(
      w.admin,
      steps(wait('w1', HOUR), step('s1', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.gclid'))),
    );
    const NEEDLE = 'GclidHeldPlantZq61';
    const l = await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: NEEDLE } }) });
    await w.drain(); // the run is waiting
    await erase(w, l.contactId);
    lab.clock.advance(HOUR + 60_000);
    await drainAll(w);
    expect(['completed', 'exited']).toContain((await w.runs(wf, l.id))[0]?.state);
    expect(await w.value(l.id, 'note_a')).toBeUndefined();
    expect(await scan([NEEDLE])).toEqual({});
  });

  for (let round = 0; round < 4; round++)
    it(`an erasure that races the step when the wait ends always commits and never leaves the value behind (round ${round + 1} of 4)`, async () => {
      const w = await pathWorld(`erase-race-${round}`);
      const wf = await w.publish(
        w.admin,
        steps(wait('w1', HOUR), step('s1', 'change_field', PATH(w.field('note_a'), 'lead.utm_params.gclid'))),
      );
      const leads: { id: string; contactId: string; needle: string }[] = [];
      for (let i = 0; i < 3; i++) {
        const needle = `GclidRacePlantZq${round}${i}`;
        leads.push({
          ...(await leadV(w, { visit: visit({ first: ft(), clickIds: { gclid: needle } }) })),
          needle,
        });
      }
      await w.drain(); // the runs are waiting
      lab.clock.advance(HOUR + 60_000);
      const settled = await Promise.allSettled([...leads.map((l) => erase(w, l.contactId)), w.drain()]);
      for (const s of settled.slice(0, leads.length))
        expect(s.status, 'an erasure must commit').toBe('fulfilled');
      await drainAll(w);
      for (const l of leads) {
        expect(await w.value(l.id, 'note_a'), l.needle).toBeUndefined();
        expect(['completed', 'exited']).toContain((await w.runs(wf, l.id))[0]?.state);
      }
      expect(await scan(leads.map((l) => l.needle))).toEqual({});
      expect((await deadOrFailed(w))[0]?.n).toBe(0);
    }, 120_000);
});

// ================================================================================================================================
describe('isolation: another business never gives a value or shows up in the picker, and each business sees its own', () => {
  it("the same field key in two businesses: each run reads its own lead's value; a key that only the other business has is unknown (warned, no_value)", async () => {
    const A = await pathWorld('iso-a');
    const B = await pathWorld('iso-b');
    const [aShared, bShared] = [await A.newField('shared_k'), await B.newField('shared_k')];
    await A.newField('only_in_a');
    const wfA = await A.publish(
      A.admin,
      steps(step('s1', 'change_field', PATH(A.field('note_a'), 'lead.fields.shared_k'))),
    );
    const wfB = await B.publish(
      B.admin,
      steps(
        step('s1', 'change_field', PATH(B.field('note_a'), 'lead.fields.shared_k')),
        step('s2', 'change_field', PATH(B.field('note_b'), 'lead.fields.only_in_a')),
        step('s3', 'change_field', PATH(B.field('note_b'), 'lead.utm_params.gclid')),
      ),
    );
    const la = await leadV(A, { visit: visit({ first: ft(), clickIds: { gclid: 'GclidIsoAZq71' } }) });
    const lb = await leadV(B, { visit: visit({ first: ft() }) }); // B's lead has no click id
    await A.write(la.id, [[aShared, 'A-VALUE']]);
    await B.write(lb.id, [[bShared, 'B-VALUE']]);
    await A.drain();
    await B.drain();
    expect(await A.value(la.id, 'note_a')).toBe('A-VALUE');
    expect(await B.value(lb.id, 'note_a')).toBe('B-VALUE'); // its own value, not A's
    expect(await B.lines(wfB, lb.id)).toEqual(['s1:done', 's2:no_value', 's3:no_value']);
    expect(await B.value(lb.id, 'note_b'), "A's field and A's click id give B nothing").toBeUndefined();
    expect(JSON.stringify((await B.row(lb.id)).custom_values)).not.toMatch(/A-VALUE|GclidIsoAZq71/);
    expect(await A.lines(wfA, la.id)).toEqual(['s1:done']);
    const warnB = await warningsOf(B, wfB);
    expect(warnB.filter((x) => x.code === 'path_unknown').map((x) => `${x.step_id}:${x.code}`)).toEqual([
      's2:path_unknown',
    ]);
  });

  it("a step of business B that is handed A's lead (a forged run) gives nothing, writes nothing, and A's lead is untouched", async () => {
    const A = await pathWorld('forged-a');
    const B = await pathWorld('forged-b');
    const wfB = await B.publish(
      B.admin,
      steps(step('s1', 'change_field', PATH(B.field('note_a'), 'lead.utm_params.gclid'))),
    );
    const la = await leadV(A, { visit: visit({ first: ft(), clickIds: { gclid: 'GclidForgedAZq72' } }) });
    const lb = await leadV(B, { visit: visit({ first: ft(), clickIds: { gclid: 'GclidForgedBZq73' } }) });
    const before = await A.row(la.id);
    const req = await B.request(wfB, la.id, 'change_field', PATH(B.field('note_a'), 'lead.utm_params.gclid'));
    const result = await B.callAction(req);
    expect(result, "not done: it is not B's lead").toBeDefined();
    expect((await A.row(la.id)).version).toBe(before.version);
    expect(await A.value(la.id, 'note_a')).toBeUndefined();
    // the control: B's own lead, the same call shape, is copied
    await B.callAction(
      await B.request(wfB, lb.id, 'change_field', PATH(B.field('note_a'), 'lead.utm_params.gclid')),
    );
    expect(await B.value(lb.id, 'note_a')).toBe('GclidForgedBZq73');
    expect(
      await scan(['GclidForgedAZq72', 'GclidForgedBZq73']).then((h) =>
        Object.keys(h).filter((t) => !HOMES.includes(t)),
      ),
    ).toEqual([]);
  });

  it("the picker lists a business's own fields and URL names and no one else's; it holds no value; special-right, sensitive, health, archived, ignored and personal names are left out", async () => {
    const A = await pathWorld('picker-a');
    const B = await pathWorld('picker-b');
    await A.newField('only_in_a');
    await B.newField('only_in_b');
    await urlName(A, 'ref_only_a', 'kept');
    await urlName(B, 'ref_only_b', 'kept');
    // left out, for the business that has them
    const vip = await A.newField('vip_note', { permission: 'contacts.view' });
    const sens = await A.newField('sens_note', {
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const health = await A.newField('health_note', {
      classification: 'health',
      permission: 'health_data.view',
    });
    const old = await A.newField('old_note');
    await A.root.query("update platform.field_definition set status = 'archived' where id = $1", [old.id]);
    await urlName(A, 'ref_ignored', 'ignored');
    await urlName(A, 'email', 'kept'); // saved with the warning personal_name; never a source
    // values that must not reach the list
    const la = await leadV(A, {
      visit: visit({
        first: { at: FIRST_AT, values: { utm_source: 'PickerValueZq74' } },
        clickIds: { gclid: 'GclidPickerZq75' },
      }),
    });
    await A.write(
      la.id,
      [
        [A.field('note_a'), 'PickerNoteZq76'],
        [vip, 'PickerVipZq77'],
      ],
      ['locations.view', 'contacts.view'],
    );
    await leadV(B);

    const holder = ['workflows.view', 'contacts.view', 'sensitive_data.view', 'health_data.view'];
    for (const perms of [['workflows.view'], holder]) {
      const a = await pickerOf(A, perms);
      const ids = a.paths.map((p) => p.path);
      expect(new Set(ids).size, 'no path twice').toBe(ids.length);
      for (const p of a.paths) expect(Object.keys(p).sort()).toEqual(['group', 'label', 'path', 'type']);
      // listed
      expect(ids).toEqual(
        expect.arrayContaining([
          'lead.fields.note_a',
          'lead.fields.only_in_a',
          'lead.utm_params.utm_source',
          'lead.first_utm_params.utm_source',
          'lead.utm_params.ref_only_a',
          'lead.utm_params.ref_partner',
          ...ALL_CLICKS.map((n) => `lead.utm_params.${n}`),
        ]),
      );
      // left out
      for (const gone of [
        'lead.fields.vip_note',
        'lead.fields.sens_note',
        'lead.fields.health_note',
        'lead.fields.old_note',
        'lead.utm_params.ref_ignored',
        'lead.utm_params.email',
        'lead.first_utm_params.email',
        'lead.first_utm_params.gclid',
        'lead.fields.only_in_b',
        'lead.utm_params.ref_only_b',
      ])
        expect(ids, gone).not.toContain(gone);
      // no value of a lead, and none of the fields' own ids of a field that is not listed
      const text = JSON.stringify(a.body);
      for (const v of ['PickerValueZq74', 'GclidPickerZq75', 'PickerNoteZq76', 'PickerVipZq77', 'Ottoline'])
        expect(text, v).not.toContain(v);
      for (const hidden of [sens, health, old]) expect(a.fieldIds).not.toContain(catalogueId(hidden));
    }
    const b = (await pickerOf(B)).paths.map((p) => p.path);
    expect(b, 'B sees its own').toEqual(
      expect.arrayContaining([
        'lead.fields.only_in_b',
        'lead.utm_params.ref_only_b',
        'lead.utm_params.gclid',
      ]),
    );
    for (const gone of ['lead.fields.only_in_a', 'lead.utm_params.ref_only_a', 'lead.fields.vip_note'])
      expect(b, gone).not.toContain(gone);
  });

  it('every path the picker lists is accepted at publish without a warning (the list and the checks agree)', async () => {
    const w = await pathWorld('picker-agrees');
    await w.newField('amount_n', { type: 'number' });
    const listed = (await pickerOf(w)).paths.map((p) => p.path);
    expect(listed.length).toBeGreaterThan(20);
    const text = w.field('note_a');
    for (let at = 0; at < listed.length; at += 20) {
      const chunk = listed.slice(at, at + 20);
      const wf = await w.publish(
        w.admin,
        steps(...chunk.map((p, i) => step(`s${i}`, 'change_field', PATH(text, p)))),
      );
      const ws = (await warningsOf(w, wf)).filter(
        (x) => x.code === 'path_unknown' || x.code === 'path_personal',
      );
      expect(
        ws,
        `listed but unknown: ${ws.map((x) => chunk[Number(x.step_id.slice(1))]).join(', ')}`,
      ).toEqual([]);
    }
  });
});
