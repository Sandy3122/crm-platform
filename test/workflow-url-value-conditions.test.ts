// M16-08b part 2: conditions on URL values (UTM and the other kept names, first or latest visit) and on click ids (only "is there
// one"). Written before the code, from the task criteria (docs/build/TASKS-M16.md, M16-08b), the approved plan
// (.local/m16-plans/m16-08b-plan.md sections 2 to 4, part 2) and the owner's list for this part, not from the implementation.
// Real PostgreSQL; the production wiring on both sides (`composeRuntime` publishes, `composeWorkerRuntime` runs); synthetic data.
//
// Criteria and where each is proved:
//   "UTM Source equals google and UTM Campaign contains implants" matches the right leads, no other  -> `the two UTM conditions`
//   a lead without UTM values matches "is empty" and never "contains"                                 -> `no UTM values`
//   click ids can only be asked "is there one"; the value is never compared, also not when a
//     definition got in below the application                                                         -> `click ids`
//   the value of a click id (and a stored URL value) is in no answer, history, log, audit, notice     -> `nothing stored leaks`
//   a viewer without the right learns nothing (publish, run list, a name mapped to a field with a
//     right)                                                                                          -> `rights`
//   after an erasure no condition reads "empty": the run is blocked, nothing acts                      -> `erasure`
//   first and latest visit kept apart; first has no fallback                                           -> `first and latest`
//   another business's URL name is refused like an unknown one; the own business still publishes      -> `isolation`
//   an "is empty" on a click id is answered only while none can have been deleted                      -> `ninety days`
//
// What these tests assume about the code (the plan names each; one place to change below):
//   a condition step `{ id, type: 'condition', kind: 'fact', fact, op, value | values }` with the fact ids
//   `inquiry.first_url.<name>`, `inquiry.latest_url.<name>` and `inquiry.click.<name>` (plan section 2); refusals are
//   `errors[0] = { field: 'steps.condition', code }` with `unknown_field` (a name that is not kept, another business's, a click id used
//   as URL value, a fact the publisher may not read), `operator_not_allowed`, `value_personal`; run states `completed`,
//   `exited/condition_false`, `blocked/<code>` with `blocked_record_gone` after an erasure and `blocked_unknown_field` when a name is no
//   longer kept; an old empty click id is `blocked/blocked_*` (the plan calls it `blocked_value_expired`; only "blocked, not empty" is
//   asserted). A new Problem code is NOT used (these are `errors[].code` values), so the oasdiff gate in GitHub CI sees no change.
//
// NOT covered (said, not hidden): the editor and its words; the picker list of URL names (M16-08d); the exact day count of the
// 90-day rule beyond "young: empty, old and purged: blocked"; a Contact merged away; the web guard; browser behaviour.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { createContact, eraseContact } from '../src/modules/contact/index.ts';
import { purgeClickIds } from '../src/modules/inquiry/click-id-purge.ts';
import {
  addUrlValue,
  addUrlValueMap,
  createInquiry,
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
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import {
  DAY,
  FULL,
  type Json,
  type Lab,
  outcome,
  P,
  startLab,
  step,
  steps,
  type World,
  world,
} from './support/workflow-lead.ts';

const catalogue = buildPermissionCatalogue();
let lab: Lab;
let http: ApiHarness;
beforeAll(async () => {
  lab = await startLab('2026-12-14T09:00:00Z');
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

// ---- the one place that knows the form of a condition ----------------------------------------------------------------------
const cond = (id: string, fact: string, op: string, more: Json = {}): Json => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact,
  op,
  ...more,
});
const first = (name: string) => `inquiry.first_url.${name}`;
const latest = (name: string) => `inquiry.latest_url.${name}`;
const click = (name: string) => `inquiry.click.${name}`;

// ---- data ----------------------------------------------------------------------------------------------------------------
const FIRST_AT = new Date('2026-12-01T09:30:00.250Z');
const LATEST_AT = new Date('2026-12-09T18:00:00.000Z');
const NOW_VISIT = new Date('2026-12-13T10:00:00.000Z');
/** markers that must never leave the visit tables */
const GCLID = 'Cj0KQMarkerGclid77xq';
const CTWA = 'ctwa-Marker-Zq91';
const STORED_CAMPAIGN = 'zorblax-implants-q9';
const TYPED = 'quibblefox'; // typed into a condition that matches nothing stored
const ALL_CLICKS: string[] = [...VISIT_CLICK_IDS, 'ctwa_clid', ...OTHER_CLICK_IDS];
const clickValue = (n: string) =>
  n === 'gclid' ? GCLID : n === 'ctwa_clid' ? CTWA : `${n.toUpperCase()}-Mk-${n.length}`;
const KEEP = new Set<string>([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS, 'ref_partner', 'ref_vip']);

const visit = (o: Partial<VisitInput> = {}): VisitInput => ({ visitorId: 'v_url_0001', keep: KEEP, ...o });
const utm = (values: Record<string, string>, at = FIRST_AT) => ({ at, values });

interface LeadSpec {
  visit?: VisitInput;
  ctwa?: string;
}
async function leadV(w: World, s: LeadSpec = {}): Promise<{ id: string; contactId: string }> {
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: `Ottoline Brackenridge-Vasquez ${++w.seq}`,
      locationId: w.loc1,
    });
    const i = await createInquiry(w.ctx(tx), {
      contactId: c.id,
      locationId: w.loc1,
      ...(s.visit ? { visit: s.visit } : {}),
      ...(s.ctwa ? { identifiers: { ctwaClid: s.ctwa } } : {}),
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
const urlName = (w: World, name: string, state: 'kept' | 'ignored' = 'kept') =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) => addUrlValue(trackingCtx(w, tx as never), { name, state }));
const setUrlState = (w: World, name: string, state: 'kept' | 'ignored') =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) => setUrlValue(trackingCtx(w, tx as never), name, { state }));
/** a business with `ref_partner`, `ref_vip` and the eleven other click ids kept (the nine UTM names are kept from the start) */
async function urlWorld(label: string): Promise<World> {
  const w = await world(lab, label);
  await urlName(w, 'ref_partner');
  await urlName(w, 'ref_vip');
  // the click ids of other platforms exist for a business only when it keeps them (the seven of ours always do)
  for (const n of OTHER_CLICK_IDS) await urlName(w, n);
  return w;
}

/** the marker action: it writes `hit` into note_a, so "the run acted" is one plain read */
const mark = (w: World) => step('mark', 'change_field', P.field(w.field('note_a'), 'hit'));
const flow = (w: World, ...conditions: Json[]) => steps(...conditions, mark(w));
const acted = async (w: World, id: string) => (await w.value(id, 'note_a')) === 'hit';
const verdict = async (w: World, wf: string, id: string): Promise<string> =>
  (await w.runs(wf, id)).map((r) => `${r.state}/${r.reason ?? ''}`).join(',') || 'no run';
/** the full refusal answer of a publish, as a person calling the API would read it */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    if (!(e instanceof ProblemError)) throw e;
    return JSON.stringify({ code: e.code, message: e.message, extra: e.extra });
  }
}
const emitCreated = (w: World, leadId: string) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    lab.worker.bus.emit(tx, {
      type: 'inquiry.created',
      origin: 'user',
      entityType: 'inquiry',
      entityId: leadId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );

/** a click id refuses a comparison at publish; typed text may already be refused at the draft (one answer for "may not be typed") */
const COMPARE_REFUSED = ['operator_not_allowed', 'value_not_allowed', 'values_invalid', 'value_invalid'];

const keys = fingerprintKeys(randomBytes(32));
const ERASE = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const erase = (w: World, contactId: string) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    eraseContact(w.ctx(tx), contactId, { keys, grants: ERASE, hooks: [inquiryErasureHook] }),
  );

// ---- http ----------------------------------------------------------------------------------------------------------------
const session = async (w: World, perms: string[]): Promise<string> => {
  const m = await w.member([]);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), perms);
};
const getText = async (cookie: string, path: string) => {
  const r = await capture(`${http.base}${path}`, { ...withSession(cookie) });
  return { status: r.status, text: r.body };
};
const getJson = async (cookie: string, path: string) => {
  const r = await getText(cookie, path);
  return { status: r.status, body: r.text.length > 0 ? (JSON.parse(r.text) as Json) : ({} as Json) };
};

// ---- a scan of every table, as text ----------------------------------------------------------------------------------------
async function scan(tenantId: string, needles: string[]): Promise<Record<string, number>> {
  const tables = (
    await lab.root.query<{ name: string; has: boolean }>(
      `select format('%I.%I', n.nspname, c.relname) as name,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as has
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name, has } of tables) {
    if (!has) continue;
    const text = name === 'platform.change_entry' ? "(to_jsonb(x) - 'xid')::text" : 'x::text';
    const r = await lab.root.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where x.tenant_id = $1 and (${needles.map((_, i) => `strpos(lower(${text}), $${i + 2}) > 0`).join(' or ')})`,
      [tenantId, ...needles.map((n) => n.toLowerCase())],
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}
/** where a visit's stored values may live; nowhere else */
const VISIT_HOMES = [
  'inquiry.touch_value',
  'inquiry.touch_click_id',
  'inquiry.first_touch_identifier',
  'inquiry.first_touch',
  'inquiry.touch',
];

// ================================================================================================================================
describe('the two UTM conditions (criterion: UTM Source equals google and UTM Campaign contains implants)', () => {
  it('matches exactly the leads that hold both halves, capitals and outer spaces ignored; every lead with one half, the other value or none ends condition_false', async () => {
    const w = await urlWorld('two-utm');
    const wf = await w.publish(
      w.admin,
      flow(
        w,
        cond('c1', first('utm_source'), 'eq', { value: 'google' }),
        cond('c2', first('utm_campaign'), 'contains', { value: 'implants' }),
      ),
    );
    const L = {
      both: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'google', utm_campaign: 'spring-implants-2026' }) }),
      }),
      bothLoose: await leadV(w, {
        visit: visit({ first: utm({ utm_source: '  Google ', utm_campaign: 'Summer IMPLANTS offer' }) }),
      }),
      onlySource: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'google', utm_campaign: 'braces' }) }),
      }),
      onlyCampaign: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'facebook', utm_campaign: 'implants' }) }),
      }),
      nearSource: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'googleads', utm_campaign: 'implants' }) }),
      }),
      nearCampaign: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'google', utm_campaign: 'implant' }) }),
      }),
      noCampaign: await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) }),
      neither: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'bing', utm_campaign: 'crowns' }) }),
      }),
      noVisit: await leadV(w),
    };
    await w.drain();
    const acting = Object.keys(L);
    const hits: string[] = [];
    for (const k of acting) if (await acted(w, L[k as keyof typeof L].id)) hits.push(k);
    expect(hits.sort()).toEqual(['both', 'bothLoose']);
    for (const k of acting.filter((x) => !hits.includes(x)))
      expect(await verdict(w, wf, L[k as keyof typeof L].id), k).toBe('exited/condition_false');
    for (const k of hits) expect(await verdict(w, wf, L[k as keyof typeof L].id), k).toBe('completed/');
  }, 120_000);

  it('the other operators on a URL value: not equal, one of, none of, not contains; a long plain campaign number is allowed as a typed value', async () => {
    const w = await urlWorld('operators');
    const a = await leadV(w, {
      visit: visit({ first: utm({ utm_medium: 'cpc', utm_campaign: '22345678901' }) }),
    });
    const b = await leadV(w, { visit: visit({ first: utm({ utm_medium: 'email', utm_campaign: '99' }) }) });
    const table: [string, Json, { a: boolean; b: boolean }][] = [
      ['neq', cond('c', first('utm_medium'), 'neq', { value: 'cpc' }), { a: false, b: true }],
      ['in', cond('c', first('utm_medium'), 'in', { values: ['cpc', 'paid'] }), { a: true, b: false }],
      [
        'not_in',
        cond('c', first('utm_medium'), 'not_in', { values: ['cpc', 'paid'] }),
        { a: false, b: true },
      ],
      [
        'not_contains',
        cond('c', first('utm_medium'), 'not_contains', { value: 'mail' }),
        { a: true, b: false },
      ],
      [
        'plain long number',
        cond('c', first('utm_campaign'), 'eq', { value: '22345678901' }),
        { a: true, b: false },
      ],
    ];
    for (const [name, c, want] of table) {
      const wf = await w.publish(w.admin, flow(w, c));
      // a fresh lead pair per workflow: the start is `inquiry.created`, so re-emit for the two existing leads
      for (const l of [a, b]) await emitCreated(w, l.id);
      await w.drain();
      expect(await verdict(w, wf, a.id), `${name}: a`).toBe(want.a ? 'completed/' : 'exited/condition_false');
      expect(await verdict(w, wf, b.id), `${name}: b`).toBe(want.b ? 'completed/' : 'exited/condition_false');
    }
  }, 120_000);
});

describe('no UTM values (criterion: a lead without UTM values matches "is empty" and never "contains")', () => {
  it('a lead with no visit and a lead with a visit but no such value read empty; one that holds a value does not; contains is never true on an empty one', async () => {
    const w = await urlWorld('empty');
    const isEmpty = await w.publish(w.admin, flow(w, cond('c', first('utm_campaign'), 'is_empty')));
    const isSet = await w.publish(w.admin, flow(w, cond('c', first('utm_campaign'), 'is_set')));
    const contains = await w.publish(
      w.admin,
      flow(w, cond('c', first('utm_campaign'), 'contains', { value: 'a' })),
    );
    // an empty value "does not contain" anything, as `neq` already reads today (plan section 2, operators)
    const notContains = await w.publish(
      w.admin,
      flow(w, cond('c', first('utm_campaign'), 'not_contains', { value: 'a' })),
    );
    const L = {
      noVisit: await leadV(w),
      otherValueOnly: await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) }),
      holds: await leadV(w, { visit: visit({ first: utm({ utm_campaign: 'banana' }) }) }),
    };
    await w.drain();
    const want = {
      noVisit: { empty: true, set: false, contains: false, notContains: true },
      otherValueOnly: { empty: true, set: false, contains: false, notContains: true },
      holds: { empty: false, set: true, contains: true, notContains: false }, // the control: 'banana' contains an 'a'
    } as const;
    for (const k of ['noVisit', 'otherValueOnly', 'holds'] as const) {
      const id = L[k].id;
      const [e, s, c, nc] = [
        await verdict(w, isEmpty, id),
        await verdict(w, isSet, id),
        await verdict(w, contains, id),
        await verdict(w, notContains, id),
      ];
      expect(e, `${k} is_empty`).toBe(want[k].empty ? 'completed/' : 'exited/condition_false');
      expect(s, `${k} is_set`).toBe(want[k].set ? 'completed/' : 'exited/condition_false');
      expect(c, `${k} contains`).toBe(want[k].contains ? 'completed/' : 'exited/condition_false');
      expect(nc, `${k} not_contains`).toBe(want[k].notContains ? 'completed/' : 'exited/condition_false');
    }
  }, 120_000);
});

describe('first and latest visit kept apart', () => {
  it('first reads the first visit, latest the latest; first has no fallback to the latest; latest is the only visit when there is one, and is never mixed value by value', async () => {
    const w = await urlWorld('first-latest');
    const f = {
      firstGoogle: await w.publish(
        w.admin,
        flow(w, cond('c', first('utm_source'), 'eq', { value: 'google' })),
      ),
      latestGoogle: await w.publish(
        w.admin,
        flow(w, cond('c', latest('utm_source'), 'eq', { value: 'google' })),
      ),
      latestFacebook: await w.publish(
        w.admin,
        flow(w, cond('c', latest('utm_source'), 'eq', { value: 'facebook' })),
      ),
      firstEmptyMedium: await w.publish(w.admin, flow(w, cond('c', first('utm_medium'), 'is_empty'))),
      latestEmptyMedium: await w.publish(w.admin, flow(w, cond('c', latest('utm_medium'), 'is_empty'))),
    };
    const L = {
      both: await leadV(w, {
        visit: visit({
          first: utm({ utm_source: 'google', utm_medium: 'cpc' }),
          latest: utm({ utm_source: 'facebook' }, LATEST_AT),
        }),
      }),
      onlyFirst: await leadV(w, {
        visit: visit({ first: utm({ utm_source: 'google', utm_medium: 'cpc' }) }),
      }),
      onlyLatest: await leadV(w, { visit: visit({ latest: utm({ utm_source: 'google' }, LATEST_AT) }) }),
    };
    await w.drain();
    const ok = async (wf: string, k: keyof typeof L) => (await verdict(w, wf, L[k].id)) === 'completed/';
    // both visits: the two sources are kept apart
    expect(await ok(f.firstGoogle, 'both')).toBe(true);
    expect(await ok(f.latestGoogle, 'both')).toBe(false);
    expect(await ok(f.latestFacebook, 'both')).toBe(true);
    // the latest visit has no medium: it reads empty even though the FIRST one has `cpc` (never mixed value by value)
    expect(await ok(f.latestEmptyMedium, 'both')).toBe(true);
    expect(await ok(f.firstEmptyMedium, 'both')).toBe(false);
    // the only visit is the latest as well
    expect(await ok(f.latestGoogle, 'onlyFirst')).toBe(true);
    expect(await ok(f.latestEmptyMedium, 'onlyFirst')).toBe(false);
    // first means first: a lead with only a latest visit has no first value (empty), and no fallback makes `eq google` true
    expect(await ok(f.firstGoogle, 'onlyLatest')).toBe(false);
    expect(await verdict(w, f.firstGoogle, L.onlyLatest.id)).toBe('exited/condition_false');
    expect(await ok(f.firstEmptyMedium, 'onlyLatest')).toBe(true);
    expect(await ok(f.latestGoogle, 'onlyLatest')).toBe(true);
  }, 120_000);
});

describe('click ids (criterion: only "is there one"; the value is never compared)', () => {
  it('is_set and is_empty work for every one of the 18 names, each looked up on its own; none for a lead without them reads empty', async () => {
    expect(ALL_CLICKS).toHaveLength(18);
    const w = await urlWorld('clicks');
    const clickIds = Object.fromEntries(
      [...VISIT_CLICK_IDS, ...OTHER_CLICK_IDS].map((n) => [n, clickValue(n)]),
    );
    const wfSet = await w.publish(
      w.admin,
      flow(w, ...ALL_CLICKS.map((n) => cond(`s_${n}`, click(n), 'is_set'))),
    );
    const wfEmpty = await w.publish(w.admin, flow(w, cond('e', click('gclid'), 'is_empty')));
    const full = await leadV(w, {
      ctwa: CTWA,
      visit: visit({ first: utm({ utm_source: 'google' }), clickIds, clickedAt: NOW_VISIT }),
    });
    const none = await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) });
    // a lead short of exactly one name: the condition on that name, and only it, fails
    const short: Record<string, { id: string }> = {};
    for (const n of ALL_CLICKS) {
      const { [n as keyof typeof clickIds]: _drop, ...rest } = clickIds;
      short[n] = await leadV(w, {
        ...(n === 'ctwa_clid' ? {} : { ctwa: CTWA }),
        visit: visit({ first: utm({ utm_source: 'google' }), clickIds: rest, clickedAt: NOW_VISIT }),
      });
    }
    await w.drain();
    expect(await verdict(w, wfSet, full.id)).toBe('completed/');
    expect(await verdict(w, wfSet, none.id)).toBe('exited/condition_false');
    for (const n of ALL_CLICKS)
      expect(await verdict(w, wfSet, (short[n] as { id: string }).id), `short of ${n}`).toBe(
        'exited/condition_false',
      );
    expect(await verdict(w, wfEmpty, none.id), 'a young lead with no gclid reads empty').toBe('completed/');
    expect(await verdict(w, wfEmpty, full.id)).toBe('exited/condition_false');
  }, 180_000);

  it('any operator that compares the value is refused at publish, with an answer that holds no value; typed text is refused; a click id is no URL value and a URL value is no click id', async () => {
    const w = await urlWorld('click-ops');
    const refused = async (c: Json) => outcome(w.publish(w.admin, flow(w, c)));
    for (const op of ['eq', 'neq', 'contains', 'not_contains']) {
      const r = await outcome(w.publish(w.admin, flow(w, cond('c', click('gclid'), op, { value: GCLID }))));
      expect(COMPARE_REFUSED, op).toContain((r as { code: string }).code);
    }
    for (const op of ['in', 'not_in'])
      expect(COMPARE_REFUSED, op).toContain(
        ((await refused(cond('c', click('msclkid'), op, { values: [GCLID, 'other'] }))) as { code: string })
          .code,
      );
    for (const op of ['gt', 'lt', 'gte', 'lte'])
      expect(COMPARE_REFUSED, op).toContain(
        ((await refused(cond('c', click('fbclid'), op, { value: '5' }))) as { code: string }).code,
      );
    // the whole answer of a refused comparison never repeats the typed click id
    const body = await refusal(
      w.publish(w.admin, flow(w, cond('c', click('gclid'), 'eq', { value: GCLID }))),
    );
    expect(body).not.toBe('accepted');
    expect(body).not.toContain(GCLID);
    // the control: the two allowed operators publish, on every one of the 18 names
    for (const op of ['is_set', 'is_empty'])
      expect(await refused(cond('c', click(ALL_CLICKS[0] as string), op)), op).toBe('accepted');
    expect(
      await outcome(
        w.publish(w.admin, flow(w, ...ALL_CLICKS.map((n) => cond(`e_${n}`, click(n), 'is_empty')))),
      ),
    ).toBe('accepted');
    expect(
      await outcome(
        w.publish(w.admin, flow(w, ...ALL_CLICKS.map((n) => cond(`s_${n}`, click(n), 'is_set')))),
      ),
    ).toBe('accepted');
    // a click id of another platform that the business does not keep is no fact: refused like a name nobody has
    const bare = await world(lab, 'click-unkept');
    const unkept = await outcome(bare.publish(bare.admin, flow(bare, cond('c', click('ttclid'), 'is_set'))));
    const nobody = await outcome(
      bare.publish(bare.admin, flow(bare, cond('c', click('no_such_click'), 'is_set'))),
    );
    expect(unkept).not.toBe('accepted');
    expect(unkept).toEqual(nobody);
    // a click id is never a URL value (it would read "empty" for ever); a URL name is no click id
    const asUrl = await refused(cond('c', first('gclid'), 'is_empty'));
    const asUnknown = await refused(cond('c', first('no_such_name_here'), 'is_empty'));
    expect(asUrl).toMatchObject({ code: 'unknown_field' });
    expect(asUrl).toEqual(asUnknown);
    expect(await refused(cond('c', latest('ctwa_clid'), 'is_set'))).toMatchObject({ code: 'unknown_field' });
    expect(await refused(cond('c', click('utm_source'), 'is_set'))).toMatchObject({ code: 'unknown_field' });
    expect(await refused(cond('c', click('no_such_click'), 'is_set'))).toMatchObject({
      code: 'unknown_field',
    });
  }, 120_000);

  it('the value is never compared even when a definition got in below the application: it does not act, whatever the id holds', async () => {
    const w = await urlWorld('click-planted');
    const base = await w.publish(w.admin, flow(w, cond('c', click('gclid'), 'is_set')));
    const ids = {
      held: await leadV(w, {
        visit: visit({
          first: utm({ utm_source: 'google' }),
          clickIds: { gclid: GCLID },
          clickedAt: NOW_VISIT,
        }),
      }),
    };
    await w.drain();
    expect(await verdict(w, base, ids.held.id), 'the control: "is there one" is true for this lead').toBe(
      'completed/',
    );
    const planted: [string, Json][] = [
      ['eq', cond('c', click('gclid'), 'eq', { value: GCLID })],
      ['contains', cond('c', click('gclid'), 'contains', { value: GCLID.slice(0, 6) })],
      ['in', cond('c', click('gclid'), 'in', { values: [GCLID] })],
    ];
    for (const [op, c] of planted) {
      const wf = await w.publish(w.admin, flow(w, cond('c', click('gclid'), 'is_set')));
      await w.plant(wf, flow(w, c));
      const l = await leadV(w, {
        visit: visit({
          first: utm({ utm_source: 'google' }),
          clickIds: { gclid: GCLID },
          clickedAt: NOW_VISIT,
        }),
      });
      await w.drain();
      expect(await w.done(wf, 'mark'), `${op}: a planted comparison of a click id must not act`).toBe(0);
      expect(
        (await w.runs(wf, l.id)).some((r) => r.state === 'completed'),
        op,
      ).toBe(false);
    }
  }, 180_000);
});

describe('nothing stored leaks (criterion: the value of a click id and a stored URL value are in no answer, history, log or audit)', () => {
  it('a true run, a false run and a blocked run leave neither a click id nor a stored URL value in any record of what happened, in the logs or in the answers of the run routes', async () => {
    const w = await urlWorld('leaks');
    const okFlow = await w.publish(
      w.admin,
      flow(
        w,
        cond('c1', click('gclid'), 'is_set'),
        cond('c2', click('ctwa_clid'), 'is_set'),
        cond('c3', first('utm_campaign'), 'contains', { value: 'implants' }),
        cond('c4', first('utm_campaign'), 'neq', { value: TYPED }),
      ),
    );
    const falseFlow = await w.publish(
      w.admin,
      flow(w, cond('c', first('utm_campaign'), 'contains', { value: TYPED })),
    );
    const blockedFlow = await w.publish(w.admin, flow(w, cond('c', first('ref_partner'), 'is_set')));
    const l = await leadV(w, {
      ctwa: CTWA,
      visit: visit({
        first: utm({ utm_source: 'google', utm_campaign: STORED_CAMPAIGN, ref_partner: 'p-secret-77' }),
        clickIds: { gclid: GCLID },
        clickedAt: NOW_VISIT,
      }),
    });
    await w.drain();
    // the name stops being kept: the third automation blocks and tells the administrators
    await setUrlState(w, 'ref_partner', 'ignored');
    lab.logLines.length = 0;
    await emitCreated(w, l.id);
    await w.drain();
    expect(await verdict(w, okFlow, l.id).then((v) => v.split(',')[0])).toBe('completed/');
    expect(await verdict(w, falseFlow, l.id).then((v) => v.split(',')[0])).toBe('exited/condition_false');
    expect(await verdict(w, blockedFlow, l.id)).toContain('blocked/blocked_unknown_field');

    const needles = [GCLID, CTWA, STORED_CAMPAIGN, 'p-secret-77', TYPED];
    const hits = await scan(w.tenant.tenantId, needles);
    const outside = Object.keys(hits).filter(
      (t) => !VISIT_HOMES.includes(t) && !['platform.workflow', 'platform.workflow_version'].includes(t),
    );
    expect(outside, `stored or typed values found in: ${JSON.stringify(hits)}`).toEqual([]);
    expect(
      Object.keys(hits).some((t) => VISIT_HOMES.includes(t)),
      'the scan sees the real homes',
    ).toBe(true);
    for (const line of lab.logLines)
      for (const n of [GCLID, CTWA, STORED_CAMPAIGN, 'p-secret-77']) expect(line).not.toContain(n);
    expect(
      (
        await w.q<{ n: number }>(
          'select count(*)::int as n from platform.workflow_run_step where tenant_id = $1',
        )
      )[0]?.n,
    ).toBeGreaterThan(8);

    const cookie = await session(w, [
      'workflows.view',
      'inquiries.view',
      'sensitive_data.view',
      'contacts.view',
    ]);
    for (const wf of [okFlow, falseFlow, blockedFlow]) {
      const list = await getText(cookie, `/v1/workflows/${wf}/runs`);
      expect(list.status).toBe(200);
      for (const n of [GCLID, CTWA, STORED_CAMPAIGN, 'p-secret-77']) expect(list.text).not.toContain(n);
      const ids = ((JSON.parse(list.text) as Json).data as { id: string }[]).map((r) => r.id);
      // a Setup on a name that is no longer kept cannot be read by anyone: its runs are not listed, which leaks nothing either
      if (wf !== blockedFlow)
        expect(ids.length, `runs listed for ${wf}: ${list.text.slice(0, 300)}`).toBeGreaterThan(0);
      for (const id of ids) {
        const one = await getText(cookie, `/v1/workflows/${wf}/runs/${id}`);
        expect(one.status).toBe(200);
        for (const n of [GCLID, CTWA, STORED_CAMPAIGN, 'p-secret-77']) expect(one.text).not.toContain(n);
      }
    }
  }, 180_000);
});

describe('rights (criterion: a viewer without the right learns nothing)', () => {
  it('a publisher without `inquiries.view` is refused with the answer of a name that does not exist; a publisher with it publishes the same condition', async () => {
    const w = await urlWorld('rights-publish');
    const blind = await w.member(FULL.filter((p) => p !== 'inquiries.view'));
    const conds = [
      cond('c', first('utm_source'), 'eq', { value: 'google' }),
      cond('c', latest('ref_partner'), 'is_empty'),
      cond('c', click('gclid'), 'is_set'),
    ];
    for (const c of conds) {
      const blindAnswer = await outcome(w.publish(blind, flow(w, c)));
      // the same condition on a name that does not exist: the answer a blind publisher must get, whatever the shape
      const unknownName = String(c.fact).startsWith('inquiry.click.')
        ? click('no_such_click')
        : first('no_such_name_here');
      const missing = await outcome(w.publish(w.admin, flow(w, { ...c, fact: unknownName })));
      expect(missing, `${String(c.fact)}: an unknown name is refused`).not.toBe('accepted');
      expect(blindAnswer, String(c.fact)).toEqual(missing);
      expect(await outcome(w.publish(w.admin, flow(w, c))), `${String(c.fact)} with the right`).toBe(
        'accepted',
      );
    }
  });

  it('a name mapped to a field that has its own right is no source for a publisher without that right (the answer of an unknown name); a planted condition never reads it as empty', async () => {
    const w = await urlWorld('rights-mapped');
    const vip = await w.newField('vip_kind', {
      type: 'choice',
      options: [{ label: 'Gold' }, { label: 'Silver' }],
    });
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
    const hidden = cond('c', first('ref_vip'), 'is_empty');
    const open = cond('c', first('ref_partner'), 'is_empty');
    const hiddenAnswer = await outcome(w.publish(w.admin, flow(w, hidden)));
    const unknownAnswer = await outcome(
      w.publish(w.admin, flow(w, cond('c', first('no_such_name_here'), 'is_empty'))),
    );
    expect(hiddenAnswer).toMatchObject({ code: 'unknown_field' });
    expect(hiddenAnswer).toEqual(unknownAnswer);
    expect(await outcome(w.publish(w.admin, flow(w, open))), 'the control: an open name publishes').toBe(
      'accepted',
    );
    // below the application: a definition that names it anyway must not say "empty" for a lead that holds a value
    const wf = await w.publish(w.admin, flow(w, open));
    await w.plant(wf, flow(w, hidden));
    const l = await leadV(w, { visit: visit({ first: utm({ ref_vip: 'gold-circle-7' }) }) });
    await emitCreated(w, l.id);
    await w.drain();
    expect(await w.done(wf, 'mark'), 'a value the runner may not see must not read as empty').toBe(0);
    expect(await verdict(w, wf, l.id)).not.toContain('completed');
  }, 120_000);

  it('the run list and a single run: a viewer without `inquiries.view` is shown nothing of a run that judged a URL value (404, some_hidden); a viewer with it sees the run', async () => {
    const w = await urlWorld('rights-runs');
    const wf = await w.publish(w.admin, flow(w, cond('c', first('utm_source'), 'eq', { value: 'google' })));
    const l = await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) });
    const n = await leadV(w, { visit: visit({ first: utm({ utm_source: 'bing' }) }) });
    await w.drain();
    const rows = await w.runs(wf);
    expect(rows).toHaveLength(2);
    const sighted = await session(w, ['workflows.view', 'inquiries.view']);
    const blind = await session(w, ['workflows.view']);
    const seen = (await getJson(sighted, `/v1/workflows/${wf}/runs`)).body;
    expect((seen.data as unknown[]).length, 'the control: a viewer with the right sees both runs').toBe(2);
    const hid = (await getJson(blind, `/v1/workflows/${wf}/runs`)).body;
    expect(hid.data).toEqual([]);
    expect(hid.some_hidden).toBe(true);
    const unknown = await getText(blind, `/v1/workflows/${wf}/runs/${uuidv7()}`);
    for (const r of rows) {
      const one = await getText(blind, `/v1/workflows/${wf}/runs/${r.id}`);
      expect(one.status).toBe(404);
      expect(one.text).toBe(unknown.text);
      expect((await getText(sighted, `/v1/workflows/${wf}/runs/${r.id}`)).status).toBe(200);
    }
    expect([l.id, n.id].length).toBe(2);
  }, 120_000);
});

describe('erasure (criterion: after an erasure no condition reads "empty")', () => {
  it('after the Contact is erased, every condition that would read empty or "not" BLOCKS (blocked_record_gone) and nothing acts; a live lead with the same shape is judged and acts', async () => {
    const w = await urlWorld('erased');
    const gone = await leadV(w, {
      ctwa: CTWA,
      visit: visit({
        first: utm({ utm_source: 'google' }),
        clickIds: { gclid: GCLID },
        clickedAt: NOW_VISIT,
      }),
    });
    const alive = await leadV(w); // nothing stored: every condition below is true for it
    await erase(w, gone.contactId);
    const flows: [string, Json][] = [
      ['first is_empty', cond('c', first('utm_campaign'), 'is_empty')],
      ['latest is_empty', cond('c', latest('utm_campaign'), 'is_empty')],
      ['first not_contains', cond('c', first('utm_source'), 'not_contains', { value: 'zzz' })],
      ['first neq', cond('c', first('utm_source'), 'neq', { value: 'zzz' })],
      ['first not_in', cond('c', first('utm_source'), 'not_in', { values: ['zzz'] })],
      ['click is_empty', cond('c', click('msclkid'), 'is_empty')],
    ];
    for (const [name, c] of flows) {
      const wf = await w.publish(w.admin, flow(w, c));
      await emitCreated(w, gone.id);
      await emitCreated(w, alive.id);
      await w.drain();
      expect(await verdict(w, wf, gone.id), `${name} on the erased lead`).toBe('blocked/blocked_record_gone');
      expect(await w.done(wf, 'mark'), `${name}: nothing acted for the erased one`).toBe(1); // the live lead only
      expect(await verdict(w, wf, alive.id), `${name}: the control, a live lead is judged`).toBe(
        'completed/',
      );
    }
  }, 180_000);

  it('a name that is no longer kept blocks (blocked_unknown_field) instead of reading empty; the same lead before the change was judged', async () => {
    const w = await urlWorld('unkept');
    const wf = await w.publish(w.admin, flow(w, cond('c', first('ref_partner'), 'is_empty')));
    const before = await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) });
    await w.drain();
    expect(await verdict(w, wf, before.id), 'the control: a kept name is judged').toBe('completed/');
    await setUrlState(w, 'ref_partner', 'ignored');
    const after = await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) });
    await w.drain();
    expect(await verdict(w, wf, after.id)).toBe('blocked/blocked_unknown_field');
    expect(await acted(w, after.id)).toBe(false);
  }, 120_000);
});

describe("isolation (another business's URL name is refused like an unknown one)", () => {
  it('a name kept only by business A is refused for business B with the answer of a name nobody has; both businesses publish their own names and see their own leads', async () => {
    const a = await world(lab, 'iso-a');
    const b = await world(lab, 'iso-b');
    await urlName(a, 'ref_only_a');
    await urlName(b, 'ref_only_b');
    const ownA = cond('c', first('ref_only_a'), 'is_set');
    const ownB = cond('c', first('ref_only_b'), 'is_set');
    const unknown = await outcome(b.publish(b.admin, flow(b, cond('c', first('ref_nobody_has'), 'is_set'))));
    expect(unknown).toMatchObject({ code: 'unknown_field' });
    expect(await outcome(b.publish(b.admin, flow(b, ownA)))).toEqual(unknown);
    expect(await outcome(a.publish(a.admin, flow(a, ownB)))).toEqual(unknown);
    // each business publishes its own name, and it judges its own lead
    const keep = new Set<string>([...STANDARD_URL_VALUES, 'ref_only_a', 'ref_only_b']);
    const wfA = await a.publish(a.admin, flow(a, ownA));
    const wfB = await b.publish(b.admin, flow(b, ownB));
    const la = await leadV(a, { visit: visit({ keep, first: utm({ ref_only_a: 'x1' }) }) });
    const lb = await leadV(b, { visit: visit({ keep, first: utm({ ref_only_b: 'y1' }) }) });
    await a.drain();
    await b.drain();
    expect(await verdict(a, wfA, la.id)).toBe('completed/');
    expect(await verdict(b, wfB, lb.id)).toBe('completed/');
    // a workflow of one business never answers for the other: its runs are not there for the other's viewer
    const viewB = await session(b, ['workflows.view', 'inquiries.view']);
    expect((await getText(viewB, `/v1/workflows/${wfA}/runs`)).status).toBe(404);
    expect((await getJson(viewB, `/v1/workflows/${wfB}/runs`)).body.data as unknown[]).toHaveLength(1);
  }, 120_000);
});

describe('ninety days (an "is empty" on a click id is answered only while none can have been deleted)', () => {
  it('a young lead without a click id reads empty; once the lead is old, a deleted click id BLOCKS and never reads empty (one never held reads empty, by the mark) (this test moves the clock on, so it is the last)', async () => {
    const w = await urlWorld('ninety');
    const young = await leadV(w, {
      visit: visit({ first: utm({ utm_source: 'google' }, new Date(lab.clock.now().getTime() - 5 * DAY)) }),
    });
    const had = await leadV(w, {
      visit: visit({
        first: utm({ utm_source: 'google' }),
        clickIds: { gclid: GCLID },
        clickedAt: lab.clock.now(),
      }),
    });
    const never = await leadV(w, { visit: visit({ first: utm({ utm_source: 'google' }) }) });
    const wfEmpty = await w.publish(w.admin, flow(w, cond('c', click('gclid'), 'is_empty')));
    const wfSet = await w.publish(w.admin, flow(w, cond('c', click('gclid'), 'is_set')));
    await w.drain();
    expect(await verdict(w, wfEmpty, young.id), 'young, none held: empty').toBe('completed/');
    expect(await verdict(w, wfEmpty, never.id)).toBe('completed/');
    expect(await verdict(w, wfSet, had.id), 'young, held: there is one').toBe('completed/');
    expect(await verdict(w, wfEmpty, had.id)).toBe('exited/condition_false');

    lab.clock.advance(95 * DAY);
    const cutoff = new Date(lab.clock.now().getTime() - 90 * DAY);
    const purged = await w.t.db.withTenant(w.tenant.tenantId, (tx) => purgeClickIds(tx, cutoff));
    expect(purged.purged, 'the real deletion ran and took the old click id').toBeGreaterThan(0);
    for (const l of [had, never]) await emitCreated(w, l.id);
    await w.drain();
    // a lead that had a click id never reads "empty" once it was deleted
    expect(
      (await verdict(w, wfEmpty, had.id)).split(',').pop() ?? '',
      'had one: deleted, not absent',
    ).toMatch(/^blocked\/blocked_/);
    expect((await verdict(w, wfSet, had.id)).split(',').pop() ?? '').not.toBe('completed/');
    // B6-0 (mark `had_click`, test/inquiry-had-click.test.ts): a lead that NEVER had one is known to be empty at any age
    expect((await verdict(w, wfEmpty, never.id)).split(',').pop() ?? '', 'never had one: empty').toBe(
      'completed/',
    );
    expect((await verdict(w, wfSet, never.id)).split(',').pop() ?? '').toBe('exited/condition_false');
  }, 180_000);
});
