// M16-03b part 1 (PADR-034, 038, 052, 101): the tracking settings routes under /v1/tracking, over HTTP on real PostgreSQL 18,
// through the real composed server and the contract (`api/openapi.yaml`, tag "Tracking"). Written from the task's criteria and the
// approved plan, against the shapes the builder wrote into the contract. The visit of one lead is in
// test/inquiry-visit-route.test.ts. Synthetic data only.
//
// What it proves
//   * websites, URL values, names seen, mappings and source rules work over HTTP: add, read, change with If-Match, order, delete
//   * every route is behind `tracking.manage` held tenant-wide, checked before the body: a person without it and a person who has
//     it for one Location only get 403 on every route (and the manager is not 403 on the same requests); GET websites also opens
//     for `integrations.view`, its writes do not
//   * isolation: another business's website, mapping, rule, URL name, field and order list answer exactly like an unknown id
//     (byte-identical 404), and the other business still reads and writes its own, so no answer passes by seeing nothing
//   * a name reserved for a click id (fbc, fbp, ctwa_clid) cannot be added as a URL value; another platform's click id (msclkid) can
//     and is marked `click_id`; a name that is already there answers `taken`
//   * a stale If-Match is 412, none is 428, two writes with one version make exactly one winner
//   * a warning comes back with the saved record and never refuses it; changing a name answers the new id
//   * a mapping whose field the caller may not see is left out of the list, and the caller can neither change nor delete it
//   * nothing a business typed (pattern) reaches a log line, an audit row, the change feed, an event or a stored idempotent answer
// The new routes add no Problem code (400, 403, 404, 412, 428 and the existing `errors[]` codes), so the oasdiff gate in GitHub CI
// has no new code to flag; the paths are new, which that gate does not count as breaking.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  archiveFieldDefinition,
  createFieldDefinition,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeTenant } from './support/db.ts';
import { type Person, type Rig, rowsHolding, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** a body must match the named OpenAPI schema; the error says which schema and what is wrong */
const matches = (name: string, value: unknown) => {
  expect(spec.components.schemas[name], `schema ${name} in api/openapi.yaml`).toBeDefined();
  const validate = ajv.compile({ ...spec.components.schemas[name], components: spec.components });
  if (!validate(value)) throw new Error(`${name} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};

let rig: Rig;
let A: Tenant;
let B: Tenant;
let admin: Person; // tracking.manage tenant-wide
let integrations: Person; // integrations.view only
let locOnly: Person; // tracking.manage and integrations.view for ONE Location
let nobody: Person; // no tracking right
let sensitive: Person; // tracking.manage and sensitive_data.view
let adminB: Person;
let fieldA: { id: string; options: Record<string, string> };
let fieldB: { id: string; options: Record<string, string> };
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
const logLine = (needle: string) => rig.logged.filter((l) => l.includes(needle));
const ifm = (version: number) => ({ 'if-match': `"${version}"` });
const call = (who: Person, method: string, path: string, body?: unknown, extra?: Record<string, string>) =>
  rig.send(method, who.cookie, path, body, extra);

async function choiceField(tenant: Tenant, key: string) {
  const f = await rig.t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, rig.clock, rig.app.permissions, actor, {
      entityType: 'inquiry',
      key,
      label: `Field ${key}`,
      type: 'choice',
      permission: null,
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }],
    }),
  );
  return { id: f.id, options: Object.fromEntries(f.options.map((o) => [o.label, o.id])) };
}

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Tracking routes A', 'AE');
  B = await makeTenant(rig.t.db, 'Tracking routes B', 'IN');
  admin = await rig.member(A.tenantId, ['locations.view', 'tracking.manage']);
  integrations = await rig.member(A.tenantId, ['locations.view', 'integrations.view']);
  locOnly = await rig.member(
    A.tenantId,
    ['locations.view', 'tracking.manage', 'integrations.view'],
    A.locationIds[0],
  );
  nobody = await rig.member(A.tenantId, ['locations.view']);
  sensitive = await rig.member(A.tenantId, ['locations.view', 'tracking.manage', 'sensitive_data.view']);
  adminB = await rig.member(B.tenantId, ['locations.view', 'tracking.manage']);
  fieldA = await choiceField(A, 'campaign_group');
  fieldB = await choiceField(B, 'campaign_group');
}, 90_000);
afterAll(async () => rig?.stop());

/** one website of a business, by the route; returns its id and version */
async function website(who: Person, name: string, origins = ['https://shop.example.com']) {
  const res = await call(who, 'POST', '/v1/tracking/websites', { name, allowed_origins: origins });
  expect(res.status, `creating website ${name}`).toBe(201);
  return (await res.json()) as { id: string; version: number };
}
async function urlValue(who: Person, name: string, extra: Record<string, unknown> = {}) {
  const res = await call(who, 'POST', '/v1/tracking/url-values', { name, ...extra });
  expect(res.status, `creating URL value ${name}`).toBe(201);
  return (await res.json()) as { name: string; version: number; warnings: string[] };
}
async function valueMap(who: Person, f: typeof fieldA, urlName: string, pattern: string, option = 'Spring') {
  const res = await call(who, 'POST', '/v1/tracking/value-maps', {
    url_name: urlName,
    field_id: f.id,
    option_id: f.options[option],
    match: 'starts_with',
    pattern,
  });
  expect(res.status, `creating a mapping for ${urlName}`).toBe(201);
  return (await res.json()) as { id: string; version: number; warnings: string[] };
}
async function sourceRule(who: Person, urlName: string, pattern: string, category = 'organic_social') {
  const res = await call(who, 'POST', '/v1/tracking/source-rules', {
    url_name: urlName,
    match: 'starts_with',
    pattern,
    category,
  });
  expect(res.status, `creating a rule for ${urlName}`).toBe(201);
  return (await res.json()) as { id: string; version: number; warnings: string[] };
}
const listOf = async (who: Person, path: string) =>
  (await (await call(who, 'GET', path)).json()).data as Record<string, unknown>[];
const ids = (rows: Record<string, unknown>[]) => rows.map((r) => r.id as string);
const problemCode = async (res: Response) =>
  (await res.json()) as { code: string; errors?: { field: string; code: string }[] };

// ---------------------------------------------------------------------------------------------------------------------------
describe('websites', () => {
  it('a manager adds a website, reads it back with its public key, and a change keeps what it did not send; a stale If-Match is 412, none 428', async () => {
    const made = await website(admin, 'Main shop', [
      'https://shop.example.com',
      'https://www.shop.example.com',
    ]);
    matches('TrackingWritten', made);
    const list = await listOf(admin, '/v1/tracking/websites');
    const mine = list.find((w) => w.id === made.id) as Record<string, unknown>;
    matches('TrackingWebsite', mine);
    expect(mine).toMatchObject({
      name: 'Main shop',
      allowed_origins: ['https://shop.example.com', 'https://www.shop.example.com'],
      consent_mode: 'immediate',
      status: 'active',
      version: made.version,
    });
    expect(String(mine.public_key)).toMatch(/^[A-Za-z0-9_-]{20,}$/);

    const one = await call(admin, 'GET', `/v1/tracking/websites/${made.id}`);
    expect(one.status).toBe(200);
    expect(one.headers.get('etag')).toBe(`"${made.version}"`);

    expect((await call(admin, 'PATCH', `/v1/tracking/websites/${made.id}`, { name: 'x' })).status).toBe(428);
    const changed = await call(
      admin,
      'PATCH',
      `/v1/tracking/websites/${made.id}`,
      { status: 'paused' },
      ifm(made.version),
    );
    expect(changed.status).toBe(200);
    expect((await changed.json()).version).toBe(made.version + 1);
    const after = (await (await call(admin, 'GET', `/v1/tracking/websites/${made.id}`)).json()) as Record<
      string,
      unknown
    >;
    // the merge: the name, the origins, the mode and the key are what they were
    expect(after).toMatchObject({
      name: 'Main shop',
      allowed_origins: mine.allowed_origins,
      consent_mode: 'immediate',
      status: 'paused',
      public_key: mine.public_key,
    });
    const stale = await call(
      admin,
      'PATCH',
      `/v1/tracking/websites/${made.id}`,
      { status: 'active' },
      ifm(made.version),
    );
    expect(stale.status).toBe(412);
  });

  it('a refused setting is a 400 naming the field (an origin that is not https://host)', async () => {
    const res = await call(admin, 'POST', '/v1/tracking/websites', {
      name: 'Bad origin',
      allowed_origins: ['https://shop.example.com/path?x=1'],
    });
    expect(res.status).toBe(400);
    const body = await problemCode(res);
    expect(body.code).toBe('bad_request');
    expect(body.errors?.[0]?.field).toMatch(/origin/);
  });

  it("another business's website answers like an unknown one on read and change, and the other business still works with its own", async () => {
    const mineA = await website(admin, 'Isolation A website');
    const mineB = await website(adminB, 'Isolation B website', ['https://b.example.com']);
    for (const [method, body, extra] of [
      ['GET', undefined, undefined],
      ['PATCH', { name: 'Taken over' }, ifm(1)],
    ] as const) {
      const foreign = await rig.whole(
        await call(adminB, method, `/v1/tracking/websites/${mineA.id}`, body, extra),
      );
      const unknown = await rig.whole(
        await call(adminB, method, `/v1/tracking/websites/${uuidv7()}`, body, extra),
      );
      const malformed = await rig.whole(
        await call(adminB, method, '/v1/tracking/websites/not-an-id', body, extra),
      );
      expect(foreign.status, method).toBe(404);
      expect(foreign, method).toEqual(unknown);
      expect(malformed, method).toEqual(unknown);
    }
    // A's website is untouched
    expect(
      ((await (await call(admin, 'GET', `/v1/tracking/websites/${mineA.id}`)).json()) as { name: string })
        .name,
    ).toBe('Isolation A website');
    // B sees its own website, and no website of A
    const seen = await listOf(adminB, '/v1/tracking/websites');
    expect(ids(seen)).toContain(mineB.id);
    expect(ids(seen)).not.toContain(mineA.id);
    expect(
      (
        await call(
          adminB,
          'PATCH',
          `/v1/tracking/websites/${mineB.id}`,
          { name: 'Renamed by B' },
          ifm(mineB.version),
        )
      ).status,
    ).toBe(200);
  });

  it('integrations.view reads the websites (the person who copies the form code needs the key) but changes nothing; tracking.manage for one Location is not enough', async () => {
    const w = await website(admin, 'Readable by integrations');
    const list = await call(integrations, 'GET', '/v1/tracking/websites');
    expect(list.status).toBe(200);
    expect(ids((await list.json()).data)).toContain(w.id);
    expect((await call(integrations, 'GET', `/v1/tracking/websites/${w.id}`)).status).toBe(200);
    expect((await call(integrations, 'POST', '/v1/tracking/websites', {})).status).toBe(403);
    expect((await call(integrations, 'PATCH', `/v1/tracking/websites/${w.id}`, {}, ifm(1))).status).toBe(403);
    // the same rights held for one Location only, and no right at all
    for (const who of [locOnly, nobody]) {
      expect((await call(who, 'GET', '/v1/tracking/websites')).status).toBe(403);
      expect((await call(who, 'GET', `/v1/tracking/websites/${w.id}`)).status).toBe(403);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('URL values', () => {
  it('a name is added, read with its state, ignored and kept again with If-Match; a name that is there answers `taken`', async () => {
    const made = await urlValue(admin, 'ad_theme', { label: 'Ad theme' });
    matches('TrackingUrlValueWritten', made);
    expect(made).toMatchObject({ name: 'ad_theme', version: 1, warnings: [] });
    const row = (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === 'ad_theme') as Record<
      string,
      unknown
    >;
    matches('TrackingUrlValue', row);
    expect(row).toMatchObject({ label: 'Ad theme', state: 'kept', standard: false, click_id: false });
    // the standard names are there from the first read
    const names = (await listOf(admin, '/v1/tracking/url-values')).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['utm_source', 'utm_campaign', 'gclid', 'fbclid']));

    expect(
      (await call(admin, 'PATCH', '/v1/tracking/url-values/ad_theme', { state: 'ignored' })).status,
    ).toBe(428);
    const ignored = await call(
      admin,
      'PATCH',
      '/v1/tracking/url-values/ad_theme',
      { state: 'ignored' },
      ifm(1),
    );
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toMatchObject({ name: 'ad_theme', version: 2 });
    const back = await call(
      admin,
      'PATCH',
      '/v1/tracking/url-values/ad_theme',
      { state: 'kept', label: null },
      ifm(2),
    );
    expect(await back.json()).toMatchObject({ version: 3 });
    expect(
      (
        (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === 'ad_theme') as Record<
          string,
          unknown
        >
      ).label,
    ).toBeNull();

    const again = await call(admin, 'POST', '/v1/tracking/url-values', { name: 'ad_theme' });
    expect(again.status).toBe(400);
    expect((await problemCode(again)).errors).toEqual([{ field: 'name', code: 'taken' }]);
  });

  it("a name reserved for a click id (fbc, fbp, ctwa_clid) is refused; another platform's click id is kept apart and marked click_id; never a refusal for a personal-looking name", async () => {
    for (const name of ['fbc', 'fbp', 'ctwa_clid']) {
      const res = await call(admin, 'POST', '/v1/tracking/url-values', { name });
      expect(res.status, name).toBe(400);
      expect((await problemCode(res)).errors, name).toEqual([{ field: 'name', code: 'reserved_click_id' }]);
    }
    const names = (await listOf(admin, '/v1/tracking/url-values')).map((r) => r.name);
    for (const name of ['fbc', 'fbp', 'ctwa_clid']) expect(names, name).not.toContain(name);
    // mutation: the same request with a name that is not reserved is saved
    expect((await call(admin, 'POST', '/v1/tracking/url-values', { name: 'fbc_not_reserved' })).status).toBe(
      201,
    );
    // another platform's click id may be kept, and the list says it is private
    await urlValue(admin, 'msclkid');
    const row = (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === 'msclkid');
    expect(row).toMatchObject({ click_id: true, state: 'kept' });
    for (const std of ['gclid', 'fbclid']) {
      expect(
        (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === std),
        std,
      ).toMatchObject({ click_id: true });
    }
    expect(
      (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === 'utm_source'),
    ).toMatchObject({ click_id: false });
    // a name that usually carries a person is saved with a warning, never refused
    const personal = await call(admin, 'POST', '/v1/tracking/url-values', { name: 'email' });
    expect(personal.status).toBe(201);
    expect((await personal.json()).warnings).toEqual(['personal_name']);
  });

  it('two changes with the same version make one winner (repeated); the loser is 412', async () => {
    for (let round = 0; round < 4; round++) {
      const name = `race_name_${round}`;
      await urlValue(admin, name);
      const [x, y] = await Promise.all([
        call(admin, 'PATCH', `/v1/tracking/url-values/${name}`, { state: 'ignored' }, ifm(1)),
        call(admin, 'PATCH', `/v1/tracking/url-values/${name}`, { label: 'Other change' }, ifm(1)),
      ]);
      expect([x.status, y.status].sort(), `round ${round}`).toEqual([200, 412]);
      const row = (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === name) as {
        version: number;
      };
      expect(row.version, `round ${round}`).toBe(2);
    }
  });

  it("another business's URL name answers like an unknown one, and each business lists only its own", async () => {
    await urlValue(admin, 'only_in_business_a', { label: 'A only' });
    await urlValue(adminB, 'only_in_business_b', { label: 'B only' });
    const foreign = await rig.whole(
      await call(adminB, 'PATCH', '/v1/tracking/url-values/only_in_business_a', { state: 'ignored' }, ifm(1)),
    );
    const unknown = await rig.whole(
      await call(adminB, 'PATCH', '/v1/tracking/url-values/never_heard_of', { state: 'ignored' }, ifm(1)),
    );
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(unknown);
    const seenB = (await listOf(adminB, '/v1/tracking/url-values')).map((r) => r.name);
    expect(seenB).toContain('only_in_business_b');
    expect(seenB).not.toContain('only_in_business_a');
    expect((await listOf(admin, '/v1/tracking/url-values')).map((r) => r.name)).not.toContain(
      'only_in_business_b',
    );
    // A's value is unchanged
    expect(
      (
        (await listOf(admin, '/v1/tracking/url-values')).find((r) => r.name === 'only_in_business_a') as {
          state: string;
        }
      ).state,
    ).toBe('kept');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('names seen', () => {
  it('lists the names leads brought that the business has not chosen: the name and two dates, never a value; each business its own; a chosen name leaves the list', async () => {
    const seen = (tenant: Tenant, name: string) =>
      rig.t.db.withTenant(tenant.tenantId, async (tx) => {
        await tx.db
          .insertInto('inquiry.url_name_seen')
          .values({
            name,
            first_seen_at: new Date('2026-12-20T10:00:00Z'),
            last_seen_at: new Date('2026-12-23T10:00:00Z'),
          })
          .execute();
      });
    await seen(A, 'seen_by_a_only');
    await seen(A, 'seen_then_chosen');
    await seen(B, 'seen_by_b_only');
    const a = await call(admin, 'GET', '/v1/tracking/names-seen');
    expect(a.status).toBe(200);
    const bodyA = await a.json();
    matches('TrackingNameSeenList', bodyA);
    expect(bodyA.data.map((r: { name: string }) => r.name).sort()).toEqual([
      'seen_by_a_only',
      'seen_then_chosen',
    ]);
    expect(Object.keys(bodyA.data[0]).sort()).toEqual(['first_seen_at', 'last_seen_at', 'name']);
    const b = (await listOf(adminB, '/v1/tracking/names-seen')).map((r) => r.name);
    expect(b).toEqual(['seen_by_b_only']);
    // the business chooses the name: it is no longer one it has not chosen
    await urlValue(admin, 'seen_then_chosen');
    expect((await listOf(admin, '/v1/tracking/names-seen')).map((r) => r.name)).toEqual(['seen_by_a_only']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('mappings of a URL value to an option', () => {
  it('adds, lists by position, orders, changes with If-Match and deletes; a changed URL name answers the NEW id and the old id is gone', async () => {
    await urlValue(admin, 'theme_a');
    await urlValue(admin, 'theme_b');
    const m1 = await valueMap(admin, fieldA, 'theme_a', 'spring');
    const m2 = await valueMap(admin, fieldA, 'theme_a', 'summer', 'Summer');
    matches('TrackingWritten', m1);
    const list = await listOf(admin, '/v1/tracking/value-maps');
    matches('TrackingValueMapList', { data: list });
    const mine = list.filter((m) => [m1.id, m2.id].includes(m.id as string));
    expect(mine.map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(mine[0]).toMatchObject({
      url_name: 'theme_a',
      field_id: fieldA.id,
      option_id: fieldA.options.Spring,
      match: 'starts_with',
      pattern: 'spring',
      case_sensitive: false,
    });

    // order: every mapping the caller sees, in the new order
    const all = ids(list);
    const reversed = [...all].reverse();
    const ordered = await call(admin, 'PUT', '/v1/tracking/value-maps/order', { ids: reversed });
    expect(ordered.status).toBe(200);
    matches('TrackingOrdered', await ordered.json());
    expect(ids(await listOf(admin, '/v1/tracking/value-maps'))).toEqual(reversed);
    // negative: an order that leaves a mapping out is refused and changes nothing
    const short = await call(admin, 'PUT', '/v1/tracking/value-maps/order', { ids: all.slice(1) });
    expect(short.status).toBe(400);
    expect(ids(await listOf(admin, '/v1/tracking/value-maps'))).toEqual(reversed);

    // change of the pattern keeps the id; change of the URL name makes a new id at the same place
    const cur = (await listOf(admin, '/v1/tracking/value-maps')).find((m) => m.id === m1.id) as {
      version: number;
      position: number;
    };
    expect((await call(admin, 'PATCH', `/v1/tracking/value-maps/${m1.id}`, { pattern: 'x' })).status).toBe(
      428,
    );
    const patched = await call(
      admin,
      'PATCH',
      `/v1/tracking/value-maps/${m1.id}`,
      { pattern: 'spring_sale' },
      ifm(cur.version),
    );
    expect(patched.status).toBe(200);
    expect((await patched.json()).id).toBe(m1.id);
    const stale = await call(
      admin,
      'PATCH',
      `/v1/tracking/value-maps/${m1.id}`,
      { pattern: 'again' },
      ifm(cur.version),
    );
    expect(stale.status).toBe(412);

    const now = (await listOf(admin, '/v1/tracking/value-maps')).find((m) => m.id === m1.id) as {
      version: number;
      position: number;
    };
    const renamed = await call(
      admin,
      'PATCH',
      `/v1/tracking/value-maps/${m1.id}`,
      { url_name: 'theme_b' },
      ifm(now.version),
    );
    expect(renamed.status).toBe(200);
    const renamedBody = await renamed.json();
    expect(renamedBody.id, 'the answer gives the new id').not.toBe(m1.id);
    const after = await listOf(admin, '/v1/tracking/value-maps');
    expect(ids(after)).toContain(renamedBody.id);
    expect(ids(after)).not.toContain(m1.id);
    const moved = after.find((m) => m.id === renamedBody.id) as {
      url_name: string;
      position: number;
      pattern: string;
    };
    expect(moved).toMatchObject({ url_name: 'theme_b', pattern: 'spring_sale', position: now.position });
    // the old id answers 404 now
    expect(
      (await call(admin, 'PATCH', `/v1/tracking/value-maps/${m1.id}`, { pattern: 'z' }, ifm(1))).status,
    ).toBe(404);

    const del = await call(admin, 'DELETE', `/v1/tracking/value-maps/${renamedBody.id}`);
    expect(del.status).toBe(204);
    expect(ids(await listOf(admin, '/v1/tracking/value-maps'))).not.toContain(renamedBody.id);
    expect((await call(admin, 'DELETE', `/v1/tracking/value-maps/${renamedBody.id}`)).status).toBe(404);
  });

  it('warnings come back with the saved mapping and never refuse it: a pattern that looks like an address, an ignored URL name', async () => {
    await urlValue(admin, 'warn_theme');
    const personal = await call(admin, 'POST', '/v1/tracking/value-maps', {
      url_name: 'warn_theme',
      field_id: fieldA.id,
      option_id: fieldA.options.Spring,
      match: 'exact',
      pattern: 'someone@example.com',
    });
    expect(personal.status).toBe(201);
    expect((await personal.json()).warnings).toEqual(['looks_personal']);
    await urlValue(admin, 'warn_ignored', { state: 'ignored' });
    const ignored = await call(admin, 'POST', '/v1/tracking/value-maps', {
      url_name: 'warn_ignored',
      field_id: fieldA.id,
      option_id: fieldA.options.Spring,
      match: 'exact',
      pattern: 'fine_value',
    });
    expect(ignored.status).toBe(201);
    expect((await ignored.json()).warnings).toEqual(['value_ignored']);
    // the list shows the same warnings on the records (the plain ones have none)
    const list = await listOf(admin, '/v1/tracking/value-maps');
    expect(list.filter((m) => (m.warnings as string[]).length > 0).length).toBeGreaterThanOrEqual(2);
  });

  it('a mapping to an unusable field is refused, not saved (400 with the reason), and a mapping of an unknown URL name is 404', async () => {
    const wrongOption = await call(admin, 'POST', '/v1/tracking/value-maps', {
      url_name: 'theme_a',
      field_id: fieldA.id,
      option_id: 'no_such_option',
      match: 'exact',
      pattern: 'x',
    });
    expect(wrongOption.status).toBe(400);
    expect((await problemCode(wrongOption)).errors).toEqual([{ field: 'option_id', code: 'unknown' }]);
    const unknownName = await call(admin, 'POST', '/v1/tracking/value-maps', {
      url_name: 'never_added_name',
      field_id: fieldA.id,
      option_id: fieldA.options.Spring,
      match: 'exact',
      pattern: 'x',
    });
    expect(unknownName.status).toBe(404);
  });

  it("another business's mapping, field and order list answer like unknown ones; the other business still works with its own", async () => {
    await urlValue(admin, 'iso_theme');
    await urlValue(adminB, 'iso_theme');
    const mineA = await valueMap(admin, fieldA, 'iso_theme', 'a_pattern');
    const mineB = await valueMap(adminB, fieldB, 'iso_theme', 'b_pattern');
    for (const [method, body, extra] of [
      ['PATCH', { pattern: 'taken_over' }, ifm(1)],
      ['DELETE', undefined, undefined],
    ] as const) {
      const foreign = await rig.whole(
        await call(adminB, method, `/v1/tracking/value-maps/${mineA.id}`, body, extra),
      );
      const unknown = await rig.whole(
        await call(adminB, method, `/v1/tracking/value-maps/${uuidv7()}`, body, extra),
      );
      const malformed = await rig.whole(
        await call(adminB, method, '/v1/tracking/value-maps/not-an-id', body, extra),
      );
      expect(foreign.status, method).toBe(404);
      expect(foreign, method).toEqual(unknown);
      expect(malformed, method).toEqual(unknown);
    }
    // an order list that holds A's mapping is the same 404 as one that holds an unknown id
    const ownB = ids(await listOf(adminB, '/v1/tracking/value-maps'));
    expect(ownB).toContain(mineB.id);
    expect(ownB).not.toContain(mineA.id);
    const withForeign = await rig.whole(
      await call(adminB, 'PUT', '/v1/tracking/value-maps/order', { ids: [mineA.id, ...ownB] }),
    );
    const withUnknown = await rig.whole(
      await call(adminB, 'PUT', '/v1/tracking/value-maps/order', { ids: [uuidv7(), ...ownB] }),
    );
    expect(withForeign.status).toBe(404);
    expect(withForeign).toEqual(withUnknown);
    // a mapping to A's field made by B is the same 404 as to an unknown field; to B's own field it works
    const body = (field: string) => ({
      url_name: 'iso_theme',
      field_id: field,
      option_id: fieldB.options.Spring,
      match: 'exact',
      pattern: 'x',
    });
    const foreignField = await rig.whole(
      await call(adminB, 'POST', '/v1/tracking/value-maps', body(fieldA.id)),
    );
    const unknownField = await rig.whole(
      await call(adminB, 'POST', '/v1/tracking/value-maps', body(uuidv7())),
    );
    expect(foreignField.status).toBe(404);
    expect(foreignField).toEqual(unknownField);
    expect((await call(adminB, 'POST', '/v1/tracking/value-maps', body(fieldB.id))).status).toBe(201);
    // A's mapping is untouched
    const a = (await listOf(admin, '/v1/tracking/value-maps')).find((m) => m.id === mineA.id);
    expect(a).toMatchObject({ pattern: 'a_pattern', version: mineA.version });
  });

  it('a mapping whose field the caller may not see is left out of the list and of an order, and cannot be changed or deleted (404); the person who may see the field sees it', async () => {
    await urlValue(admin, 'vis_theme');
    const f = await choiceField(A, 'visibility_group');
    const hidden = await valueMap(admin, f, 'vis_theme', 'hidden_pattern');
    const plain = await valueMap(admin, fieldA, 'vis_theme', 'plain_pattern');
    // before: both are listed for the manager
    expect(ids(await listOf(admin, '/v1/tracking/value-maps'))).toEqual(
      expect.arrayContaining([hidden.id, plain.id]),
    );
    // the field gets a right after the mapping was made
    const root = await rig.t.raw('postgres');
    await root.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive' where id = $1`,
      [f.id],
    );

    const listRes = await call(admin, 'GET', '/v1/tracking/value-maps');
    const text = await listRes.text();
    expect(text).not.toContain(hidden.id);
    expect(text).not.toContain(f.id);
    expect(text).not.toContain(f.options.Spring as string);
    expect(text).toContain(plain.id); // it does not pass by listing nothing
    const own = ids(JSON.parse(text).data);
    // an order of what is seen works and the hidden one keeps its place
    expect(
      (await call(admin, 'PUT', '/v1/tracking/value-maps/order', { ids: [...own].reverse() })).status,
    ).toBe(200);
    // the same 404 as an unknown id on change and delete
    for (const [method, body, extra] of [
      ['PATCH', { pattern: 'poke' }, ifm(1)],
      ['DELETE', undefined, undefined],
    ] as const) {
      const blocked = await rig.whole(
        await call(admin, method, `/v1/tracking/value-maps/${hidden.id}`, body, extra),
      );
      const unknown = await rig.whole(
        await call(admin, method, `/v1/tracking/value-maps/${uuidv7()}`, body, extra),
      );
      expect(blocked.status, method).toBe(404);
      expect(blocked, method).toEqual(unknown);
    }
    // the person who holds the right sees it, so the answer above was not an empty list by luck
    expect(ids(await listOf(sensitive, '/v1/tracking/value-maps'))).toEqual(
      expect.arrayContaining([hidden.id, plain.id]),
    );
  });

  it('a mapping whose field is archived, or whose option is retired, stays listed with a warning code and can be deleted; it is not left out like a hidden one', async () => {
    await urlValue(admin, 'arch_theme');
    const f = await choiceField(A, 'archived_group');
    const g = await choiceField(A, 'retired_option_group');
    const onArchived = await valueMap(admin, f, 'arch_theme', 'arch_pattern');
    const onRetired = await valueMap(admin, g, 'arch_theme', 'retired_pattern');
    const plain = await valueMap(admin, fieldA, 'arch_theme', 'still_fine');
    await rig.t.db.withTenant(A.tenantId, async (tx) => {
      await archiveFieldDefinition(tx, rig.clock, actor, f.id);
      await updateFieldDefinition(tx, rig.clock, actor, g.id, {
        retireOptionIds: [g.options.Spring as string],
      });
    });
    const list = await listOf(admin, '/v1/tracking/value-maps');
    const by = (id: string) => list.find((m) => m.id === id) as { warnings: string[] } | undefined;
    expect(by(onArchived.id)?.warnings).toEqual(['field_archived']);
    expect(by(onRetired.id)?.warnings).toEqual(['option_archived']);
    expect(by(plain.id)?.warnings).toEqual([]);
    matches('TrackingValueMapList', { data: list });
    // it can be deleted (the way to tidy up), and the one that works is untouched
    expect((await call(admin, 'DELETE', `/v1/tracking/value-maps/${onArchived.id}`)).status).toBe(204);
    expect((await call(admin, 'DELETE', `/v1/tracking/value-maps/${onRetired.id}`)).status).toBe(204);
    const after = ids(await listOf(admin, '/v1/tracking/value-maps'));
    expect(after).not.toContain(onArchived.id);
    expect(after).toContain(plain.id);
  });

  it('the order with a hidden mapping: it keeps its place between the others, a hidden id in the list is the same 404 as an unknown id, and the positions the caller sees have no gap', async () => {
    const C = await makeTenant(rig.t.db, 'Tracking routes order', 'AE');
    const boss = await rig.member(C.tenantId, ['locations.view', 'tracking.manage']);
    const seesAll = await rig.member(C.tenantId, [
      'locations.view',
      'tracking.manage',
      'sensitive_data.view',
    ]);
    const visible = await choiceField(C, 'order_visible');
    const secret = await choiceField(C, 'order_secret');
    await urlValue(boss, 'order_theme');
    const m1 = await valueMap(boss, visible, 'order_theme', 'one');
    const h = await valueMap(boss, secret, 'order_theme', 'hidden');
    const m2 = await valueMap(boss, visible, 'order_theme', 'two');
    const root = await rig.t.raw('postgres');
    await root.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive' where id = $1`,
      [secret.id],
    );
    const inDatabase = async () =>
      (
        await root.query('select id from inquiry.url_value_map where tenant_id = $1 order by position, id', [
          C.tenantId,
        ])
      ).rows.map((r: { id: string }) => r.id);
    expect(await inDatabase()).toEqual([m1.id, h.id, m2.id]);
    expect(ids(await listOf(boss, '/v1/tracking/value-maps'))).toEqual([m1.id, m2.id]);
    expect((await listOf(boss, '/v1/tracking/value-maps')).map((m) => m.position)).toEqual([0, 1]);

    // a hidden id inside the list is the answer of an unknown id
    const withHidden = await rig.whole(
      await call(boss, 'PUT', '/v1/tracking/value-maps/order', { ids: [h.id, m2.id, m1.id] }),
    );
    const withUnknown = await rig.whole(
      await call(boss, 'PUT', '/v1/tracking/value-maps/order', { ids: [uuidv7(), m2.id, m1.id] }),
    );
    expect(withHidden.status).toBe(404);
    expect(withHidden).toEqual(withUnknown);
    expect(await inDatabase()).toEqual([m1.id, h.id, m2.id]); // nothing moved

    // the seen ones are put in a new order: the hidden one stays between them, and the answers show positions 0 and 1
    const ordered = await call(boss, 'PUT', '/v1/tracking/value-maps/order', { ids: [m2.id, m1.id] });
    expect(ordered.status).toBe(200);
    const answer = (await ordered.json()).data as { id: string; position: number }[];
    expect(answer.map((r) => [r.id, r.position])).toEqual([
      [m2.id, 0],
      [m1.id, 1],
    ]);
    expect(await inDatabase()).toEqual([m2.id, h.id, m1.id]);
    expect((await listOf(boss, '/v1/tracking/value-maps')).map((m) => [m.id, m.position])).toEqual([
      [m2.id, 0],
      [m1.id, 1],
    ]);
    // the person who sees all three has all of them in the stored order, with no gap
    expect((await listOf(seesAll, '/v1/tracking/value-maps')).map((m) => [m.id, m.position])).toEqual([
      [m2.id, 0],
      [h.id, 1],
      [m1.id, 2],
    ]);
  });

  it('a mapping on a purged field that carried a right is not listed for a person without that right, and is for the one with it', async () => {
    const C = await makeTenant(rig.t.db, 'Tracking routes purged', 'AE');
    const boss = await rig.member(C.tenantId, ['locations.view', 'tracking.manage']);
    const seesAll = await rig.member(C.tenantId, [
      'locations.view',
      'tracking.manage',
      'sensitive_data.view',
    ]);
    const gone = await choiceField(C, 'purged_secret');
    const plainField = await choiceField(C, 'purged_plain');
    await urlValue(boss, 'purge_theme');
    const hidden = await valueMap(boss, gone, 'purge_theme', 'secret');
    const shown = await valueMap(boss, plainField, 'purge_theme', 'plain');
    const root = await rig.t.raw('postgres');
    await root.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive', status = 'purged' where id = $1`,
      [gone.id],
    );
    const text = await (await call(boss, 'GET', '/v1/tracking/value-maps')).text();
    expect(text).not.toContain(hidden.id);
    expect(text).not.toContain(gone.id);
    expect(text).toContain(shown.id); // not an empty list
    expect(ids(await listOf(seesAll, '/v1/tracking/value-maps'))).toEqual(
      expect.arrayContaining([hidden.id, shown.id]),
    );
    const blocked = await rig.whole(await call(boss, 'DELETE', `/v1/tracking/value-maps/${hidden.id}`));
    const unknown = await rig.whole(await call(boss, 'DELETE', `/v1/tracking/value-maps/${uuidv7()}`));
    expect(blocked.status).toBe(404);
    expect(blocked).toEqual(unknown);
  });

  it('a repeated write with the same Idempotency-Key makes one mapping and answers the same', async () => {
    await urlValue(admin, 'idem_theme');
    const key = uuidv7();
    const body = {
      url_name: 'idem_theme',
      field_id: fieldA.id,
      option_id: fieldA.options.Spring,
      match: 'exact',
      pattern: 'idem_pattern',
    };
    const first = await call(admin, 'POST', '/v1/tracking/value-maps', body, { 'idempotency-key': key });
    const second = await call(admin, 'POST', '/v1/tracking/value-maps', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.json());
    expect(
      (await listOf(admin, '/v1/tracking/value-maps')).filter((m) => m.pattern === 'idem_pattern'),
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('source rules', () => {
  it('the starting Google Ads rules are there from the first read of a business whose set-up job never ran; a deleted one does not come back', async () => {
    const fresh = await makeTenant(rig.t.db, 'Tracking routes fresh', 'AE');
    const owner = await rig.member(fresh.tenantId, ['locations.view', 'tracking.manage']);
    const rules = await listOf(owner, '/v1/tracking/source-rules');
    matches('TrackingSourceRuleList', { data: rules });
    expect(rules.map((r) => r.url_name).sort()).toEqual(['gbraid', 'gclid', 'wbraid']);
    expect(
      rules.every((r) => r.standard === true && r.category === 'google_ads' && r.match === 'present'),
    ).toBe(true);
    const gbraid = rules.find((r) => r.url_name === 'gbraid') as { id: string };
    expect((await call(owner, 'DELETE', `/v1/tracking/source-rules/${gbraid.id}`)).status).toBe(204);
    expect((await listOf(owner, '/v1/tracking/source-rules')).map((r) => r.url_name).sort()).toEqual([
      'gclid',
      'wbraid',
    ]);
  });

  it('a read in maintenance writes nothing: the starting rules are shown, no row and no audit entry is made; the first read in normal operation makes them and a second writes nothing more', async () => {
    const C = await makeTenant(rig.t.db, 'Tracking routes maintenance', 'AE');
    const owner = await rig.member(C.tenantId, ['locations.view', 'tracking.manage']);
    const root = await rig.t.raw('postgres');
    const counts = async () =>
      (
        await root.query(
          `select (select count(*)::int from inquiry.url_value where tenant_id = $1) as values,
                  (select count(*)::int from inquiry.source_rule where tenant_id = $1) as rules,
                  (select count(*)::int from platform.audit_log where tenant_id = $1 and action like 'tracking.%') as audits`,
          [C.tenantId],
        )
      ).rows[0] as { values: number; rules: number; audits: number };
    expect(await counts()).toEqual({ values: 0, rules: 0, audits: 0 });
    await root.query(
      `update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1`,
      [C.tenantId],
    );
    const held = await call(owner, 'GET', '/v1/tracking/source-rules');
    expect(held.status).toBe(200);
    const shown = (await held.json()).data as { id: string; url_name: string; category: string }[];
    expect(shown.map((r) => r.url_name).sort()).toEqual(['gbraid', 'gclid', 'wbraid']);
    expect(await counts(), 'a read in maintenance').toEqual({ values: 0, rules: 0, audits: 0 });
    // the other lists also show their starting rows without writing
    expect((await call(owner, 'GET', '/v1/tracking/url-values')).status).toBe(200);
    expect(await counts(), 'a URL values read in maintenance').toEqual({ values: 0, rules: 0, audits: 0 });

    await root.query(`update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`, [
      C.tenantId,
    ]);
    // a suspended business: the same, a read writes nothing
    await root.query(`update platform.tenant set state = 'suspended' where id = $1`, [C.tenantId]);
    await call(owner, 'GET', '/v1/tracking/source-rules');
    expect(await counts(), 'a read while suspended').toEqual({ values: 0, rules: 0, audits: 0 });
    await root.query(`update platform.tenant set state = 'active' where id = $1`, [C.tenantId]);
    const after = await listOf(owner, '/v1/tracking/source-rules');
    expect(ids(after).sort(), 'the written rules have the ids they were shown with').toEqual(
      shown.map((r) => r.id).sort(),
    );
    const made = await counts();
    expect(made).toMatchObject({ values: 13, rules: 3 });
    expect(made.audits).toBeGreaterThan(0);
    expect((await call(owner, 'GET', '/v1/tracking/source-rules')).status).toBe(200);
    expect((await call(owner, 'GET', '/v1/tracking/url-values')).status).toBe(200);
    expect(await counts(), 'a second read').toEqual(made);
  });

  it('adds, orders, changes with If-Match and deletes; a changed URL name answers the NEW id; a rule on a click id may only ask whether it is there', async () => {
    await urlValue(admin, 'ref_name');
    await urlValue(admin, 'ref_other');
    const r1 = await sourceRule(admin, 'ref_name', 'insta');
    const r2 = await sourceRule(admin, 'ref_name', 'tiktok', 'other');
    matches('TrackingWritten', r1);
    const list = await listOf(admin, '/v1/tracking/source-rules');
    expect(list.at(-2)).toMatchObject({
      id: r1.id,
      url_name: 'ref_name',
      match: 'starts_with',
      pattern: 'insta',
      category: 'organic_social',
      standard: false,
    });
    const all = ids(list);
    const reversed = [...all].reverse();
    expect((await call(admin, 'PUT', '/v1/tracking/source-rules/order', { ids: reversed })).status).toBe(200);
    expect(ids(await listOf(admin, '/v1/tracking/source-rules'))).toEqual(reversed);
    expect((await call(admin, 'PUT', '/v1/tracking/source-rules/order', { ids: all.slice(1) })).status).toBe(
      400,
    );
    expect(ids(await listOf(admin, '/v1/tracking/source-rules'))).toEqual(reversed);

    expect((await call(admin, 'PATCH', `/v1/tracking/source-rules/${r1.id}`, { pattern: 'x' })).status).toBe(
      428,
    );
    const cur = (await listOf(admin, '/v1/tracking/source-rules')).find((r) => r.id === r1.id) as {
      version: number;
      position: number;
    };
    const renamed = await call(
      admin,
      'PATCH',
      `/v1/tracking/source-rules/${r1.id}`,
      { url_name: 'ref_other' },
      ifm(cur.version),
    );
    expect(renamed.status).toBe(200);
    const newId = (await renamed.json()).id as string;
    expect(newId).not.toBe(r1.id);
    const after = await listOf(admin, '/v1/tracking/source-rules');
    expect(ids(after)).toContain(newId);
    expect(ids(after)).not.toContain(r1.id);
    expect(after.find((r) => r.id === newId)).toMatchObject({
      url_name: 'ref_other',
      pattern: 'insta',
      position: cur.position,
    });
    expect(
      (await call(admin, 'PATCH', `/v1/tracking/source-rules/${r1.id}`, { pattern: 'z' }, ifm(1))).status,
    ).toBe(404);
    expect(
      (await call(admin, 'PATCH', `/v1/tracking/source-rules/${newId}`, { pattern: 'z' }, ifm(cur.version)))
        .status,
    ).toBe(412);

    // a rule on a click id with a pattern is refused
    const clickRule = await call(admin, 'POST', '/v1/tracking/source-rules', {
      url_name: 'gclid',
      match: 'starts_with',
      pattern: 'abc',
      category: 'google_ads',
    });
    expect(clickRule.status).toBe(400);
    expect((await problemCode(clickRule)).errors).toEqual([{ field: 'url_name', code: 'present_only' }]);

    expect((await call(admin, 'DELETE', `/v1/tracking/source-rules/${r2.id}`)).status).toBe(204);
    expect(ids(await listOf(admin, '/v1/tracking/source-rules'))).not.toContain(r2.id);
    expect((await call(admin, 'DELETE', `/v1/tracking/source-rules/${r2.id}`)).status).toBe(404);
  });

  it('a warning comes back and never refuses: a pattern that looks like a number, an ignored URL name', async () => {
    await urlValue(admin, 'warn_rule', { state: 'ignored' });
    const res = await call(admin, 'POST', '/v1/tracking/source-rules', {
      url_name: 'warn_rule',
      match: 'exact',
      pattern: '0501234567890',
      category: 'other',
    });
    expect(res.status).toBe(201);
    expect((await res.json()).warnings.sort()).toEqual(['looks_personal', 'value_ignored']);
  });

  it("another business's rule and order list answer like unknown ones; the other business still works with its own", async () => {
    await urlValue(admin, 'iso_rule_name');
    await urlValue(adminB, 'iso_rule_name');
    const mineA = await sourceRule(admin, 'iso_rule_name', 'only_a');
    const mineB = await sourceRule(adminB, 'iso_rule_name', 'only_b');
    for (const [method, body, extra] of [
      ['PATCH', { pattern: 'taken_over' }, ifm(1)],
      ['DELETE', undefined, undefined],
    ] as const) {
      const foreign = await rig.whole(
        await call(adminB, method, `/v1/tracking/source-rules/${mineA.id}`, body, extra),
      );
      const unknown = await rig.whole(
        await call(adminB, method, `/v1/tracking/source-rules/${uuidv7()}`, body, extra),
      );
      const malformed = await rig.whole(
        await call(adminB, method, '/v1/tracking/source-rules/not-an-id', body, extra),
      );
      expect(foreign.status, method).toBe(404);
      expect(foreign, method).toEqual(unknown);
      expect(malformed, method).toEqual(unknown);
    }
    const ownB = ids(await listOf(adminB, '/v1/tracking/source-rules'));
    expect(ownB).toContain(mineB.id);
    expect(ownB).not.toContain(mineA.id);
    const withForeign = await rig.whole(
      await call(adminB, 'PUT', '/v1/tracking/source-rules/order', { ids: [mineA.id, ...ownB] }),
    );
    const withUnknown = await rig.whole(
      await call(adminB, 'PUT', '/v1/tracking/source-rules/order', { ids: [uuidv7(), ...ownB] }),
    );
    expect(withForeign.status).toBe(404);
    expect(withForeign).toEqual(withUnknown);
    expect((await listOf(admin, '/v1/tracking/source-rules')).find((r) => r.id === mineA.id)).toMatchObject({
      pattern: 'only_a',
      version: mineA.version,
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('who may use the routes', () => {
  /** every route of the tag with a request that is wrong on purpose, so a 403 can only come from the right, never from the body */
  const routes = (
    web: string,
    map: string,
    rule: string,
  ): [string, string, unknown?, Record<string, string>?][] => [
    ['POST', '/v1/tracking/websites', {}],
    ['PATCH', `/v1/tracking/websites/${web}`, {}, ifm(1)],
    ['GET', '/v1/tracking/url-values'],
    ['POST', '/v1/tracking/url-values', {}],
    ['PATCH', '/v1/tracking/url-values/utm_source', {}, ifm(1)],
    ['GET', '/v1/tracking/names-seen'],
    ['GET', '/v1/tracking/fields'],
    ['GET', '/v1/tracking/value-maps'],
    ['POST', '/v1/tracking/value-maps', {}],
    ['PUT', '/v1/tracking/value-maps/order', { ids: 'not a list' }],
    ['PATCH', `/v1/tracking/value-maps/${map}`, {}, ifm(1)],
    ['DELETE', `/v1/tracking/value-maps/${map}`],
    ['GET', '/v1/tracking/source-rules'],
    ['POST', '/v1/tracking/source-rules', {}],
    ['PUT', '/v1/tracking/source-rules/order', { ids: 'not a list' }],
    ['PATCH', `/v1/tracking/source-rules/${rule}`, {}, ifm(1)],
    ['DELETE', `/v1/tracking/source-rules/${rule}`],
  ];

  it('without tracking.manage (none at all, or for one Location only, or integrations.view) every route is 403, also with a body that is wrong; the manager is not refused on the same requests', async () => {
    const web = (await website(admin, 'Rights website')).id;
    await urlValue(admin, 'rights_theme');
    const map = (await valueMap(admin, fieldA, 'rights_theme', 'rights')).id;
    const rule = (await sourceRule(admin, 'rights_theme', 'rights')).id;
    const all = routes(web, map, rule);
    for (const [who, label] of [
      [nobody, 'nobody'],
      [locOnly, 'one Location only'],
      [integrations, 'integrations.view'],
    ] as const) {
      for (const [method, path, body, extra] of all) {
        const res = await call(who, method, path, body, extra);
        expect(res.status, `${label}: ${method} ${path}`).toBe(403);
      }
    }
    // a 403 is the same for every route and carries nothing about the record, and nothing was deleted or changed
    const denied = await rig.whole(await call(nobody, 'DELETE', `/v1/tracking/source-rules/${rule}`));
    const deniedUnknown = await rig.whole(
      await call(nobody, 'DELETE', `/v1/tracking/source-rules/${uuidv7()}`),
    );
    expect(denied).toEqual(deniedUnknown);
    expect(ids(await listOf(admin, '/v1/tracking/source-rules'))).toContain(rule);
    expect(ids(await listOf(admin, '/v1/tracking/value-maps'))).toContain(map);
    // mutation: the same requests as the manager are answered by the route itself (never 401 or 403)
    for (const [method, path, body, extra] of all) {
      const res = await call(admin, method, path, body, extra);
      expect([401, 403], `manager: ${method} ${path}`).not.toContain(res.status);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('what a business typed stays in its own table', () => {
  it('a pattern and a label reach no log line, no audit row, no change-feed entry, no event and no stored idempotent answer; the names do reach the audit', async () => {
    const PATTERN = 'zqx-pattern-7731';
    const LABEL = 'Zqx Label Seven';
    await urlValue(admin, 'privacy_name', { label: LABEL });
    const m = await valueMap(admin, fieldA, 'privacy_name', PATTERN);
    const r = await sourceRule(admin, 'privacy_name', PATTERN);
    await call(
      admin,
      'PATCH',
      `/v1/tracking/value-maps/${m.id}`,
      { pattern: `${PATTERN}-2` },
      ifm(m.version),
    );
    await call(
      admin,
      'PATCH',
      `/v1/tracking/source-rules/${r.id}`,
      { pattern: `${PATTERN}-3` },
      ifm(r.version),
    );
    await call(admin, 'PATCH', '/v1/tracking/url-values/privacy_name', { label: `${LABEL} 2` }, ifm(1));
    // the answers of the writes carry ids, names, versions and warnings: no pattern, no label
    const wrote = await call(admin, 'POST', '/v1/tracking/source-rules', {
      url_name: 'privacy_name',
      match: 'exact',
      pattern: `${PATTERN}-4`,
      category: 'other',
    });
    const wroteText = await wrote.text();
    expect(wrote.status).toBe(201);
    expect(wroteText).not.toContain(PATTERN);

    expect(logLine('zqx-pattern'), 'log lines').toEqual([]);
    expect(logLine('Zqx Label'), 'log lines').toEqual([]);
    const holders = await rowsHolding(
      rig.t,
      ['zqx-pattern', 'zqx label'],
      // the two tables of the settings themselves hold what the business typed, nothing else may
      (table) => !['inquiry.url_value_map', 'inquiry.source_rule', 'inquiry.url_value'].includes(table),
    );
    expect(holders).toEqual({});
    // the audit rows exist and name the URL name (a name is not personal data)
    const root = await rig.t.raw('postgres');
    const audits = (
      await root.query(
        `select action, data from platform.audit_log where tenant_id = $1 and action like 'tracking.%' and data::text like '%privacy_name%'`,
        [A.tenantId],
      )
    ).rows;
    expect(audits.length).toBeGreaterThan(0);
  });
});
