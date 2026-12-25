// M16-05 part 05c, the staff routes of the incoming webhooks (`/v1/integrations/lead-sources`), on the real composed API, real
// PostgreSQL 18, the real worker and the platform clock (TestClock). Written from the task's criteria, the approved plan and the
// changes after its check, not from the code. Synthetic data only; a secret is only ever read from an answer of the product.
//
// Criteria proved here:
//   * "A test from an unknown tool can be mapped and switched on without code" (plan test 10): add a source, get the secret, send a
//     test, see its field names and values, map them (UTM values included), switch on, send, and the lead is there with its values,
//     its source category, its Location and its visit; a delivery made before the switch makes no lead;
//   * secrets: shown once (not in the list, the detail, the last test, the map, a repeated request with the same Idempotency-Key, a
//     log line, an audit row or any table); a new secret works at once, the old one for 24 hours more (23:59 yes, 24:01 no), "stop
//     the old one now" works at once even with a warm cache; a key id in a body is refused or ignored, never bound; a second
//     rotation inside the overlap is refused;
//   * isolation: another business's source, its last test, its map, its unmapped answers and its Location answer 404 or 400 exactly
//     like an unknown one and change nothing; each business reads its own (so none passes by seeing nothing); without
//     `integrations.manage` every route is 403 (also before the body is read) and changes nothing; the values of a test and the
//     samples of unmapped answers need `contacts.view` as well;
//   * warnings, not blocks: switching on a source with no phone or e-mail mapping, an id field that is a phone, an id field the
//     test did not have: the switch succeeds and the answer says so (product rule: warnings, no locks);
//   * a field name of only 7 to 15 digits is not shown in a test (the count is), and a path typed by hand works;
//   * version checks: no If-Match 428, an old one 412, and of several changes at the same moment exactly one wins.
// Not covered: the wording of warnings; the screens (M16-07); the guide text; what a stuck lead does (test/lead-webhook-stuck-api.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { newSecretRef } from '../src/platform/secrets/index.ts';
import { reserveKey } from '../src/platform/webhooks/index.ts';
import { WEBHOOK_KEY_PURPOSE } from '../src/platform/webhooks/keys.ts';
import {
  BASE,
  DAY,
  eventId,
  HOUR,
  type Json,
  marker,
  phoneAE,
  type StaffRig,
  secretsIn,
  startStaffRig,
  type Who,
} from './support/lead-source-staff-rig.ts';

const MIN = 60_000;
let rig: StaffRig;
let seq = 0;

beforeAll(async () => {
  rig = await startStaffRig();
}, 180_000);
afterAll(async () => rig?.stop());

interface Made {
  id: string;
  publicId: string;
  secret: string;
  locationId: string;
  json: Json;
}
const locationOf = (who: Who) => who.tenant.locationIds[0] as string;
async function make(who: Who, over: Json = {}): Promise<Made> {
  const r = await rig.call(who, 'POST', BASE, {
    body: { name: `Synthetic tool ${++seq}`, location_id: locationOf(who), ...over },
  });
  expect(r.status, r.text).toBe(201);
  expect(typeof r.json.secret, 'the secret comes with the answer that made the source').toBe('string');
  return {
    id: r.json.source.id,
    publicId: r.json.source.public_id,
    secret: r.json.secret,
    locationId: r.json.source.location_id,
    json: r.json,
  };
}
const etagOf = async (who: Who, id: string) =>
  (await rig.call(who, 'GET', `${BASE}/${id}`)).headers.get('etag') as string;
const detail = async (who: Who, id: string) => {
  const r = await rig.call(who, 'GET', `${BASE}/${id}`);
  expect(r.status, r.text).toBe(200);
  return r.json;
};
const change = async (who: Who, id: string, body: Json) =>
  rig.call(who, 'PATCH', `${BASE}/${id}`, { body, etag: await etagOf(who, id) });
const putMap = async (who: Who, id: string, mappings: Json[]) =>
  rig.call(who, 'PUT', `${BASE}/${id}/field-map`, { body: { mappings }, etag: await etagOf(who, id) });
const lastTest = async (who: Who, id: string) => {
  const r = await rig.call(who, 'GET', `${BASE}/${id}/last-test`);
  expect(r.status, r.text).toBe(200);
  return r.json;
};
const contact = (path: string, field: string) => ({ path, kind: 'contact', target: { field } });
const usual = [
  contact('contact.phone', 'phone'),
  contact('contact.name', 'full_name'),
  contact('contact.email', 'email'),
];
/** a source switched on with the usual paths mapped */
async function active(who: Who, over: Json = {}): Promise<Made> {
  const m = await make(who, over);
  expect((await putMap(who, m.id, usual)).status).toBe(200);
  const r = await change(who, m.id, { status: 'active' });
  expect(r.status, r.text).toBe(200);
  return m;
}
const body = (phone = phoneAE(), over: Json = {}) => ({
  event: { id: eventId() },
  contact: { name: 'Synthetic Tool Person', phone },
  ...over,
});
const send = (m: Made, secret: string, b: unknown) => rig.deliver(m.publicId, secret, b);

describe('plan test 10: an unknown tool, without code', () => {
  it('add, secret once, test, field names and values, map with UTM values, switch on, send: the lead has its values and its visit; a delivery before the switch makes none', async () => {
    const made = await make(rig.managerA, { source_category: 'referral' });
    expect(made.json.source.status, 'a new source is a test source').toBe('testing');
    expect(made.json.source.secrets).toHaveLength(1);
    expect(secretsIn(made.secret), 'the secret is the product\u2019s own').toHaveLength(1);

    // the tool sends a test: nothing is made, the names and values are kept for the settings
    const phone0 = phoneAE();
    const name0 = marker('Namey');
    const landing = 'https://shop.example.com/offer?utm_medium=email_blast';
    const shape = (phone: string, name: string) => ({
      submission: { id: eventId(), answers: { mobile: phone, fullname: name } },
      ctx: { src: 'brand_news', cmp: 'spring_smile', landing },
      utm_term: 'braces',
    });
    expect((await send(made, made.secret, shape(phone0, name0))).status).toBe(202);
    await rig.settle(2);
    expect(await rig.leadsOf(rig.A, phone0), 'a test makes no lead').toHaveLength(0);
    expect(await rig.inbox(made.id), 'and no entry').toHaveLength(0);

    // the settings show the test: every field name with its type and value, and what the platform does by itself
    const seen = await lastTest(rig.managerA, made.id);
    const byPath = new Map<string, Json>(seen.fields.map((f: Json) => [f.path, f]));
    for (const p of [
      'submission.answers.mobile',
      'submission.answers.fullname',
      'ctx.src',
      'ctx.cmp',
      'ctx.landing',
      'utm_term',
    ])
      expect(byPath.has(p), `the test shows ${p}`).toBe(true);
    expect(byPath.get('submission.answers.mobile')?.values).toEqual([phone0]);
    expect(byPath.get('submission.answers.mobile')?.mapping).toBeNull();
    expect(
      byPath.get('utm_term')?.automatic,
      'a value named like a URL value goes to the visit by itself',
    ).toBe('visit');
    expect(seen.values_shown).toBe(true);
    expect(seen.tests_received).toBe(1);

    // map it, UTM values included, by the business, with no code
    const saved = await putMap(rig.managerA, made.id, [
      contact('submission.answers.mobile', 'phone'),
      contact('submission.answers.fullname', 'full_name'),
      { path: 'ctx.src', kind: 'visit', target: { part: 'value', name: 'utm_source' } },
      { path: 'ctx.cmp', kind: 'visit', target: { part: 'value', name: 'utm_campaign' } },
      { path: 'ctx.landing', kind: 'visit', target: { part: 'page' } },
    ]);
    expect(saved.status, saved.text).toBe(200);
    expect(saved.json.data.map((m: Json) => m.path).sort()).toEqual(
      [
        'ctx.cmp',
        'ctx.landing',
        'ctx.src',
        'submission.answers.fullname',
        'submission.answers.mobile',
      ].sort(),
    );
    expect(saved.json.warnings, 'a phone is mapped').not.toContain('no_contact_field');
    const after = await lastTest(rig.managerA, made.id);
    expect(after.values_shown, 'the values go once the map is saved').toBe(false);
    expect(after.fields.every((f: Json) => f.values === null)).toBe(true);
    expect(after.fields.find((f: Json) => f.path === 'ctx.src')?.mapping?.kind).toBe('visit');
    expect(JSON.stringify(after), 'no value is shown after the save').not.toContain(name0);

    // still a test: a delivery now makes no lead
    const early = phoneAE();
    expect((await send(made, made.secret, shape(early, marker('Early')))).status).toBe(202);
    await rig.settle(2);
    expect(await rig.leadsOf(rig.A, early), 'a source that is not switched on makes no lead').toHaveLength(0);

    // switch on
    const on = await change(rig.managerA, made.id, { status: 'active' });
    expect(on.status, on.text).toBe(200);
    expect(on.json.status).toBe('active');

    const phone = phoneAE();
    const name = marker('Namey');
    expect((await send(made, made.secret, shape(phone, name))).status).toBe(202);
    await rig.drain();
    const leads = await rig.leadsOf(rig.A, phone);
    expect(leads, 'the lead is there').toHaveLength(1);
    expect(await rig.contactNameOf(rig.A, phone), 'with the name the tool sent').toBe(name);
    const touch = await rig.firstTouchOf(rig.A, phone);
    expect(touch?.sourceCategory, 'the source\u2019s category').toBe('referral');
    expect(touch?.locationId, 'the source\u2019s Location').toBe(made.locationId);
    const visit = await rig.visitOf(rig.A, leads[0] as string);
    const first = Object.fromEntries(
      visit.values.filter((v) => v.kind === 'first').map((v) => [v.name, v.value]),
    );
    expect(first.utm_source, 'mapped by the business').toBe('brand_news');
    expect(first.utm_campaign).toBe('spring_smile');
    expect(first.utm_term, 'named like a URL value: used without a mapping').toBe('braces');
    expect(first.utm_medium, 'a mapped page address gives the values of its query').toBe('email_blast');
    expect(visit.touches.find((x) => x.kind === 'first')?.page ?? '').toContain('shop.example.com/offer');
    // the delivery of the test time is still no lead (control for "the lead is there only because it is on")
    expect(await rig.leadsOf(rig.A, phone0)).toHaveLength(0);
    expect(await rig.leadsOf(rig.A, early)).toHaveLength(0);
  });
});

describe('secrets', () => {
  it('shown once: not in the list, the detail, the test, the map, a repeated request, a log line, an audit row or any table', async () => {
    const key = crypto.randomUUID();
    const first = await rig.call(rig.managerA, 'POST', BASE, {
      key,
      body: { name: `Once ${++seq}`, location_id: locationOf(rig.managerA) },
    });
    expect(first.status, first.text).toBe(201);
    const secret1 = first.json.secret as string;
    const id = first.json.source.id as string;
    expect(secretsIn(first.text)).toEqual([secret1]);

    const again = await rig.call(rig.managerA, 'POST', BASE, {
      key,
      body: { name: first.json.source.name, location_id: locationOf(rig.managerA) },
    });
    expect(again.status, again.text).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.json.secret, 'a repeat of the request answers null').toBeNull();
    expect(again.json.source.id, 'and made no second source').toBe(id);
    expect(
      (await rig.call(rig.managerA, 'GET', BASE)).json.data.filter((s: Json) => s.id === id),
    ).toHaveLength(1);

    // the rotation: its secret is in its own answer only, a repeat answers null
    const rkey = crypto.randomUUID();
    const rotated = await rig.call(rig.managerA, 'POST', `${BASE}/${id}/rotate-secret`, {
      key: rkey,
      etag: await etagOf(rig.managerA, id),
    });
    expect(rotated.status, rotated.text).toBe(200);
    const secret2 = rotated.json.secret as string;
    expect(secretsIn(secret2)).toHaveLength(1);
    expect(secret2).not.toBe(secret1);
    const rotatedAgain = await rig.call(rig.managerA, 'POST', `${BASE}/${id}/rotate-secret`, {
      key: rkey,
      etag: await etagOf(rig.managerA, id),
    });
    expect(rotatedAgain.headers.get('idempotent-replayed')).toBe('true');
    expect(rotatedAgain.json.secret).toBeNull();

    // every read: no secret
    const reads = [
      await rig.call(rig.managerA, 'GET', BASE),
      await rig.call(rig.managerA, 'GET', `${BASE}/${id}`),
      await rig.call(rig.managerA, 'GET', `${BASE}/${id}/last-test`),
      await rig.call(rig.managerA, 'GET', `${BASE}/${id}/field-map`),
      await rig.call(rig.managerA, 'GET', `${BASE}/${id}/unmapped-answers`),
    ];
    for (const r of reads) {
      expect(r.status, r.text).toBe(200);
      expect(secretsIn(r.text), 'no secret in a read').toEqual([]);
    }
    const publicId = await rig.publicIdOf(id);
    // a wrong delivery and a right one leave nothing either
    expect((await rig.deliver(publicId, secret2, body())).status).toBe(202);
    await rig.drain();
    const needles = [secret1, secret2];
    expect(rig.logLines.join('\n').toLowerCase()).not.toContain(secret1.toLowerCase());
    expect(rig.logLines.join('\n').toLowerCase()).not.toContain(secret2.toLowerCase());
    expect(await rig.scanAll(needles), 'no table of the database holds a secret').toEqual({});
    const audit = await rig.auditRows(rig.A, 'lead_source.%');
    expect(
      audit.map((a) => a.action),
      'control: the source\u2019s own life is audited',
    ).toEqual(expect.arrayContaining(['lead_source.created', 'lead_source.key_rotated']));
    expect(JSON.stringify(audit)).not.toContain(publicId);
    expect(
      await rig.scanAll([publicId]),
      'the public id is in the source\u2019s row and nowhere else',
    ).toEqual({
      'inbound.lead_source': 1,
    });
  });

  it('a new secret works at once and the old one 24 hours more (23:59 yes, 24:01 no); the new one keeps working', async () => {
    const m = await active(rig.managerA);
    expect((await send(m, m.secret, body())).status).toBe(202);
    const rotated = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/rotate-secret`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(rotated.status, rotated.text).toBe(200);
    const fresh = rotated.json.secret as string;
    expect(rotated.json.source.secrets, 'two secrets in the overlap').toHaveLength(2);
    expect(rotated.json.source.secrets.filter((s: Json) => s.expires_at !== null)).toHaveLength(1);
    expect((await send(m, fresh, body())).status, 'the new one at once').toBe(202);
    expect((await send(m, m.secret, body())).status, 'the old one too').toBe(202);

    await rig.advance(23 * HOUR + 59 * MIN);
    expect((await send(m, m.secret, body())).status, 'the old one at 23:59').toBe(202);
    expect((await send(m, fresh, body())).status).toBe(202);
    await rig.advance(2 * MIN);
    expect((await send(m, m.secret, body())).status, 'the old one at 24:01').toBe(401);
    expect((await send(m, fresh, body())).status, 'the new one after it').toBe(202);
    await rig.drain();
    expect((await detail(rig.managerA, m.id)).secrets, 'only the new secret is left').toHaveLength(1);
  });

  it('"stop the old one now" works at once, also when the old secret was just used; a second one is refused inside the overlap; with no overlap it changes nothing', async () => {
    const m = await active(rig.managerA);
    const rotated = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/rotate-secret`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    const fresh = rotated.json.secret as string;
    const second = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/rotate-secret`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(second.status, 'a rotation inside the overlap is refused').toBe(409);
    expect(second.json.code).toBe('key_overlap_active');
    expect(secretsIn(second.text), 'and shows no secret').toEqual([]);

    expect((await send(m, m.secret, body())).status, 'the old one, used just now (a warm cache)').toBe(202);
    const revoked = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/previous-secret/revoke`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(revoked.status, revoked.text).toBe(200);
    expect(revoked.json.secrets).toHaveLength(1);
    expect((await send(m, m.secret, body())).status, 'the old one is refused at once').toBe(401);
    expect((await send(m, fresh, body())).status, 'the new one is not touched').toBe(202);

    const before = await detail(rig.managerA, m.id);
    const nothing = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/previous-secret/revoke`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(nothing.status).toBe(200);
    expect(nothing.json.version, 'without an old secret nothing changes').toBe(before.version);
  });

  it('a key id in a body is refused or ignored, never bound: to a new source, to a rotation, of this business or of another', async () => {
    const own = await reserved(rig.managerA);
    const foreign = await reserved(rig.managerB);
    const sources = async () => (await rig.call(rig.managerA, 'GET', BASE)).json.data.length;
    const before = await sources();
    for (const k of [own, foreign]) {
      for (const field of ['key_id', 'secret_id', 'keyId']) {
        const r = await rig.call(rig.managerA, 'POST', BASE, {
          body: { name: 'Smuggled', location_id: locationOf(rig.managerA), [field]: k },
        });
        expect(r.status, `${field}: ${r.text}`).toBe(400);
      }
    }
    expect(await sources(), 'nothing was made').toBe(before);

    const m = await make(rig.managerA);
    for (const k of [own, foreign]) {
      const r = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/rotate-secret`, {
        body: { key_id: k, secret_id: k },
        etag: await etagOf(rig.managerA, m.id),
      });
      expect([200, 400], r.text).toContain(r.status);
      if (r.status === 200) {
        expect(
          r.json.source.secrets.map((s: Json) => s.id),
          'the key it bound is its own',
        ).not.toContain(k);
        // the rotation made its own, so the overlap now stands: the next try is the refusal, not a second binding
        await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/previous-secret/revoke`, {
          etag: await etagOf(rig.managerA, m.id),
        });
      }
    }
    for (const k of [own, foreign]) {
      const row = (await rig.pg.query('select lead_source_id from platform.webhook_key where id = $1', [k]))
        .rows[0];
      expect(row.lead_source_id, 'the named key still belongs to nobody').toBeNull();
    }
  });
});

/** A key reserved by the business, not bound to anything: what a body could try to name. */
async function reserved(who: Who): Promise<string> {
  const ref = newSecretRef(WEBHOOK_KEY_PURPOSE);
  return rig.t.db.withTenant(who.tenant.tenantId, (tx) =>
    reserveKey(
      tx,
      { clock: rig.clock, registry: rig.runtime.registry },
      { scheme: 'v1', ref, publicKey: null },
      uuidv7(),
    ),
  );
}

describe('isolation: another business\u2019s source', () => {
  it('every route answers a foreign id like an unknown one and changes nothing; each business reads its own', async () => {
    const mine = await active(rig.managerA);
    await rig.deliver(mine.publicId, mine.secret, body(phoneAE(), { note: 'x' }), {
      headers: { 'x-webhook-test': 'true' },
    });
    const theirs = await active(rig.managerB);
    // the controls first: each side reads its own source, its last test, its map and its unmapped answers
    for (const [who, m] of [
      [rig.managerA, mine],
      [rig.managerB, theirs],
    ] as const)
      for (const path of ['', '/last-test', '/field-map', '/unmapped-answers'])
        expect((await rig.call(who, 'GET', `${BASE}/${m.id}${path}`)).status, `${path} of its own`).toBe(200);
    expect((await rig.call(rig.managerB, 'GET', BASE)).json.data.map((s: Json) => s.id)).toContain(theirs.id);
    expect((await rig.call(rig.managerB, 'GET', BASE)).json.data.map((s: Json) => s.id)).not.toContain(
      mine.id,
    );
    expect((await rig.call(rig.managerA, 'GET', BASE)).json.data.map((s: Json) => s.id)).not.toContain(
      theirs.id,
    );

    const snapshot = async () => ({
      source: await detail(rig.managerA, mine.id),
      map: (await rig.call(rig.managerA, 'GET', `${BASE}/${mine.id}/field-map`)).json,
      test: (await rig.call(rig.managerA, 'GET', `${BASE}/${mine.id}/last-test`)).json,
    });
    const before = await snapshot();
    const routes = (id: string): [string, string, Json?][] => [
      ['GET', `${BASE}/${id}`],
      ['PATCH', `${BASE}/${id}`, { name: 'Taken over', status: 'paused' }],
      ['DELETE', `${BASE}/${id}`],
      ['POST', `${BASE}/${id}/rotate-secret`],
      ['POST', `${BASE}/${id}/previous-secret/revoke`],
      ['GET', `${BASE}/${id}/last-test`],
      ['GET', `${BASE}/${id}/field-map`],
      ['PUT', `${BASE}/${id}/field-map`, { mappings: [] }],
      ['GET', `${BASE}/${id}/unmapped-answers`],
      ['POST', `${BASE}/${id}/retry-failed`],
    ];
    const shape = (r: { status: number; json: Json }) => ({
      status: r.status,
      code: r.json?.code,
      title: r.json?.title,
    });
    for (const [method, path, payload] of routes(mine.id)) {
      const unknownPath = path.replace(mine.id, uuidv7());
      const opts = { ...(payload === undefined ? {} : { body: payload }), etag: '"1"' };
      const foreign = await rig.call(rig.managerB, method, path, opts);
      const unknown = await rig.call(rig.managerB, method, unknownPath, opts);
      expect(foreign.status, `${method} ${path}: ${foreign.text}`).toBe(404);
      expect(shape(foreign), `${method} ${path} is the answer of an unknown id`).toEqual(shape(unknown));
      expect(secretsIn(foreign.text)).toEqual([]);
    }
    expect(await snapshot(), 'nothing of tenant A\u2019s changed').toEqual(before);
    expect((await send(mine, mine.secret, body())).status, 'and its secret still works').toBe(202);
    // a malformed id never reaches the database
    expect((await rig.call(rig.managerA, 'GET', `${BASE}/not-an-id`)).status).toBe(404);
  });

  it('a Location of another business is refused when a source is made, changed or mapped, and nothing is changed', async () => {
    const mine = await active(rig.managerA);
    const foreignLocation = locationOf(rig.managerB);
    const count = async () => (await rig.call(rig.managerA, 'GET', BASE)).json.data.length;
    const before = await count();
    const made = await rig.call(rig.managerA, 'POST', BASE, {
      body: { name: 'Elsewhere', location_id: foreignLocation },
    });
    expect(made.status, made.text).toBe(400);
    expect(await count(), 'no source, no secret').toBe(before);

    const moved = await change(rig.managerA, mine.id, { location_id: foreignLocation });
    expect(moved.status, moved.text).toBe(400);
    expect((await detail(rig.managerA, mine.id)).location_id).toBe(mine.locationId);

    const mapped = await putMap(rig.managerA, mine.id, [
      ...usual,
      { path: 'branch', kind: 'location', target: { values: { east: foreignLocation } } },
    ]);
    expect(mapped.status, mapped.text).toBe(400);
    const map = (await rig.call(rig.managerA, 'GET', `${BASE}/${mine.id}/field-map`)).json;
    expect(map.data.map((m: Json) => m.path).sort(), 'the map is as it was').toEqual(
      usual.map((u) => u.path).sort(),
    );
    // control: the business's own Location is accepted in the same place
    const ok = await putMap(rig.managerA, mine.id, [
      ...usual,
      { path: 'branch', kind: 'location', target: { values: { east: mine.locationId } } },
    ]);
    expect(ok.status, ok.text).toBe(200);
    // delete the foreign one: a delivery with it never reaches another business
    expect(JSON.stringify(ok.json)).not.toContain(foreignLocation);
  });
});

describe('permissions', () => {
  const routes = (id: string): [string, string, Json?][] => [
    ['GET', BASE],
    ['POST', BASE, { name: 'Refused', location_id: uuidv7() }],
    ['GET', `${BASE}/${id}`],
    ['PATCH', `${BASE}/${id}`, { name: 'Refused' }],
    ['DELETE', `${BASE}/${id}`],
    ['POST', `${BASE}/${id}/rotate-secret`],
    ['POST', `${BASE}/${id}/previous-secret/revoke`],
    ['GET', `${BASE}/${id}/last-test`],
    ['GET', `${BASE}/${id}/field-map`],
    ['PUT', `${BASE}/${id}/field-map`, { mappings: [] }],
    ['GET', `${BASE}/${id}/unmapped-answers`],
    ['POST', `${BASE}/${id}/retry-failed`],
    ['GET', '/v1/integrations/lead-attention/webhook-leads'],
    ['GET', `/v1/integrations/lead-attention/${id}`],
    ['POST', `/v1/integrations/lead-attention/${id}/retry`],
    ['POST', `/v1/integrations/lead-attention/${id}/dismiss`],
  ];

  const isRead = (method: string) => method === 'GET';

  it('reading needs integrations.view and changing integrations.manage: a viewer reads and gets 403 on every change (also before the body is read); without view even a read is 403; without a session 401; nothing changes', async () => {
    const m = await active(rig.managerA);
    const before = await detail(rig.managerA, m.id);
    for (const who of [rig.viewerA, rig.viewOnlyA]) {
      for (const [method, path, payload] of routes(m.id)) {
        const r = await rig.call(who, method, path, {
          ...(payload === undefined ? {} : { body: payload }),
          etag: `"${before.version}"`,
        });
        // the one stuck lead has no entry behind this source's id: a viewer is let in and told 404
        if (isRead(method) && path.includes('/lead-attention/') && !path.endsWith('webhook-leads'))
          expect(r.status, `a viewer is let in: ${path}: ${r.text}`).toBe(404);
        else if (isRead(method)) expect(r.status, `a viewer reads ${method} ${path}: ${r.text}`).toBe(200);
        else expect(r.status, `a viewer does not change: ${method} ${path}: ${r.text}`).toBe(403);
      }
      const badBody = await rig.call(who, 'POST', BASE, { body: { name: '' } });
      expect(badBody.status, 'the permission is asked before the body').toBe(403);
    }
    for (const [method, path, payload] of routes(m.id)) {
      const r = await rig.call(rig.nobodyA, method, path, {
        ...(payload === undefined ? {} : { body: payload }),
        etag: `"${before.version}"`,
      });
      expect(r.status, `without view ${method} ${path}: ${r.text}`).toBe(403);
    }
    for (const [method, path, payload] of routes(m.id)) {
      const r = await rig.call(null, method, path, payload === undefined ? {} : { body: payload });
      expect(r.status, `${method} ${path} without a session`).toBe(401);
    }
    expect(await detail(rig.managerA, m.id), 'nothing changed').toEqual(before);
    expect((await send(m, m.secret, body())).status).toBe(202);
  });

  it('the values of a test need contacts.view as well; a free-text unmapped answer is never shown', async () => {
    const m = await make(rig.managerA);
    const mark = marker('Sample');
    expect(
      (await send(m, m.secret, { event: { id: eventId() }, contact: { phone: phoneAE() }, note: mark }))
        .status,
    ).toBe(202);
    const seen = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/last-test`);
    expect(seen.text, 'a manager who may read Contacts sees the value').toContain(mark);
    const hidden = await rig.call(rig.noContactsA, 'GET', `${BASE}/${m.id}/last-test`);
    expect(hidden.status).toBe(200);
    expect(hidden.text, 'one who may not does not').not.toContain(mark);
    expect(hidden.json.values_shown).toBe(false);
    const viewOnly = await rig.call(rig.viewOnlyA, 'GET', `${BASE}/${m.id}/last-test`);
    expect(viewOnly.status, 'a viewer reads the test').toBe(200);
    expect(viewOnly.text, 'but not the values').not.toContain(mark);
    expect(viewOnly.json.values_shown).toBe(false);
    expect(
      hidden.json.fields.map((f: Json) => f.path),
      'the names are shown',
    ).toContain('note');
    // the unmapped samples
    await putMap(rig.managerA, m.id, usual);
    await change(rig.managerA, m.id, { status: 'active' });
    const phone = phoneAE();
    const note = marker('Unmapped');
    expect((await send(m, m.secret, { event: { id: eventId() }, contact: { phone }, note })).status).toBe(
      202,
    );
    await rig.drain();
    // the unmapped answers: a free-text answer is counted and never sampled, for anyone (samples are for unknown choices only)
    const list = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/unmapped-answers`);
    expect(
      list.json.data.find((u: Json) => u.field_key === 'note')?.count,
      'control: the answer is listed',
    ).toBeGreaterThanOrEqual(1);
    expect(list.text).not.toContain(note);
    const blind = await rig.call(rig.noContactsA, 'GET', `${BASE}/${m.id}/unmapped-answers`);
    expect(blind.status).toBe(200);
    expect(blind.text).not.toContain(note);
  });
});

describe('warnings, not blocks', () => {
  it('switching on a source with no phone or e-mail mapping, an id field that is a phone, or an id field the test did not have succeeds and says so', async () => {
    const m = await make(rig.managerA);
    const on = await change(rig.managerA, m.id, { status: 'active' });
    expect(on.status, 'the switch is never refused for this').toBe(200);
    expect(on.json.status).toBe('active');
    expect(on.json.warnings).toContain('no_contact_field');
    expect((await detail(rig.managerA, m.id)).warnings, 'the detail says it as well').toContain(
      'no_contact_field',
    );
    expect(
      (await rig.call(rig.managerA, 'GET', BASE)).json.data.find((s: Json) => s.id === m.id).warnings,
    ).toContain('no_contact_field');

    // a test came, so the id field can be compared with it (an active source takes the marked delivery as a test)
    const testHeader = { 'x-webhook-test': 'true' };
    expect((await rig.deliver(m.publicId, m.secret, body(), { headers: testHeader })).status).toBe(202);
    const mapped = await putMap(rig.managerA, m.id, usual);
    expect(mapped.status).toBe(200);
    expect(mapped.json.warnings, 'now a phone is mapped').not.toContain('no_contact_field');
    const phoneId = await change(rig.managerA, m.id, { id_path: 'contact.phone' });
    expect(phoneId.status, 'an id field that is a phone is a warning, never a block').toBe(200);
    expect(phoneId.json.warnings).toContain('id_field_is_contact');
    const missing = await change(rig.managerA, m.id, { id_path: 'not.in.the.test' });
    expect(missing.status).toBe(200);
    expect(missing.json.warnings).toContain('id_field_not_in_test');
    expect(missing.json.warnings).not.toContain('id_field_is_contact');
    const fine = await change(rig.managerA, m.id, { id_path: 'event.id' });
    expect(fine.status).toBe(200);
    expect(fine.json.warnings, 'control: a good id field has none of them').not.toEqual(
      expect.arrayContaining(['id_field_is_contact']),
    );
    expect(fine.json.warnings).not.toContain('id_field_not_in_test');
    expect(fine.json.warnings).not.toContain('no_contact_field');
  });

  it('a status the settings do not set is refused: removal is its own call, and a removed source answers like an unknown one', async () => {
    const m = await make(rig.managerA);
    expect((await change(rig.managerA, m.id, { status: 'removed' })).status).toBe(400);
    expect((await detail(rig.managerA, m.id)).status).toBe('testing');
    const gone = await rig.call(rig.managerA, 'DELETE', `${BASE}/${m.id}`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(gone.status, gone.text).toBe(204);
    expect((await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}`)).status).toBe(404);
    expect((await send(m, m.secret, body())).status, 'its secret is refused at once').toBe(401);
    expect((await rig.call(rig.managerA, 'GET', BASE)).json.data.map((s: Json) => s.id)).not.toContain(m.id);
  });
});

describe('a field name of 7 to 15 digits', () => {
  it('is not shown in a test (the count is), a longer or shorter name is, and a path typed by hand works', async () => {
    const m = await make(rig.managerA);
    const digits = '0501234567';
    const plus = '+971500000009';
    const sixteen = '1234567890123456';
    const six = '123456';
    const phone = phoneAE();
    expect(
      (
        await send(m, m.secret, {
          event: { id: eventId() },
          [digits]: phone,
          [plus]: 'x',
          [sixteen]: 'y',
          [six]: 'z',
          note: 'n',
        })
      ).status,
    ).toBe(202);
    const seen = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/last-test`);
    expect(seen.status, seen.text).toBe(200);
    const paths = seen.json.fields.map((f: Json) => f.path);
    expect(paths, 'control: other names are shown').toEqual(
      expect.arrayContaining(['event.id', 'note', sixteen, six]),
    );
    expect(paths).not.toContain(digits);
    expect(paths).not.toContain(plus);
    expect(seen.text, 'neither the name nor its value anywhere in the answer').not.toContain(digits);
    expect(seen.text).not.toContain(plus);
    expect(seen.text).not.toContain(phone);
    expect(seen.json.hidden_fields, 'the staff are told how many are left out').toBe(2);

    // the path typed by hand works
    const saved = await putMap(rig.managerA, m.id, [contact(digits, 'phone')]);
    expect(saved.status, saved.text).toBe(200);
    expect((await change(rig.managerA, m.id, { status: 'active' })).status).toBe(200);
    const phone2 = phoneAE();
    expect((await send(m, m.secret, { event: { id: eventId() }, [digits]: phone2 })).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone2), 'the lead is made from the hand-typed path').toHaveLength(1);

    // an unmapped name like that is never listed as an unmapped answer either
    const other = '0509876543';
    expect(
      (
        await send(m, m.secret, {
          event: { id: eventId() },
          [other]: 'v',
          contact: { phone: phoneAE() },
          note: 'seen',
        })
      ).status,
    ).toBe(202);
    await rig.drain();
    const unmapped = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/unmapped-answers`);
    expect(unmapped.status).toBe(200);
    expect(unmapped.text).not.toContain(other);
  });
});

describe('version checks', () => {
  it('no If-Match is 428 and an old one 412 with the current version; of several changes at the same moment exactly one wins, repeated', async () => {
    const m = await make(rig.managerA);
    const noTag = await rig.call(rig.managerA, 'PATCH', `${BASE}/${m.id}`, { body: { name: 'No tag' } });
    expect(noTag.status).toBe(428);
    const old = await rig.call(rig.managerA, 'PATCH', `${BASE}/${m.id}`, {
      body: { name: 'Old tag' },
      etag: '"999"',
    });
    expect(old.status).toBe(412);
    expect(old.headers.get('etag'), 'the answer names the current version').toMatch(/^"\d+"$/);
    expect((await detail(rig.managerA, m.id)).name, 'a refused change changes nothing').toBe(
      m.json.source.name,
    );

    for (let round = 0; round < 3; round += 1) {
      const tag = await etagOf(rig.managerA, m.id);
      const answers = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          rig.call(rig.managerA, 'PATCH', `${BASE}/${m.id}`, {
            body: { name: `Race ${round}-${i}` },
            etag: tag,
          }),
        ),
      );
      expect(
        answers.filter((a) => a.status === 200),
        `round ${round}: one wins`,
      ).toHaveLength(1);
      expect(
        answers.filter((a) => a.status === 412),
        `round ${round}: the others are told they are late`,
      ).toHaveLength(5);
    }
    // two secrets made at the same moment: one rotation, one overlap
    const tag = await etagOf(rig.managerA, m.id);
    const rotations = await Promise.all(
      Array.from({ length: 4 }, () =>
        rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/rotate-secret`, { etag: tag }),
      ),
    );
    expect(rotations.filter((a) => a.status === 200)).toHaveLength(1);
    expect(rotations.filter((a) => a.status !== 200).every((a) => a.status === 412 || a.status === 409)).toBe(
      true,
    );
    expect((await detail(rig.managerA, m.id)).secrets, 'exactly one overlap').toHaveLength(2);
  });
});

describe('the time the platform knows', () => {
  it('the clock decides the 24 hours of a test\u2019s values: after a day they are not shown even though the map was not saved', async () => {
    const m = await make(rig.managerA);
    const mark = marker('Daily');
    expect((await send(m, m.secret, { event: { id: eventId() }, note: mark })).status).toBe(202);
    expect((await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/last-test`)).text).toContain(mark);
    await rig.advance(DAY + MIN);
    const late = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/last-test`);
    expect(late.status).toBe(200);
    expect(late.text, 'hidden by the clock, whether or not the deletion ran').not.toContain(mark);
    expect(
      late.json.fields.map((f: Json) => f.path),
      'the names stay',
    ).toContain('note');
    await rig.drain();
    expect((await rig.sourceRow(m.id)).test_values, 'and the deletion removes them').toBeNull();
  });
});
