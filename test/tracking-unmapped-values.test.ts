// M16-03b part 2 (PADR-034, 038, 052, 101): GET /v1/tracking/unmapped-values?name=, the values of one URL name that no mapping
// matches yet, over HTTP on real PostgreSQL 18, through the real composed server and the contract (`api/openapi.yaml`).
// Written from the task's criteria and the approved plan (.local/m16-plans/m16-03b-09-plan.md, "Values without a mapping").
// Synthetic data only; the words are letters only.
//
// What it proves
//   * criterion "erasing the only lead with a value removes the value from the list": the list is read from the leads at that
//     moment and is never a copy; the same erasure leaves the other values in the list, so the list is not empty by accident
//   * one value per lead by the intake's own rule (the first visit, the latest only when the first has none of that name); a value
//     a mapping matches (by the same case-blind starts_with / exact rule) is not listed, and drops out and comes back with the
//     mapping; a mapping of another URL name changes nothing; most leads first; at most 200 and `more: true` after that
//   * rights: only leads at Locations where the caller holds `inquiries.view`; a held person's lead only with `retention_hold.view`;
//     a caller with no lead right at all gets `omitted: true` and no value, and not a count; tracking.manage held for one Location
//     only, or no tracking.manage at all, is 403 before anything is read
//   * a value that looks like an e-mail address is counted in `looks_personal_count` and never shown
//   * a click id is never an answer: the click names list nothing, and no planted click id is in any answer of the route
//   * isolation: another business's value is neither listed nor counted for this one, and the other business still reads its own
//   * the values are in the answer of this route and nowhere else: not in a log line, audit row, change-feed entry, event, work
//     item or stored idempotent answer
// The route adds no Problem code, so the oasdiff gate in GitHub CI has no new code to flag; a new path is not a breaking change.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTenant } from './support/db.ts';
import {
  choiceField,
  makeLead,
  managerWith,
  PATHS,
  protectField,
  readUnmapped,
  scalar,
  unmappedUrl,
  word,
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
/** the answer must match the response schema the contract names for this route */
const matchesContract = (path: string, status: string, value: unknown) => {
  const op = spec.paths[path]?.get as
    | {
        responses?: Record<string, { content?: { 'application/json': { schema: Record<string, unknown> } } }>;
      }
    | undefined;
  const schema = op?.responses?.[status]?.content?.['application/json'].schema;
  expect(schema, `GET ${path} ${status} in api/openapi.yaml`).toBeDefined();
  const validate = ajv.compile({ ...(schema as object), components: spec.components });
  if (!validate(value)) throw new Error(`${path} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};

const NAME = 'utm_campaign';
const CLICK = { gclid: 'GCLIDFILLa1x9', fbclid: 'FBCLIDFILLa1x9', msclkid: 'MSCLKIDFILLa1x9' };
const PERSONAL = 'someone@example.com';

let rig: Rig;
let A: Tenant;
let B: Tenant;
let L1: string;
let L2: string;
let manager: Person;
let l1Reader: Person; // tracking.manage tenant-wide, lead rights at the first Location only
let noLeadRights: Person; // tracking.manage only
let holder: Person; // manager + retention_hold.view + retention.manage
let manageAtL1: Person; // tracking.manage for one Location only
let plain: Person; // inquiries.view only
let adminB: Person;
const lead: Record<string, string> = {};
const contact: Record<string, string> = {};

const read = async (who: Person, name = NAME) => {
  const res = await rig.send('GET', who.cookie, unmappedUrl(name));
  expect(res.status, `GET unmapped-values ${name}`).toBe(200);
  return readUnmapped(await res.json());
};
const asMap = (u: { rows: { value: string; count: number }[] }) =>
  Object.fromEntries(u.rows.map((r) => [r.value, r.count]));
const mapping = async (
  who: Person,
  f: { id: string; options: Record<string, string> },
  urlName: string,
  pattern: string,
  match = 'starts_with',
  option = 'Spring',
) => {
  const res = await rig.send('POST', who.cookie, '/v1/tracking/value-maps', {
    url_name: urlName,
    field_id: f.id,
    option_id: f.options[option],
    match,
    pattern,
  });
  expect(res.status, `mapping ${urlName} ${pattern}`).toBe(201);
  return (await res.json()) as { id: string; version: number };
};

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Unmapped values A', 'AE');
  B = await makeTenant(rig.t.db, 'Unmapped values B', 'IN');
  L1 = A.locationIds[0] as string;
  L2 = await rig.newLocation(A.tenantId, 'Unmapped values second place');
  const leads = ['inquiries.view', 'contacts.view'];
  manager = await managerWith(rig, A, leads);
  l1Reader = await managerWith(rig, A, [], { id: L1, perms: leads });
  noLeadRights = await managerWith(rig, A, []);
  holder = await managerWith(rig, A, [...leads, 'retention_hold.view', 'retention.manage']);
  manageAtL1 = await rig.member(A.tenantId, ['locations.view', 'tracking.manage', ...leads], L1);
  plain = await rig.member(A.tenantId, ['locations.view', ...leads]);
  adminB = await managerWith(rig, B, leads);

  const fieldA = await choiceField(rig, A, 'campaign_group');
  const fieldB = await choiceField(rig, B, 'campaign_group');
  await mapping(manager, fieldA, NAME, 'spring');
  await mapping(adminB, fieldB, NAME, 'bravo-mapped');

  const make = async (key: string, tenant: Tenant, loc: string, spec: Parameters<typeof makeLead>[3]) => {
    const l = await makeLead(rig, tenant, loc, spec);
    lead[key] = l.inquiryId;
    contact[key] = l.contactId;
  };
  // mapped: not listed
  await make('spring1', A, L1, { first: { [NAME]: 'spring-sale' } });
  await make('spring2', A, L1, { first: { [NAME]: 'spring-sale' } });
  await make('spring3', A, L1, { first: { [NAME]: 'SPRING-Summit' } }); // the case is ignored, as in the intake
  // autumn-promo: three leads (the third came back through another campaign: the first visit counts)
  await make('autumn1', A, L1, { first: { [NAME]: 'autumn-promo' } });
  await make('autumn2', A, L1, { first: { [NAME]: 'autumn-promo' }, clickIds: CLICK });
  await make('autumn3', A, L1, { first: { [NAME]: 'autumn-promo' }, latest: { [NAME]: 'winter-offer' } });
  await make('winter1', A, L1, { first: { [NAME]: 'winter-offer' } });
  await make('winter2', A, L1, { first: { [NAME]: 'winter-offer' } });
  // the first visit has no campaign at all, so the latest one counts
  await make('harvest', A, L1, { first: { utm_source: 'blog' }, latest: { [NAME]: 'harvest-special' } });
  await make('personal', A, L1, { first: { [NAME]: PERSONAL } });
  await make('second', A, L2, { first: { [NAME]: 'loc-two-only' } });
  await make('held', A, L1, { first: { [NAME]: 'held-only-value' } });
  await make('bravo', B, B.locationIds[0] as string, { first: { [NAME]: 'bravo-only-value' } });
  await make('bravoMapped', B, B.locationIds[0] as string, { first: { [NAME]: 'bravo-mapped-one' } });
  const hold = await rig.send('POST', holder.cookie, `/v1/contacts/${contact.held}/retention-hold`, {
    reason: 'dispute',
    review_on: '2027-06-01',
  });
  expect(hold.status).toBe(201);
}, 180_000);
afterAll(async () => rig?.stop());

describe('values without a mapping', () => {
  it('lists what no mapping matches for the name, one value per lead (first visit, the latest only when the first has none), most leads first, as the contract says', async () => {
    const res = await rig.send('GET', manager.cookie, unmappedUrl(NAME));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control') ?? '').toContain('no-store');
    const body = await res.json();
    matchesContract(PATHS.unmapped, '200', body);
    const u = readUnmapped(body);
    expect(u.omitted).toBe(false);
    expect(u.more).toBe(false);
    // the fixture really holds what the test says it holds (the answer is not empty by accident)
    expect(
      Number(
        await scalar(
          rig,
          `select count(*) as n from inquiry.touch_value where tenant_id = $1 and name = $2`,
          [A.tenantId, NAME],
        ),
      ),
    ).toBeGreaterThanOrEqual(12);
    expect(asMap(u)).toEqual({
      'autumn-promo': 3, // not winter-offer for the third lead: its first visit has the name
      'winter-offer': 2,
      'harvest-special': 1, // the latest visit counts only because the first has no such value
      'loc-two-only': 1,
    });
    // most leads first
    expect(u.rows.map((r) => r.count)).toEqual([...u.rows.map((r) => r.count)].sort((a, b) => b - a));
    // the mapped values are not there: spring-sale, and the same value in another case
    expect(JSON.stringify(u.raw).toLowerCase()).not.toContain('spring');
  });

  it('a mapping removes its values from the list and deleting it brings them back; the same pattern for another URL name changes nothing', async () => {
    const before = asMap(await read(manager));
    const f = await choiceField(rig, A, 'scratch_group');
    // another name: nothing changes
    const other = await mapping(manager, f, 'utm_medium', 'autumn');
    expect(asMap(await read(manager))).toEqual(before);
    // an exact pattern removes only the exact value, a starts_with pattern the family
    const exact = await mapping(manager, f, NAME, 'winter', 'exact');
    expect(asMap(await read(manager))).toEqual(before); // "winter" is not "winter-offer"
    const starts = await mapping(manager, f, NAME, 'winter', 'starts_with', 'Winter');
    const without = asMap(await read(manager));
    expect(without['winter-offer']).toBeUndefined();
    expect(without['autumn-promo']).toBe(3);
    // delete: it is back, with its count
    for (const m of [starts, exact, other]) {
      const del = await rig.send('DELETE', manager.cookie, `/v1/tracking/value-maps/${m.id}`, undefined, {
        'if-match': `"${m.version}"`,
      });
      expect(del.status, 'deleting a mapping').toBeLessThan(300);
    }
    expect(asMap(await read(manager))).toEqual(before);
  });

  it('a value that looks like an e-mail address is counted and never shown, not even in a header or the raw answer', async () => {
    const res = await rig.send('GET', manager.cookie, unmappedUrl(NAME));
    const text = await res.text();
    expect(text).not.toContain(PERSONAL);
    expect(text).not.toContain('someone');
    const u = readUnmapped(JSON.parse(text));
    expect(u.lookPersonal).toBe(1);
    expect(u.rows.map((r) => r.value)).not.toContain(PERSONAL);
    // the lead really carries it: it was not dropped on the way in
    expect(
      Number(
        await scalar(
          rig,
          `select count(*) as n from inquiry.touch_value where inquiry_id = $1 and value = $2`,
          [lead.personal, PERSONAL],
        ),
      ),
    ).toBe(1);
  });

  it('names its leads by rights: one Location only sees that Location, a held person needs retention_hold.view, no lead right means omitted with no value and no count', async () => {
    const manager_ = asMap(await read(manager));
    expect(manager_['loc-two-only']).toBe(1);
    expect(manager_['held-only-value']).toBeUndefined(); // held and no retention_hold.view

    const one = await read(l1Reader);
    expect(asMap(one)['loc-two-only']).toBeUndefined();
    expect(asMap(one)['autumn-promo']).toBe(3);

    const held = await read(holder);
    expect(asMap(held)['held-only-value']).toBe(1);
    expect(asMap(held)['loc-two-only']).toBe(1);

    const none = await rig.send('GET', noLeadRights.cookie, unmappedUrl(NAME));
    expect(none.status).toBe(200);
    const text = await none.text();
    const omitted = readUnmapped(JSON.parse(text));
    expect(omitted.omitted).toBe(true);
    expect(omitted.rows).toEqual([]);
    expect(omitted.lookPersonal).toBe(0);
    for (const needle of [
      'autumn-promo',
      'winter-offer',
      'harvest-special',
      'loc-two-only',
      'held-only-value',
    ])
      expect(text, needle).not.toContain(needle);
  });

  it('is 403 without tracking.manage held tenant-wide, before anything is read (lead rights alone, or tracking.manage for one Location, are not enough), and 400 without a name', async () => {
    for (const who of [plain, manageAtL1]) {
      const res = await rig.send('GET', who.cookie, unmappedUrl(NAME));
      expect(res.status).toBe(403);
      expect((await res.text()).toLowerCase()).not.toContain('autumn-promo');
    }
    const missing = await rig.send('GET', manager.cookie, PATHS.unmapped);
    expect(missing.status).toBe(400);
    for (const bad of ['', 'Bad Name', 'UPPER', '1abc', 'a'.repeat(65)])
      expect((await rig.send('GET', manager.cookie, unmappedUrl(bad))).status, `name "${bad}"`).toBe(400);
    // the manager is not refused for the other things asked above: the refusals are about the right
    expect((await rig.send('GET', manager.cookie, unmappedUrl(NAME))).status).toBe(200);
  });

  it('a name with a mapping to a field the caller may not read is omitted with no value; a caller who may read the field sees the values', async () => {
    const sensitive = await managerWith(rig, A, ['inquiries.view', 'contacts.view', 'sensitive_data.view']);
    const hidden = await choiceField(rig, A, 'hidden_theme', ['Spring', 'Summer']);
    await mapping(sensitive, hidden, 'utm_content', 'never-matches');
    await protectField(rig, hidden); // the field gets a right of its own after the mapping was made
    await makeLead(rig, A, L1, { first: { utm_content: 'secret-content-theme' } });
    const blind = await rig.send('GET', manager.cookie, unmappedUrl('utm_content'));
    expect(blind.status).toBe(200);
    const text = await blind.text();
    expect(text).not.toContain('secret-content-theme');
    const omitted = readUnmapped(JSON.parse(text));
    expect(omitted.omitted).toBe(true);
    expect(omitted.rows).toEqual([]);
    expect(asMap(await read(sensitive, 'utm_content'))).toEqual({ 'secret-content-theme': 1 });
    // a name nobody mapped answers a plain list, not "omitted": the answer does not tell the hidden field apart from none
    const open = await read(manager, 'utm_term');
    expect(open.omitted).toBe(false);
  });

  it('never answers a click id: the click names list nothing, and no planted click id is in any answer of the route', async () => {
    const seen: string[] = [];
    expect((await rig.send('GET', holder.cookie, unmappedUrl(NAME))).status, 'the route answers').toBe(200);
    for (const name of [NAME, 'gclid', 'fbclid', 'msclkid', 'fbc', 'fbp', 'ctwa_clid', 'utm_source']) {
      const res = await rig.send('GET', holder.cookie, unmappedUrl(name));
      seen.push(await res.text());
      if (res.status === 200 && name !== NAME && name !== 'utm_source')
        expect(readUnmapped(JSON.parse(seen[seen.length - 1] as string)).rows, name).toEqual([]);
    }
    for (const text of seen) for (const id of Object.values(CLICK)) expect(text).not.toContain(id);
    // the planted ids are really stored, in their own tables: nothing above passed by there being none
    const stored = await rowsHolding(rig.t, Object.values(CLICK), (t) => t.startsWith('inquiry.'));
    expect(Object.keys(stored).length).toBeGreaterThan(0);
  });

  it('isolation: another business’s value is neither listed nor counted, and the other business reads its own', async () => {
    const mine = asMap(await read(manager));
    const theirs = asMap(await read(adminB));
    expect(theirs).toEqual({ 'bravo-only-value': 1 }); // its mapped value is not there, none of A's is
    expect(mine['bravo-only-value']).toBeUndefined();
    expect(Object.keys(mine).length).toBeGreaterThan(0);
    // a name only A uses answers B an empty list: no error that would tell A's names from unknown ones
    const none = await rig.send('GET', adminB.cookie, unmappedUrl('ad_theme'));
    expect(none.status).toBe(200);
    expect(readUnmapped(await none.json()).rows).toEqual([]);
    // the same name asked of the other business never lists this business's value, whatever the pattern
    expect(
      JSON.stringify(await (await rig.send('GET', adminB.cookie, unmappedUrl(NAME))).json()),
    ).not.toContain('autumn');
  });

  it('answers at most 200 values and says there are more; the 200 are the ones with the most leads', async () => {
    const name = 'utm_term';
    // 205 distinct values; the first five are used by two leads each, so they must be in the 200
    const batch: Promise<unknown>[] = [];
    for (let i = 0; i < 205; i++) {
      batch.push(makeLead(rig, A, L1, { first: { [name]: `many-${word(i)}` } }));
      if (batch.length === 8) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
    for (let i = 0; i < 5; i++) await makeLead(rig, A, L1, { first: { [name]: `many-${word(i)}` } });
    const u = await read(manager, name);
    expect(u.rows).toHaveLength(200);
    expect(u.more).toBe(true);
    const counts = asMap(u);
    for (let i = 0; i < 5; i++) expect(counts[`many-${word(i)}`], word(i)).toBe(2);
    // the order is by leads, so a value of one lead may be left out, a value of two never
    expect(u.rows.slice(0, 5).every((r) => r.count === 2)).toBe(true);
  }, 120_000);
});

describe('erasing, and where the values stay', () => {
  it('erasing the only lead with a value removes the value from the list (the list is read from the leads, never copied); the other values stay', async () => {
    const before = asMap(await read(holder));
    expect(before['harvest-special']).toBe(1);
    const gone = await rig.send('POST', holder.cookie, `/v1/contacts/${contact.harvest}/erasure`, {});
    expect(gone.status, await gone.clone().text()).toBe(202);
    const after = asMap(await read(holder));
    expect(after['harvest-special']).toBeUndefined();
    expect(after['autumn-promo']).toBe(3);
    expect(after['winter-offer']).toBe(2);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length - 1);
    // nothing holds the value any more, not even where the value was before
    expect(
      Number(
        await scalar(rig, `select count(*) as n from inquiry.touch_value where inquiry_id = $1`, [
          lead.harvest,
        ]),
      ),
    ).toBe(0);
    // an erasure of one lead with a value other leads share lowers the count by one
    const second = await rig.send('POST', holder.cookie, `/v1/contacts/${contact.winter1}/erasure`, {});
    expect(second.status).toBe(202);
    expect(asMap(await read(holder))['winter-offer']).toBe(1);
  });

  it('the values are in the answer of this route and nowhere else: no log line, audit row, change-feed entry, event, work item or stored idempotent answer holds one', async () => {
    const planted = ['autumn-promo', 'loc-two-only', 'held-only-value', 'bravo-only-value', PERSONAL];
    // the values do come out of the route for those who may read them (so the scan below is of a system that has answered)
    expect(asMap(await read(holder))['held-only-value']).toBe(1);
    expect(asMap(await read(adminB))['bravo-only-value']).toBe(1);
    for (const needle of planted)
      expect(
        rig.logged.filter((l) => l.includes(needle)),
        needle,
      ).toEqual([]);
    const holders = await rowsHolding(
      rig.t,
      planted,
      // the visit belongs in its touch tables; everything else of the platform must not hold a value
      (table) => !['inquiry.touch', 'inquiry.touch_value'].includes(table),
    );
    expect(holders).toEqual({});
    // the touch tables do hold them, so the scan above could have found them
    expect(
      Number(await scalar(rig, `select count(*) as n from inquiry.touch_value where value = 'loc-two-only'`)),
    ).toBe(1);
  });
});
