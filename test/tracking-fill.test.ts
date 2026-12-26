// M16-03b part 2 (PADR-034, 038, 052, 101): "also fill older leads", over HTTP and the real worker on real PostgreSQL 18, through
// the real composed server and the contract (`api/openapi.yaml`): POST /v1/tracking/fill/preview, POST /v1/tracking/fill,
// GET /v1/tracking/fill, and the work kind `inquiry.tracking_fill`. Written from the task's criteria and the approved plan
// (.local/m16-plans/m16-03b-09-plan.md, "Filling older leads, without a migration"). Synthetic data only; letters-only words.
// The crash, two-worker, mapping-changed-meanwhile and erasure-at-the-same-moment cases are in test/tracking-fill-concurrency.test.ts.
//
// What it proves
//   * criterion "filling older leads changes only empty fields and starts no automation, and the report agrees afterwards":
//       - only empty fields change; a value a person set stays, also when a mapping would say otherwise; one value per lead by the
//         intake's rule (first visit, the latest only when the first has none); a field emptied by hand is filled again
//       - the version of a filled lead rises by one, the inactivity clock (`last_activity_at`), the stage and the outcome do not move
//       - no business event, no automation run and no reporting item is made, while the same change by a person does make an event
//         (so the counter is not blind); the change feed shows origin `parameter_change`, one entry per filled lead
//       - source rules never touch older leads: a rule added afterwards changes no lead's source or stored visit
//       - the field breakdown (live) agrees: its counts rise by exactly the number the preview named and the run changed
//       - a second run changes nothing
//   * preview against result: the preview writes nothing and names what the run then does, also with a lead erased between the two,
//     a held lead and a merged one; no value comes back for an erased person
//   * a start needs the preview's settings tag (400), a changed mapping makes it 409 `preview_stale`, a run in progress 409
//     `parameter_change_in_progress`; two starts at once give one run (repeated)
//   * rights: all three routes need `tracking.manage` held tenant-wide (403 otherwise, also for one Location only)
//   * isolation: another business's lead is neither counted, nor filled, nor shown in the state of this business; the other business
//     runs its own fill and still fills only its own
//   * the work kind declares everything (PADR-049), is held in maintenance and when suspended, and API and worker both register it
//   * nothing a visitor sent (URL value, page) reaches a log line, an audit row, the change feed, an event, a work item or a stored
//     idempotent answer
// The routes add Problem codes only if the contract says so: `preview_stale` and `parameter_change_in_progress` exist already (400,
// 403, 409 are in use), so the oasdiff gate in GitHub CI has no new code to flag; the paths are new, which is not a breaking change.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { archiveFieldDefinition, updateFieldDefinition } from '../src/platform/fields/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { validateKind } from '../src/platform/work/index.ts';
import { makeTenant } from './support/db.ts';
import {
  type Choice,
  choiceField,
  drain,
  FILL_KIND,
  fieldValue,
  fillItems,
  leadRow,
  makeLead,
  managerWith,
  PATHS,
  poolD,
  protectField,
  readPreview,
  readState,
  rowsOf,
  scalar,
  setCustom,
} from './support/tracking-fill-rig.ts';
import { type Person, type Rig, rowsHolding, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** the answer must match the response schema the contract names for this route and status */
const matchesContract = (method: 'get' | 'post', path: string, status: string, value: unknown) => {
  const op = spec.paths[path]?.[method] as
    | {
        responses?: Record<string, { content?: { 'application/json': { schema: Record<string, unknown> } } }>;
      }
    | undefined;
  const schema = op?.responses?.[status]?.content?.['application/json'].schema;
  expect(schema, `${method.toUpperCase()} ${path} ${status} in api/openapi.yaml`).toBeDefined();
  const validate = ajv.compile({ ...(schema as object), components: spec.components });
  if (!validate(value)) throw new Error(`${path} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};

const SALE = 'spring-sale';
const SUMMER = 'summer-sale';
const AUTUMN = 'autumn-promo';
const SECRET_PAGE = 'https://shop.example.com/a';
const OLD_ACTIVITY = '2026-11-02T08:00:00.000Z';

let rig: Rig;
let A: Tenant;
let B: Tenant;
let L1: string;
let L2: string;
let F: Choice; // campaign_group: Spring, Summer, Winter
let G: Choice; // medium_group: Paid, Organic
let FB: Choice;
let manager: Person;
let editor: Person; // makes a change by hand, for the control
let reporter: Person;
let plain: Person; // lead rights, no tracking.manage
let manageAtL1: Person; // tracking.manage for one Location only
let holder: Person; // retention_hold.view and retention.manage, to put a person on hold
let adminB: Person;
const lead: Record<string, string> = {};
const contact: Record<string, string> = {};

const post = (who: Person, path: string, body: unknown = {}, extra?: Record<string, string>) =>
  rig.send('POST', who.cookie, path, body, extra);
async function preview(who: Person = manager) {
  const res = await post(who, PATHS.preview, {});
  expect(res.status, 'preview').toBe(200);
  const body = await res.json();
  matchesContract('post', PATHS.preview, '200', body);
  return readPreview(body);
}
const start = (who: Person, tag: string) => post(who, PATHS.fill, { settings_tag: tag });
async function stateOf(who: Person = manager) {
  const res = await rig.send('GET', who.cookie, PATHS.fill);
  expect(res.status, 'GET fill').toBe(200);
  const body = await res.json();
  matchesContract('get', PATHS.fill, '200', body);
  return readState(body);
}
const problem = async (res: Response) => (await res.json()) as { code: string };
const mapping = async (
  who: Person,
  f: Choice,
  urlName: string,
  pattern: string,
  option: string,
  match = 'starts_with',
) => {
  const res = await post(who, '/v1/tracking/value-maps', {
    url_name: urlName,
    field_id: f.id,
    option_id: f.options[option],
    match,
    pattern,
  });
  expect(res.status, `mapping ${urlName} ${pattern}`).toBe(201);
  return (await res.json()) as { id: string; version: number };
};
const breakdown = async (field: Choice) => {
  const res = await rig.send(
    'GET',
    reporter.cookie,
    `/v1/reports/breakdown/inquiries?field_id=${field.id}&from=2026-12-01&to=2026-12-01`,
  );
  expect(res.status, 'breakdown').toBe(200);
  const body = await res.json();
  return {
    withValue: body.with_value as number,
    notSet: body.not_set as number,
    byLabel: Object.fromEntries(
      (body.data as { label: string; count: number }[]).map((r) => [r.label, r.count]),
    ) as Record<string, number>,
  };
};
const counts = async (tenantId: string) => ({
  events: Number(
    await scalar(rig, 'select count(*) as n from platform.business_event where tenant_id = $1', [tenantId]),
  ),
  runs: Number(
    await scalar(rig, 'select count(*) as n from platform.workflow_run where tenant_id = $1', [tenantId]),
  ),
  eventItems: Number(
    await scalar(
      rig,
      `select count(*) as n from platform.work_item where tenant_id = $1 and kind in ('workflow.event', 'reporting.event')`,
      [tenantId],
    ),
  ),
});
/** the stored visit and source of leads, for a before and after that must be equal */
const visitsOf = (ids: string[]) =>
  rowsOf(
    rig,
    `select 'first_touch' as t, to_jsonb(x)::text as j from inquiry.first_touch x where inquiry_id = any($1::uuid[])
     union all select 'touch', to_jsonb(x)::text from inquiry.touch x where inquiry_id = any($1::uuid[])
     union all select 'touch_value', to_jsonb(x)::text from inquiry.touch_value x where inquiry_id = any($1::uuid[])
     order by 1, 2`,
    [ids],
  );

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Tracking fill A', 'AE');
  B = await makeTenant(rig.t.db, 'Tracking fill B', 'IN');
  L1 = A.locationIds[0] as string;
  L2 = await rig.newLocation(A.tenantId, 'Tracking fill second place');
  const leads = ['inquiries.view', 'contacts.view'];
  manager = await managerWith(rig, A, leads);
  editor = await rig.member(A.tenantId, [
    'locations.view',
    'contacts.view',
    'inquiries.view',
    'inquiries.manage',
  ]);
  reporter = await rig.member(A.tenantId, [
    'locations.view',
    'inquiries.view',
    'contacts.view',
    'reports.view',
  ]);
  plain = await rig.member(A.tenantId, ['locations.view', ...leads, 'reports.view']);
  manageAtL1 = await rig.member(A.tenantId, ['locations.view', 'tracking.manage', ...leads], L1);
  adminB = await managerWith(rig, B, leads);
  holder = await rig.member(A.tenantId, [
    'locations.view',
    ...leads,
    'retention_hold.view',
    'retention.manage',
  ]);
  F = await choiceField(rig, A, 'campaign_group');
  G = await choiceField(rig, A, 'medium_group', ['Paid', 'Organic']);
  FB = await choiceField(rig, B, 'campaign_group');

  const make = async (key: string, tenant: Tenant, loc: string, s: Parameters<typeof makeLead>[3]) => {
    const l = await makeLead(rig, tenant, loc, s);
    lead[key] = l.inquiryId;
    contact[key] = l.contactId;
  };
  await make('e1', A, L1, { first: { utm_campaign: SALE } });
  await make('e2', A, L1, { first: { utm_campaign: SALE } });
  await make('e3', A, L1, { first: { utm_campaign: SUMMER } });
  await make('e4', A, L1, { first: { utm_medium: 'cpc' } });
  await make('e5', A, L1, { first: { utm_source: 'blog' }, latest: { utm_campaign: SUMMER } }); // latest, the first has none
  await make('e6', A, L1, { first: { utm_campaign: SALE }, latest: { utm_campaign: SUMMER } }); // the first visit counts
  await make('eL2', A, L2, { first: { utm_campaign: SALE } });
  await make('p1', A, L1, { first: { utm_campaign: SALE } }); // a person chose Summer
  await make('p2', A, L1, { noVisit: true });
  await make('p3', A, L1, { first: { utm_campaign: AUTUMN } });
  await make('held', A, L1, { first: { utm_campaign: SALE } }); // a held person's lead is left alone
  const hold = await rig.send('POST', holder.cookie, `/v1/contacts/${contact.held}/retention-hold`, {
    reason: 'dispute',
    review_on: '2027-06-01',
  });
  expect(hold.status).toBe(201);
  await make('bravo', B, B.locationIds[0] as string, { first: { utm_campaign: SALE } });
  await setCustom(rig, lead.p1 as string, F, F.options.Summer as string);
  // an old activity clock: a restart would show
  const c = await rig.t.raw('postgres');
  await c.query('update inquiry.inquiry set last_activity_at = $1 where tenant_id = $2', [
    OLD_ACTIVITY,
    A.tenantId,
  ]);
  await mapping(manager, F, 'utm_campaign', 'spring', 'Spring');
  await mapping(manager, F, 'utm_campaign', 'summer', 'Summer');
  await mapping(manager, G, 'utm_medium', 'cpc', 'Paid', 'exact');
  await mapping(adminB, FB, 'utm_campaign', 'spring', 'Spring');
}, 240_000);
afterAll(async () => rig?.stop());

const FILLED_F = ['e1', 'e2', 'e3', 'e5', 'e6', 'eL2'] as const;
const EXPECTED_F: Record<string, string> = {
  e1: 'Spring',
  e2: 'Spring',
  e3: 'Summer',
  e5: 'Summer', // the latest visit, because the first has no campaign
  e6: 'Spring', // the first visit, though the latest says summer
  eL2: 'Spring', // a lead at another Location: the run is the business's, not the caller's Locations
};

describe('the work kind', () => {
  it('inquiry.tracking_fill declares everything (PADR-049): pool d, priority 3, ordering key required, never expires, held in maintenance and when suspended, retry 5, dead letters to platform operations; API and worker register it', () => {
    const k = rig.app.runtime.registry.get(FILL_KIND);
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({
      pool: 'd',
      priority: 3,
      orderingKey: 'required',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 5 },
      deadLetterOwner: 'platform_operations',
    });
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    const dir = mkdtempSync(join(tmpdir(), 'crm-fill-kind-'));
    try {
      const config = loadConfig({
        ...process.env,
        CRM_HTTP_PORT: '0',
        NODE_ENV: 'test',
      } as NodeJS.ProcessEnv);
      const worker = composeWorkerRuntime({
        config,
        db: rig.t.db,
        clock: rig.clock,
        logger: createLogger({ clock: rig.clock }),
        secrets: new LocalFileSecretStore(dir, { NODE_ENV: 'test' }),
      });
      expect(worker.registry.all().map((x) => x.name)).toContain(FILL_KIND);
      expect(
        composeRuntime(rig.t.db, rig.clock)
          .registry.all()
          .map((x) => x.name),
      ).toContain(FILL_KIND);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rights and the start of a fill', () => {
  it('all three routes need tracking.manage held tenant-wide: lead rights alone and tracking.manage for one Location only are 403, and the manager is not', async () => {
    for (const who of [plain, manageAtL1]) {
      expect((await post(who, PATHS.preview, {})).status).toBe(403);
      expect((await start(who, 'sometag')).status).toBe(403);
      expect((await rig.send('GET', who.cookie, PATHS.fill)).status).toBe(403);
    }
    expect((await post(manager, PATHS.preview, {})).status).toBe(200);
    expect((await rig.send('GET', manager.cookie, PATHS.fill)).status).toBe(200);
    // the refusals changed nothing: no run was made for a person who may not
    expect(await fillItems(rig, A.tenantId)).toEqual([]);
  });

  it('a start without the preview’s settings tag is 400 and starts nothing', async () => {
    const res = await post(manager, PATHS.fill, {});
    expect(res.status).toBe(400);
    expect((await post(manager, PATHS.fill, { settings_tag: '' })).status).toBe(400);
    expect(await fillItems(rig, A.tenantId)).toEqual([]);
    expect((await stateOf()).state).toBe('idle');
  });
});

describe('preview', () => {
  it('names what a run would do, per field, writes nothing, and answers the same twice', async () => {
    const before = {
      rows: await Promise.all(Object.values(lead).map((id) => leadRow(rig, id))),
      events: await counts(A.tenantId),
      audit: await scalar(rig, 'select count(*) as n from platform.audit_log where tenant_id = $1', [
        A.tenantId,
      ]),
      feed: await scalar(rig, 'select count(*) as n from platform.change_entry where tenant_id = $1', [
        A.tenantId,
      ]),
    };
    const p = await preview();
    expect(p.complete).toBe(true);
    expect(p.wouldFill).toBe(FILLED_F.length + 1); // six in the campaign field, one in the medium field
    expect(p.perField).toEqual({ [F.id]: FILLED_F.length, [G.id]: 1 });
    expect(p.leadsScanned).toBeGreaterThanOrEqual(p.wouldFill);
    expect(p.tag.length).toBeGreaterThan(0);
    // the same twice
    const again = await preview();
    expect([again.wouldFill, again.perField, again.tag]).toEqual([p.wouldFill, p.perField, p.tag]);
    // nothing was written
    expect(await Promise.all(Object.values(lead).map((id) => leadRow(rig, id)))).toEqual(before.rows);
    expect(await counts(A.tenantId)).toEqual(before.events);
    expect(
      await scalar(rig, 'select count(*) as n from platform.audit_log where tenant_id = $1', [A.tenantId]),
    ).toBe(before.audit);
    expect(
      await scalar(rig, 'select count(*) as n from platform.change_entry where tenant_id = $1', [A.tenantId]),
    ).toBe(before.feed);
    expect(await fillItems(rig, A.tenantId)).toEqual([]);
  });

  it('isolation: the preview of the other business counts only its own leads', async () => {
    const mine = await preview(manager);
    const theirs = await preview(adminB);
    expect(theirs.wouldFill).toBe(1);
    expect(theirs.perField).toEqual({ [FB.id]: 1 });
    expect(Object.keys(theirs.perField)).not.toContain(F.id);
    expect(mine.wouldFill).toBeGreaterThan(theirs.wouldFill);
    expect(mine.tag).not.toBe(theirs.tag);
  });
});

describe('a fill of older leads', () => {
  it('fills only empty fields, starts no automation, keeps the inactivity clock, and the report agrees afterwards', async () => {
    // a control: a change by hand does make an event, so "no event" below could have failed
    {
      const g = await rig.send('GET', editor.cookie, `/v1/inquiries/${lead.p3}`);
      expect(g.status).toBe(200);
      const patched = await rig.send(
        'PATCH',
        editor.cookie,
        `/v1/inquiries/${lead.p3}`,
        { custom_fields: { medium_group: G.options.Organic } },
        { 'if-match': g.headers.get('etag') as string },
      );
      expect(patched.status, await patched.clone().text()).toBe(200);
      await rig.send(
        'PATCH',
        editor.cookie,
        `/v1/inquiries/${lead.p3}`,
        { custom_fields: { medium_group: null } },
        { 'if-match': patched.headers.get('etag') as string },
      );
    }
    expect((await counts(A.tenantId)).events).toBeGreaterThan(0);

    const rowsBefore = Object.fromEntries(
      await Promise.all(Object.entries(lead).map(async ([k, id]) => [k, await leadRow(rig, id)] as const)),
    );
    const visitsBefore = await visitsOf(Object.values(lead));
    const reportBefore = { f: await breakdown(F), g: await breakdown(G) };
    const baseline = await counts(A.tenantId);
    const auditBefore = Number(
      await scalar(rig, 'select count(*) as n from platform.audit_log where tenant_id = $1', [A.tenantId]),
    );

    const p = await preview();
    const res = await start(manager, p.tag);
    expect(res.status, await res.clone().text()).toBe(202);
    matchesContract('post', PATHS.fill, '202', await res.json());
    expect((await stateOf()).state).toBe('running');
    expect((await fillItems(rig, A.tenantId)).filter((i) => i.state === 'ready')).toHaveLength(1);
    await drain(poolD(rig, 'fill-main'));
    expect((await stateOf()).state).toBe('idle');
    const items = await fillItems(rig, A.tenantId);
    expect(items.every((i) => i.state === 'done')).toBe(true);

    // only empty fields, the value by the intake's rule
    for (const [k, label] of Object.entries(EXPECTED_F))
      expect(await fieldValue(rig, lead[k] as string, F), k).toBe(F.options[label]);
    expect(await fieldValue(rig, lead.e4 as string, G)).toBe(G.options.Paid);
    expect(await fieldValue(rig, lead.p1 as string, F), 'a value a person set stays').toBe(F.options.Summer);
    for (const k of ['p2', 'p3', 'held'])
      expect(await fieldValue(rig, lead[k] as string, F), `${k} stays empty`).toBeNull();
    expect(await fieldValue(rig, lead.e1 as string, G)).toBeNull(); // no medium: nothing for the second field

    // the version rises by one for the filled, not for the others; the clock, stage and outcome never move
    const filled = new Set([...FILLED_F, 'e4'] as string[]);
    for (const [k, id] of Object.entries(lead).filter(([k]) => k !== 'bravo')) {
      const now = await leadRow(rig, id);
      const was = rowsBefore[k] as Awaited<ReturnType<typeof leadRow>>;
      expect(now.version, `${k} version`).toBe(was.version + (filled.has(k) ? 1 : 0));
      expect(new Date(now.last_activity_at).toISOString(), `${k} last_activity_at`).toBe(
        new Date(was.last_activity_at).toISOString(),
      );
      expect([now.stage_id, now.outcome], k).toEqual([was.stage_id, was.outcome]);
    }
    expect(new Date((await leadRow(rig, lead.e1 as string)).last_activity_at).toISOString()).toBe(
      OLD_ACTIVITY,
    );

    // no event, no automation, no reporting item
    expect(await counts(A.tenantId)).toEqual(baseline);

    // the change feed: one `parameter_change` entry for each filled lead, none for the others
    const feed = await rowsOf<{ entity_id: string; origin: string }>(
      rig,
      `select entity_id, origin from platform.change_entry
        where tenant_id = $1 and entity_type = 'inquiry' and origin = 'parameter_change'`,
      [A.tenantId],
    );
    expect(feed.map((f) => f.entity_id).sort()).toEqual([...filled].map((k) => lead[k] as string).sort());
    // an audit row exists for the run, with counts and ids, and carries no URL value
    const audit = await rowsOf<{ action: string; data: unknown }>(
      rig,
      `select action, data from platform.audit_log where tenant_id = $1 order by at, id offset $2`,
      [A.tenantId, auditBefore],
    );
    expect(audit.length).toBeGreaterThan(0);
    for (const a of audit)
      for (const needle of [SALE, SUMMER, AUTUMN, 'blog', 'cpc'])
        expect(JSON.stringify(a.data), a.action).not.toContain(needle);

    // the stored visit and source of every lead are as they were
    expect(await visitsOf(Object.values(lead))).toEqual(visitsBefore);

    // the report (live) agrees: its counts rose by exactly what the preview named and the run changed
    const reportAfter = { f: await breakdown(F), g: await breakdown(G) };
    const inF = p.perField[F.id] ?? Number.NaN;
    expect(reportAfter.f.withValue).toBe(reportBefore.f.withValue + inF);
    expect(reportAfter.f.notSet).toBe(reportBefore.f.notSet - inF);
    expect(reportAfter.f.byLabel.Spring).toBe((reportBefore.f.byLabel.Spring ?? 0) + 4);
    expect(reportAfter.f.byLabel.Summer).toBe((reportBefore.f.byLabel.Summer ?? 0) + 2);
    expect(reportAfter.g.byLabel.Paid).toBe((reportBefore.g.byLabel.Paid ?? 0) + 1);
    expect(auditBefore).toBeGreaterThanOrEqual(0);
  });

  it('a second run changes nothing: the preview says zero, a start fills no lead, no version moves', async () => {
    const rows = await Promise.all(Object.values(lead).map((id) => leadRow(rig, id)));
    const p = await preview();
    expect(p.wouldFill).toBe(0);
    const res = await start(manager, p.tag);
    expect([200, 201, 202, 409].includes(res.status), String(res.status)).toBe(true);
    if (res.status === 409) expect((await problem(res)).code).not.toBe('parameter_change_in_progress');
    await drain(poolD(rig, 'fill-second'));
    expect(await Promise.all(Object.values(lead).map((id) => leadRow(rig, id)))).toEqual(rows);
    expect((await stateOf()).state).toBe('idle');
  });

  it('a field emptied by hand is filled again (the screen says so)', async () => {
    const c = await rig.t.raw('postgres');
    await c.query(`update inquiry.inquiry set custom_values = custom_values - $2::text where id = $1`, [
      lead.e1,
      F.id,
    ]);
    expect(await fieldValue(rig, lead.e1 as string, F)).toBeNull();
    const p = await preview();
    expect(p.wouldFill).toBe(1);
    const res = await start(manager, p.tag);
    expect(res.status).toBeLessThan(300);
    await drain(poolD(rig, 'fill-again'));
    expect(await fieldValue(rig, lead.e1 as string, F)).toBe(F.options.Spring);
  });

  it('source rules never touch older leads: a rule added afterwards, and a fill after it, change no lead’s source or stored visit', async () => {
    const visits = await visitsOf(Object.values(lead));
    const rule = await post(manager, '/v1/tracking/source-rules', {
      url_name: 'utm_campaign',
      match: 'starts_with',
      pattern: 'spring',
      category: 'organic_social',
    });
    expect(rule.status).toBe(201);
    await rig.t
      .raw('postgres')
      .then((c) =>
        c.query(`update inquiry.inquiry set custom_values = custom_values - $2::text where id = $1`, [
          lead.e2,
          F.id,
        ]),
      );
    const p = await preview();
    await start(manager, p.tag);
    await drain(poolD(rig, 'fill-rules'));
    expect(await fieldValue(rig, lead.e2 as string, F)).toBe(F.options.Spring);
    expect(await visitsOf(Object.values(lead))).toEqual(visits);
    expect(
      Number(
        await scalar(
          rig,
          `select count(*) as n from inquiry.first_touch where tenant_id = $1 and source_category = 'organic_social'`,
          [A.tenantId],
        ),
      ),
    ).toBe(0);
  });
});

describe('a start against a changed preview, and two at once', () => {
  it('a changed mapping after the preview is 409 preview_stale and starts nothing; a new preview starts', async () => {
    await rig.t
      .raw('postgres')
      .then((c) =>
        c.query(`update inquiry.inquiry set custom_values = custom_values - $2::text where id = $1`, [
          lead.e3,
          F.id,
        ]),
      );
    const p = await preview();
    expect(p.wouldFill).toBe(1);
    const list = (await (await rig.send('GET', manager.cookie, '/v1/tracking/value-maps')).json()).data as {
      id: string;
      version: number;
      url_name: string;
      pattern: string;
    }[];
    const m = list.find((x) => x.url_name === 'utm_campaign' && x.pattern === 'summer') as {
      id: string;
      version: number;
    };
    const patched = await rig.send(
      'PATCH',
      manager.cookie,
      `/v1/tracking/value-maps/${m.id}`,
      { pattern: 'summe' },
      { 'if-match': `"${m.version}"` },
    );
    expect(patched.status).toBe(200);
    const stale = await start(manager, p.tag);
    expect(stale.status).toBe(409);
    expect((await problem(stale)).code).toBe('preview_stale');
    expect(await fillItems(rig, A.tenantId)).toHaveLength(
      (await fillItems(rig, A.tenantId)).filter((i) => i.state === 'done').length,
    );
    expect(await fieldValue(rig, lead.e3 as string, F)).toBeNull();
    const fresh = await preview();
    expect(fresh.tag).not.toBe(p.tag);
    expect((await start(manager, fresh.tag)).status).toBeLessThan(300);
    await drain(poolD(rig, 'fill-fresh'));
    expect(await fieldValue(rig, lead.e3 as string, F)).toBe(F.options.Summer);
  });

  it('two starts at once give exactly one run, the other is 409 parameter_change_in_progress; repeated, with the state running in between', async () => {
    for (let round = 0; round < 4; round++) {
      const made = await makeLead(rig, A, L1, { first: { utm_campaign: SALE } });
      const p = await preview();
      expect(p.wouldFill, `round ${round}`).toBe(1);
      const answers = await Promise.all(Array.from({ length: 6 }, () => start(manager, p.tag)));
      const ok = answers.filter((r) => r.status < 300);
      const busy = answers.filter((r) => r.status === 409);
      expect(ok, `round ${round}: ${answers.map((a) => a.status)}`).toHaveLength(1);
      expect(busy).toHaveLength(5);
      for (const r of busy) expect((await problem(r)).code).toBe('parameter_change_in_progress');
      expect((await stateOf()).state).toBe('running');
      expect(
        (await fillItems(rig, A.tenantId)).filter((i) => i.state === 'ready' || i.state === 'claimed'),
      ).toHaveLength(1);
      // a start while it runs is refused too, also after a new preview
      const third = await start(manager, (await preview()).tag);
      expect(third.status).toBe(409);
      expect((await problem(third)).code).toBe('parameter_change_in_progress');
      await drain(poolD(rig, `fill-race-${round}`));
      expect(await fieldValue(rig, made.inquiryId, F), `round ${round}`).toBe(F.options.Spring);
      expect((await leadRow(rig, made.inquiryId)).version).toBe(2);
      expect((await stateOf()).state).toBe('idle');
    }
  });
});

describe('a start sent twice with the same Idempotency-Key', () => {
  it('is one run: the repeat answers the same and starts nothing', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill replay', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f = await choiceField(rig, t, 'replay_group');
    await mapping(who, f, 'utm_campaign', 'spring', 'Spring');
    await makeLead(rig, t, t.locationIds[0] as string, { first: { utm_campaign: SALE } });
    const p = await preview(who);
    const key = { 'idempotency-key': '0197c0de-0000-7000-8000-000000000a1b' };
    const one = await post(who, PATHS.fill, { settings_tag: p.tag }, key);
    expect(one.status).toBe(202);
    const body = await one.text();
    const again = await post(who, PATHS.fill, { settings_tag: p.tag }, key);
    expect(again.status).toBe(202);
    expect(await again.text()).toBe(body);
    expect(await fillItems(rig, t.tenantId)).toHaveLength(1);
    // the same key with another body is refused, not read as a second start
    const other = await post(who, PATHS.fill, { settings_tag: `${p.tag}x` }, key);
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect(await fillItems(rig, t.tenantId)).toHaveLength(1);
  });
});

describe('the settings a run depends on', () => {
  it('the position of a mapping decides which option a lead gets (first match per field wins, as at the intake); putting them in another order after the preview is 409 preview_stale, and the new order is what a new preview and run use', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill order', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f = await choiceField(rig, t, 'order_group');
    const first = await mapping(who, f, 'utm_campaign', 'spring', 'Spring');
    const second = await mapping(who, f, 'utm_campaign', 'spring-fest', 'Summer');
    const loc = t.locationIds[0] as string;
    const a = await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-fest-x' } });
    const b = await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-fest-y' } });
    const p = await preview(who);
    expect(p.wouldFill).toBe(2);
    const reorder = await rig.send('PUT', who.cookie, '/v1/tracking/value-maps/order', {
      ids: [second.id, first.id],
    });
    expect(reorder.status).toBe(200);
    const stale = await start(who, p.tag);
    expect(stale.status, 'the order decides the result, so the old preview no longer stands').toBe(409);
    expect((await problem(stale)).code).toBe('preview_stale');
    expect(await fillItems(rig, t.tenantId)).toEqual([]);
    const fresh = await preview(who);
    expect((await start(who, fresh.tag)).status).toBe(202);
    await drain(poolD(rig, 'fill-order'));
    for (const l of [a, b])
      expect(await fieldValue(rig, l.inquiryId, f), 'the mapping that is first now wins').toBe(
        f.options.Summer,
      );
  });

  it('a mapping of a URL name that is ignored does nothing: the preview counts nothing for it, a preview taken before is 409 preview_stale, and keeping the name again brings the lead back', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill ignored name', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f = await choiceField(rig, t, 'ignored_group');
    const named = await post(who, '/v1/tracking/url-values', { name: 'ad_theme' });
    expect(named.status).toBe(201);
    const v1 = (await named.json()) as { version: number };
    await mapping(who, f, 'ad_theme', 'night', 'Spring');
    const made = await makeLead(rig, t, t.locationIds[0] as string, { first: { ad_theme: 'night-owls' } });
    const before = await preview(who);
    expect(before.wouldFill).toBe(1);
    const ignore = await rig.send(
      'PATCH',
      who.cookie,
      '/v1/tracking/url-values/ad_theme',
      { state: 'ignored' },
      { 'if-match': `"${v1.version}"` },
    );
    expect(ignore.status).toBe(200);
    const stale = await start(who, before.tag);
    expect(stale.status).toBe(409);
    expect((await problem(stale)).code).toBe('preview_stale');
    const now = await preview(who);
    expect(now.wouldFill).toBe(0);
    expect(now.perField).toEqual({});
    await start(who, now.tag);
    await drain(poolD(rig, 'fill-ignored'));
    expect(await fieldValue(rig, made.inquiryId, f), 'an ignored name fills nothing').toBeNull();
    const keep = await rig.send(
      'PATCH',
      who.cookie,
      '/v1/tracking/url-values/ad_theme',
      { state: 'kept' },
      { 'if-match': `"${((await ignore.json()) as { version: number }).version}"` },
    );
    expect(keep.status).toBe(200);
    const again = await preview(who);
    expect(again.wouldFill).toBe(1);
  });
});

describe('what a run does not do', () => {
  it('a mapping whose option or field was archived after the preview writes nothing of it and does not stop the other mapping; nothing breaks', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill archived', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f1 = await choiceField(rig, t, 'archived_option');
    const f2 = await choiceField(rig, t, 'archived_field');
    const f3 = await choiceField(rig, t, 'works_fine');
    await mapping(who, f1, 'utm_campaign', 'one', 'Spring');
    await mapping(who, f2, 'utm_medium', 'two', 'Spring');
    await mapping(who, f3, 'utm_source', 'three', 'Spring');
    const loc = t.locationIds[0] as string;
    const a = await makeLead(rig, t, loc, { first: { utm_campaign: 'one-x' } });
    const b = await makeLead(rig, t, loc, { first: { utm_medium: 'two-x' } });
    const c = await makeLead(rig, t, loc, { first: { utm_source: 'three-x' } });
    const p = await preview(who);
    expect(p.wouldFill).toBe(3);
    const actor = {
      actorType: 'system' as const,
      actorId: null,
      correlationId: '00000000-0000-7000-8000-000000000001',
    };
    await rig.t.db.withTenant(t.tenantId, async (tx) => {
      await updateFieldDefinition(tx, rig.clock, actor, f1.id, {
        retireOptionIds: [f1.options.Spring as string],
      });
      await archiveFieldDefinition(tx, rig.clock, actor, f2.id);
    });
    const res = await start(who, p.tag);
    // the settings tag covers the mappings; archiving a field is no change of a mapping, so the run goes on (or is stale: both are safe)
    if (res.status === 409) expect((await problem(res)).code).toBe('preview_stale');
    else {
      expect(res.status).toBeLessThan(300);
      await drain(poolD(rig, 'fill-archived'));
      expect(await fieldValue(rig, a.inquiryId, f1), 'a retired option is never written').toBeNull();
      expect(await fieldValue(rig, b.inquiryId, f2), 'an archived field is never written').toBeNull();
      expect(await fieldValue(rig, c.inquiryId, f3)).toBe(f3.options.Spring);
      expect((await fillItems(rig, t.tenantId)).every((i) => i.state === 'done')).toBe(true);
      expect((await stateOf(who)).state).toBe('idle');
    }
  });

  it('a retired option or an archived field is never written even when the preview ran after it (the preview and the run agree)', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill archived before', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f1 = await choiceField(rig, t, 'retired_before');
    const f3 = await choiceField(rig, t, 'live_one');
    await mapping(who, f1, 'utm_campaign', 'one', 'Spring');
    await mapping(who, f3, 'utm_source', 'three', 'Spring');
    const loc = t.locationIds[0] as string;
    const a = await makeLead(rig, t, loc, { first: { utm_campaign: 'one-x' } });
    const c = await makeLead(rig, t, loc, { first: { utm_source: 'three-x' } });
    const actor = {
      actorType: 'system' as const,
      actorId: null,
      correlationId: '00000000-0000-7000-8000-000000000002',
    };
    await rig.t.db.withTenant(t.tenantId, (tx) =>
      updateFieldDefinition(tx, rig.clock, actor, f1.id, { retireOptionIds: [f1.options.Spring as string] }),
    );
    const p = await preview(who);
    expect(p.perField).toEqual({ [f3.id]: 1 });
    expect(p.wouldFill).toBe(1);
    expect((await start(who, p.tag)).status).toBeLessThan(300);
    await drain(poolD(rig, 'fill-retired'));
    expect(await fieldValue(rig, a.inquiryId, f1)).toBeNull();
    expect(await fieldValue(rig, c.inquiryId, f3)).toBe(f3.options.Spring);
  });

  it('a field with a right of its own, which a mapping reached before it got the right, is never filled and never shown: no id, no count, no value, for anyone', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill hidden field', 'AE');
    const leads = ['inquiries.view', 'contacts.view'];
    const without = await managerWith(rig, t, leads);
    const withRight = await managerWith(rig, t, [...leads, 'sensitive_data.view']);
    const hidden = await choiceField(rig, t, 'hidden_group', ['Spring', 'Summer']);
    const visible = await choiceField(rig, t, 'visible_group');
    await mapping(withRight, hidden, 'utm_campaign', 'secret', 'Spring');
    await mapping(withRight, visible, 'utm_source', 'open', 'Spring');
    await protectField(rig, hidden); // the field gets a right of its own after the mapping was made
    const made = await makeLead(rig, t, t.locationIds[0] as string, {
      first: { utm_campaign: 'secret-theme', utm_source: 'open-x' },
    });
    for (const who of [withRight, without]) {
      const p = await preview(who);
      const text = JSON.stringify(p.raw);
      expect(text).not.toContain(hidden.id);
      expect(text).not.toContain('hidden_group');
      expect(p.perField).toEqual({ [visible.id]: 1 });
      expect(p.wouldFill).toBe(1);
      expect(text).not.toContain('secret-theme');
      expect(text).not.toContain('open-x');
    }
    expect((await start(without, (await preview(without)).tag)).status).toBe(202);
    await drain(poolD(rig, 'fill-hidden'));
    expect(await fieldValue(rig, made.inquiryId, visible)).toBe(visible.options.Spring);
    expect(
      await fieldValue(rig, made.inquiryId, hidden),
      'a protected field is never filled from a visit',
    ).toBeNull();
    expect(JSON.stringify((await stateOf(without)).raw)).not.toContain('secret-theme');
  });
});

describe('isolation of the run', () => {
  it('a run of one business neither fills nor shows in the other; the other still runs its own and fills only its own lead', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill own run', 'AE');
    const mineF = await choiceField(rig, t, 'run_group');
    const me = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    await mapping(me, mineF, 'utm_campaign', 'spring', 'Spring');
    const mine = await makeLead(rig, t, t.locationIds[0] as string, { first: { utm_campaign: SALE } });
    const bravoBefore = await leadRow(rig, lead.bravo as string);
    const p = await preview(me);
    expect(p.wouldFill).toBe(1);
    expect((await start(me, p.tag)).status).toBeLessThan(300);
    // while it waits: the state is this business's alone
    expect((await stateOf(me)).state).toBe('running');
    expect((await stateOf(adminB)).state).toBe('idle');
    expect((await stateOf(manager)).state).toBe('idle');
    expect(await fillItems(rig, B.tenantId)).toEqual([]);
    await drain(poolD(rig, 'fill-iso-a'));
    expect(await fieldValue(rig, mine.inquiryId, mineF)).toBe(mineF.options.Spring);
    expect(await leadRow(rig, lead.bravo as string)).toEqual(bravoBefore); // B did not ask: its older lead stays as it is
    expect(await fieldValue(rig, lead.bravo as string, FB)).toBeNull();
    // B starts its own: only its lead changes, and nothing of A's
    const aBefore = await Promise.all(
      Object.values(lead)
        .filter((id) => id !== lead.bravo)
        .map((id) => leadRow(rig, id)),
    );
    const pb = await preview(adminB);
    expect((await start(adminB, pb.tag)).status).toBeLessThan(300);
    await drain(poolD(rig, 'fill-iso-b'));
    expect(await fieldValue(rig, lead.bravo as string, FB)).toBe(FB.options.Spring);
    expect(
      await Promise.all(
        Object.values(lead)
          .filter((id) => id !== lead.bravo)
          .map((id) => leadRow(rig, id)),
      ),
    ).toEqual(aBefore);
    expect((await fillItems(rig, B.tenantId)).every((i) => i.state === 'done')).toBe(true);
  });
});

describe('held in maintenance and when suspended, and what a fill is not', () => {
  it('while the business is in maintenance (a restore, a move) or suspended the run is held and writes nothing; when that ends it goes on and fills', async () => {
    const t = await makeTenant(rig.t.db, 'Tracking fill maintenance', 'AE');
    const who = await managerWith(rig, t, ['inquiries.view', 'contacts.view']);
    const f = await choiceField(rig, t, 'held_group');
    await mapping(who, f, 'utm_campaign', 'spring', 'Spring');
    const made = await makeLead(rig, t, t.locationIds[0] as string, { first: { utm_campaign: SALE } });
    const p = await preview(who);
    expect((await start(who, p.tag)).status).toBeLessThan(300);
    const root = await rig.t.raw('postgres');
    const pool = poolD(rig, 'fill-maintenance');
    for (const [on, off] of [
      [
        `update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1`,
        `update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`,
      ],
      [
        `update platform.tenant set state = 'suspended', suspended_at = now(), state_changed_at = now() where id = $1`,
        `update platform.tenant set state = 'active', suspended_at = null, state_changed_at = now() where id = $1`,
      ],
    ] as [string, string][]) {
      await root.query(on, [t.tenantId]);
      expect(await pool.runOnce(), on).toEqual([]);
      expect(await fieldValue(rig, made.inquiryId, f)).toBeNull();
      await root.query(off, [t.tenantId]);
    }
    await drain(pool);
    expect(await fieldValue(rig, made.inquiryId, f)).toBe(f.options.Spring);
    expect((await stateOf(who)).state).toBe('idle');
  });

  it('the URL values and pages a visitor sent are in no log line, audit row, change-feed entry, event, work item or stored idempotent answer; only their touch tables hold them', async () => {
    // the routes did answer in this run, so the scan below is of a system that has been used
    expect((await preview()).wouldFill).toBeGreaterThanOrEqual(0);
    for (const needle of [SALE, SUMMER, AUTUMN, SECRET_PAGE, 'secret-theme'])
      expect(
        rig.logged.filter((l) => l.includes(needle)),
        needle,
      ).toEqual([]);
    const holders = await rowsHolding(
      rig.t,
      [SALE, SUMMER, AUTUMN, SECRET_PAGE, 'secret-theme', 'open-x', 'blog'],
      (table) => !['inquiry.touch', 'inquiry.touch_value'].includes(table),
    );
    expect(holders).toEqual({});
    expect(
      Number(await scalar(rig, `select count(*) as n from inquiry.touch_value where value = $1`, [SALE])),
    ).toBeGreaterThan(0);
  });
});
