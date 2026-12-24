// M16-04a: the `visit` on both form routes (`POST /v1/public/forms/{form_key}/submissions` and `POST /v1/form-submissions`), over HTTP, the
// real worker and real PostgreSQL 18. Written from the task's criteria and the approved plan (the three sections on top win), before
// the code. Synthetic data only. Main rule of the plan: a visit is an extra; nothing about a visit may change the answer to a form or
// lose a lead.
//
// Criteria proved here (each loops over BOTH routes):
//   * a visit comes with a form and is stored with the lead (touches, URL values, click id), and nowhere else; the raw visit lives
//     only in the answers row, which is deleted with processing; the inbox and the answers' `fields` never hold it;
//   * the server drops what the business does not keep, also when the browser sent it: an ignored click id, an unkept name;
//   * a click id typed into a normal answer field (a hidden field `gclid` of the business's own form) is moved into the visit or
//     dropped when not kept; it is never left in the unmapped answers;
//   * a lead is never lost: a broken, too large or strange visit, a NUL or half a surrogate pair, answers exactly at today's body
//     limit plus a visit, a visit that makes the processing fail (from the third attempt the lead is made without it);
//   * the answer to a form is the same with or without a visit (404, 400, a bot's 202);
//   * isolation: a visit never crosses businesses, and no click id, visitor id, address or Referer reaches a log, a metric, the audit
//     log, the change feed, an event, a work item or an error;
//   * bad characters in a value and in the NAME of an answer: first the fault as PostgreSQL shows it, then the lead made.
// NOT covered here: the 30-day answers purge reaching the visit (the visit is in the same row, `hosted-answers-purge*.test.ts` own the
// purge); the dropped counter's labels (its name only); the contract file (api/openapi.yaml: `visit` is additive; a new Problem code
// would trip the oasdiff gate in GitHub CI, this part adds none); the script itself (04b).
//
// ASSUMED (the plan does not fix them): the raw visit is stored as `answers.visit` of `inbound.hosted_submission`; the work item's
// attempt reaches the lead path so the third attempt goes without the visit; a bad character is replaced or removed, never refused.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { getInquiry } from '../src/modules/inquiry/index.ts';
import { addUrlValue, setUrlValue } from '../src/modules/inquiry/tracking.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { registerHostedAnswersPurge } from '../src/platform/inbound/hosted-purge.ts';
import type { LeadIntakeRequest } from '../src/platform/inbound/port.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { stable } from './support/api.ts';
import { wellFormed } from './support/text.ts';
import {
  apiBody,
  BAD,
  BODY_LIMIT_API,
  BODY_LIMIT_PUBLIC,
  bytesOf,
  fitted,
  goodVisit,
  type Json,
  noteFields,
  ORIGIN_A,
  ORIGIN_B,
  phoneAE,
  publicBody,
  sid,
  startTrackingRig,
  type TrackingRig,
  trackingCtx,
  wire,
} from './support/tracking-rig.ts';

let rig: TrackingRig;
let formA: { id: string; key: string };
let formB: { id: string; key: string };

beforeAll(async () => {
  rig = await startTrackingRig();
  formA = await rig.addForm(rig.A);
  formB = await rig.addForm(rig.B);
  // business B ignores two click names and one URL name; business A keeps the standard names
  await rig.t.db.withTenant(rig.B.tenantId, async (tx) => {
    const c = trackingCtx(tx, rig.clock);
    await setUrlValue(c, 'gclid', { state: 'ignored' });
    await setUrlValue(c, 'fbclid', { state: 'ignored' });
    await addUrlValue(c, { name: 'ignored_theme_b', state: 'ignored' });
  });
}, 90_000);
afterAll(async () => rig?.stop());

type Who = 'A' | 'B';
interface Route {
  name: string;
  /** a body of this route for the business, with these changes (fields, visit, submission_id, ...) */
  body(who: Who, over: Json, phone: string): Json;
  send(who: Who, body: Json | string): Promise<import('./support/api.ts').Captured>;
}
const form = (who: Who) => (who === 'A' ? formA : formB);
const ROUTES: Route[] = [
  {
    name: 'public form route',
    body: (_who, over, phone) => publicBody(over, phone),
    send: (who, body) => rig.sendPublic(form(who).key, body, { origin: who === 'A' ? ORIGIN_A : ORIGIN_B }),
  },
  {
    name: 'form API',
    body: (who, over, phone) => apiBody(form(who).key, over, phone),
    send: (who, body) => rig.sendApi(who, body),
  },
];
const tenantOf = (who: Who) => (who === 'A' ? rig.A : rig.B);

/** sends one form with its visit, expects it accepted, runs the worker and answers the lead's id */
async function lead(route: Route, who: Who, over: Json = {}, phone: string = phoneAE()) {
  const r = await route.send(who, wire(route.body(who, over, phone)));
  expect(r.status, `${route.name}: ${r.body.slice(0, 200)}`).toBe(202);
  await rig.drain();
  const id = await rig.leadOf(tenantOf(who), phone);
  expect(id, `${route.name}: the lead was made`).toBeDefined();
  return { id: id as string, phone };
}
const rowsOf = async (who: Who) => rig.answerRows(tenantOf(who));
const rowWith = async (who: Who, phone: string) =>
  (await rowsOf(who)).find((a) => JSON.stringify(a.answers?.fields ?? {}).includes(phone));

for (const [n, route] of ROUTES.entries()) {
  describe(`a visit on the ${route.name}`, () => {
    it('is stored with the lead (both touches, the URL values, the click id) and the raw visit is gone with the processing', async () => {
      const phone = phoneAE();
      const GCLID = `GclidTrackQuillN${n}`; // one planted value per route, so each scan sees only its own
      const visit = goodVisit(rig.clock, { click_ids: { gclid: GCLID } });
      const r = await route.send('A', wire(route.body('A', { visit }, phone)));
      expect(r.status, r.body).toBe(202);
      // before processing: the raw visit sits in the answers row beside the fields, never in them, never in the inbox
      const raw = await rowWith('A', phone);
      expect(raw?.answers?.visit, 'the visit is stored under its own key').toBeTypeOf('object');
      expect(JSON.stringify(raw?.answers?.fields), 'never among the answers').not.toContain(GCLID);
      expect(
        JSON.stringify(await rig.inboxPayloads(rig.A)),
        'the inbox keeps the submission id only',
      ).not.toContain(GCLID);
      expect(Object.keys(await rig.scan([GCLID])), 'only the answers row holds it before processing').toEqual(
        ['inbound.hosted_submission'],
      );
      await rig.drain();
      const id = (await rig.leadOf(rig.A, phone)) as string;
      const v = await rig.visitOf(rig.A, id);
      expect(v.touches.map((x) => [x.kind, x.visitor_id, x.page])).toEqual([
        ['first', 'v_track_0001', 'https://shop.example.com/offer'],
        ['latest', 'v_track_0001', 'https://shop.example.com/book'],
      ]);
      expect(v.values).toEqual([
        { kind: 'first', name: 'utm_campaign', value: 'spring_smile' },
        { kind: 'first', name: 'utm_source', value: 'google' },
        { kind: 'latest', name: 'utm_source', value: 'newsletter' },
      ]);
      expect(v.identifier?.gclid).toBe(GCLID);
      // processed: the raw visit and every other raw copy are gone; the click id is only where it belongs
      expect(await rowWith('A', phone)).toBeUndefined();
      expect(Object.keys(await rig.scan([GCLID]))).toEqual(['inquiry.first_touch_identifier']);
      expect((await rig.unmapped(rig.A)).map((u) => u.field_key)).not.toContain('visit');
    });

    it('drops what the business does not keep, also when the browser sent it: an ignored click id (and the cookies that follow it), an unkept name', async () => {
      const phone = phoneAE();
      const visit = goodVisit(rig.clock, {
        click_ids: {
          gclid: 'GclidIgnoredQuillZq9',
          fbclid: 'FbclidIgnoredQuillZq9',
          fbc: 'fb.1.1700000000000.FbclidIgnoredQuillZq9',
          fbp: 'fb.1.1700000000000.FbpIgnoredQuillZq9',
          wbraid: 'WbraidKeptQuillZq9',
        },
        first: {
          at: new Date(rig.clock.now().getTime() - 86_400_000).toISOString(),
          page: 'https://shop.example.com/offer',
          values: {
            utm_source: 'google',
            ignored_theme_b: 'IgnoredValueQuillZq9',
            never_heard_of_it: 'UnkeptValueQuillZq9',
          },
        },
      });
      const id = (await lead(route, 'B', { visit }, phone)).id;
      const v = await rig.visitOf(rig.B, id);
      // the ignored click id is the one place a visit's raw copy waits (in the answers row) until it is processed: after it, nowhere
      expect(
        await rig.scan([
          'GclidIgnoredQuillZq9',
          'FbclidIgnoredQuillZq9',
          'FbpIgnoredQuillZq9',
          'IgnoredValueQuillZq9',
          'UnkeptValueQuillZq9',
        ]),
        'no table holds what the business ignores',
      ).toEqual({});
      expect(v.identifier).toMatchObject({
        gclid: null,
        fbclid: null,
        fbc: null,
        fbp: null,
        wbraid: 'WbraidKeptQuillZq9',
      });
      // control: what the business keeps of the same visit is stored, so the empty scan is not "nothing was stored"
      expect(v.values.some((x) => x.name === 'utm_source' && x.value === 'google')).toBe(true);
      expect(v.values.map((x) => x.name)).not.toContain('ignored_theme_b');
      expect(v.values.map((x) => x.name)).not.toContain('never_heard_of_it');
    });

    it('a click id typed into an answer field is moved into the visit, or dropped when not kept; never left in the unmapped answers', async () => {
      const fields = (extra: Record<string, string>, phone: string) => ({
        full_name: 'Synthetic Hidden Field',
        phone,
        best_time: 'MorningsControl',
        ...extra,
      });
      // business A keeps gclid and fbclid, and does not keep msclkid
      const pa = phoneAE();
      const a = await lead(
        route,
        'A',
        {
          fields: fields(
            { gclid: 'GclidFieldQuillA1', fbclid: 'FbclidFieldQuillA2', msclkid: 'MsclkidFieldQuillA3' },
            pa,
          ),
        },
        pa,
      );
      const va = await rig.visitOf(rig.A, a.id);
      expect(va.identifier).toMatchObject({ gclid: 'GclidFieldQuillA1', fbclid: 'FbclidFieldQuillA2' });
      expect(
        Object.keys(await rig.scan(['MsclkidFieldQuillA3'])),
        'an unkept click id is stored nowhere',
      ).toEqual([]);
      // business B ignores gclid: nothing of it is stored
      const pb = phoneAE();
      const b = await lead(route, 'B', { fields: fields({ gclid: 'GclidFieldQuillB1' }, pb) }, pb);
      expect(
        Object.keys(await rig.scan(['GclidFieldQuillB1'])),
        'an ignored click id typed into a field is stored nowhere',
      ).toEqual([]);
      expect((await rig.visitOf(rig.B, b.id)).identifier?.gclid ?? null).toBeNull();
      // the unmapped answers: the ordinary field is listed (the list is read, so an empty list cannot pass), no click id is
      for (const who of ['A', 'B'] as const) {
        const keys = (await rig.unmapped(tenantOf(who))).map((u) => u.field_key);
        expect(keys, `${who}: the ordinary unmapped answer is listed`).toContain('best_time');
        for (const click of ['gclid', 'fbclid', 'msclkid'])
          expect(keys, `${who}: ${click}`).not.toContain(click);
      }
      const text = JSON.stringify([await rig.unmapped(rig.A), await rig.unmapped(rig.B)]);
      for (const v of ['GclidFieldQuillA1', 'FbclidFieldQuillA2', 'MsclkidFieldQuillA3', 'GclidFieldQuillB1'])
        expect(text).not.toContain(v);
    });
  });
}

describe('a lead is never lost', () => {
  const NUL = BAD.NUL;
  const LONE = BAD.LONE;
  const longValue = 'z'.repeat(60_000);
  const BROKEN: [string, Json][] = [
    ['a visit that is a string', 'not a visit'],
    ['a visit that is a list', [1, 2, 3]],
    ['a visit that is a number', 42],
    ['a visit that is null', null],
    [
      'wrong types everywhere',
      { visitor_id: 12345, first: 'x', latest: [], click_ids: 7, clicked_at: { a: 1 } },
    ],
    [
      'values that are lists and a date that is not one',
      { visitor_id: 'v_x_0001', first: { at: 'sometime', page: 5, values: ['a', 'b'] } },
    ],
    [
      'a value of 60 KB',
      {
        visitor_id: 'v_big_0001',
        first: {
          at: '2026-12-23T10:00:00Z',
          page: 'https://shop.example.com/',
          values: { utm_source: longValue },
        },
      },
    ],
    [
      'a visit of 12 KiB (over the 8 KiB the server keeps)',
      {
        visitor_id: 'v_wide_0001',
        first: {
          at: '2026-12-23T10:00:00Z',
          values: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`utm_w${i}`, 'q'.repeat(400)])),
        },
      },
    ],
    [
      'a NUL in a value, a name, a click id and an address',
      {
        visitor_id: 'v_nul_0001',
        first: {
          at: '2026-12-23T10:00:00Z',
          page: `https://shop.example.com/a${NUL}b`,
          values: { utm_source: `a${NUL}b`, [`na${NUL}me`]: 'x' },
        },
        click_ids: { gclid: `Gclid${NUL}Quill` },
      },
    ],
    [
      'half a surrogate pair in a value, a name, a click id and an address',
      {
        visitor_id: 'v_half_0001',
        first: {
          at: '2026-12-23T10:00:00Z',
          page: `https://shop.example.com/a${LONE}b`,
          values: { utm_source: `a${LONE}b`, [`na${LONE}me`]: 'x' },
        },
        click_ids: { gclid: `Gclid${LONE}Quill` },
      },
    ],
    [
      'prototype names',
      JSON.parse(
        '{"visitor_id":"v_proto_0001","__proto__":{"x":"y"},"first":{"values":{"__proto__":"x","constructor":"y"}},"click_ids":{"__proto__":"x"}}',
      ),
    ],
  ];
  for (const route of ROUTES)
    it.each(BROKEN)(`${route.name}: %s still makes the lead`, async (_name, visit) => {
      const { id } = await lead(route, 'A', { visit });
      expect(id).toBeTypeOf('string');
      // the raw copy of the answers is gone either way, and no stored text is longer than the database accepts
      const v = await rig.visitOf(rig.A, id);
      for (const x of v.values) expect([...x.value].length).toBeLessThanOrEqual(500);
    });

  it("answers 2 KiB under today's body limit, plus a visit, still make the lead on both routes; exactly at the limit a visit does not change the answer; answers 1 KiB over the limit are refused with or without a visit", async () => {
    const visit = goodVisit(rig.clock, {
      first: {
        at: new Date(rig.clock.now().getTime() - 86_400_000).toISOString(),
        page: 'https://shop.example.com/offer',
        values: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`utm_x${i}`, 'v'.repeat(400)])),
      },
    });
    const cases = [
      { route: ROUTES[0] as Route, limit: BODY_LIMIT_PUBLIC },
      { route: ROUTES[1] as Route, limit: BODY_LIMIT_API },
    ];
    for (const { route, limit } of cases) {
      // the ANSWERS are fitted to the size (2 KiB under today's limit, then exactly at it); the visit is added after, on top
      for (const gap of [2048, 0]) {
        const size = limit - gap;
        const phone = phoneAE();
        const subId = sid();
        const alone = fitted(
          (k, pad) => route.body('A', { submission_id: subId, fields: noteFields(k, pad, phone) }, phone),
          size,
        );
        expect(bytesOf(alone)).toBe(size);
        // control: the answers alone at that size are accepted today. Exactly at the limit the stored row is larger than the
        // database allows and the form is refused (older than M16-04, on the follow-up list): there the visit must change nothing
        const r0 = await route.send('A', alone);
        if (gap === 0 && r0.status !== 202) {
          const same = fitted(
            (k, pad) => route.body('A', { submission_id: sid(), fields: noteFields(k, pad, phone) }, phone),
            size,
          );
          expect((await route.send('A', { ...same, visit })).status, `${route.name} at the limit`).toBe(
            r0.status,
          );
          continue;
        }
        expect(r0.status, `${route.name} control (${size} bytes): ${r0.body.slice(0, 120)}`).toBe(202);
        await rig.drain();
        expect(await rig.leadOf(rig.A, phone), `${route.name} control lead (${size})`).toBeDefined();
        // other answers of the same size and a visit on top: the whole body is over the old limit, the lead is made all the same
        const phone2 = phoneAE();
        const answers2 = fitted(
          (k, pad) => route.body('A', { submission_id: sid(), fields: noteFields(k, pad, phone2) }, phone2),
          size,
        );
        const withVisit = { ...answers2, visit };
        expect(bytesOf(withVisit), 'the body is over the limit the route had before').toBeGreaterThan(limit);
        const r1 = await route.send('A', withVisit);
        expect(r1.status, `${route.name} (${size}): ${r1.body.slice(0, 120)}`).toBe(202);
        await rig.drain();
        expect(
          await rig.leadOf(rig.A, phone2),
          `${route.name}: the lead with the visit (${size})`,
        ).toBeDefined();
      }
      // answers over the limit stay refused, and the visit's allowance does not make room for them
      for (const withIt of [false, true]) {
        const phone3 = phoneAE();
        const over = fitted(
          (k, pad) => route.body('A', { submission_id: sid(), fields: noteFields(k, pad, phone3) }, phone3),
          limit + 1024,
        );
        const before = (await rowsOf('A')).length;
        const r2 = await route.send('A', withIt ? { ...over, visit } : over);
        const name = withIt ? 'with a visit' : 'without a visit';
        expect([400, 413], `${route.name} over the limit ${name}: ${r2.status}`).toContain(r2.status);
        expect((await rowsOf('A')).length, name).toBe(before);
        expect(await rig.leadOf(rig.A, phone3), name).toBeUndefined();
      }
    }
  });

  it('a visit left out is counted by a fixed outcome, never by a value', async () => {
    const before = JSON.stringify(rig.metrics.snapshot());
    const phone = phoneAE();
    const r = await rig.sendPublic(formA.key, wire(publicBody({ visit: 'CountedVisitQuillZq5' }, phone)), {
      origin: ORIGIN_A,
    });
    expect(r.status).toBe(202);
    const series =
      rig.metrics.snapshot().find((m) => m.name === 'tracking_visit_dropped_total')?.series ?? [];
    expect(series.map((x) => x.labels)).toContain('outcome=unreadable');
    expect(JSON.stringify(rig.metrics.snapshot())).not.toContain('CountedVisitQuillZq5');
    expect(before).not.toContain('CountedVisitQuillZq5');
  });

  for (const route of ROUTES)
    it(`${route.name}: a key __proto__ inside the visit does not refuse the form, anywhere else it still does`, async () => {
      const marked = (over: Json, phone: string) =>
        wire(route.body('A', over, phone)).replace('"proto_marker"', '"__proto__"');
      const inVisit = phoneAE();
      const ok = await route.send(
        'A',
        marked({ visit: { visitor_id: 'v_proto_0002', proto_marker: { x: 'y' } } }, inVisit),
      );
      expect(ok.status, ok.body).toBe(202);
      await rig.drain();
      expect(await rig.leadOf(rig.A, inVisit), 'in the visit: the lead is made').toBeDefined();
      const before = (await rowsOf('A')).length;
      const refused: [string, (phone: string) => Json][] = [
        ['at the top of the body', () => ({ proto_marker: { x: 'y' } })],
        ['among the answers', (phone) => ({ fields: { phone, proto_marker: 'x' } })],
      ];
      for (const [where, over] of refused) {
        const phone = phoneAE();
        const r = await route.send('A', marked(over(phone), phone));
        expect(r.status, where).toBe(400);
        expect(await rig.leadOf(rig.A, phone), where).toBeUndefined();
      }
      expect((await rowsOf('A')).length, 'nothing was stored by the refused bodies').toBe(before);
    });

  const NEST = '"@@NEST@@"';
  const deep = {
    arrays: '['.repeat(30_000) + ']'.repeat(30_000),
    objects: `${'{"a":'.repeat(9_000)}1${'}'.repeat(9_000)}`,
  };
  for (const route of ROUTES)
    for (const [shape, nested] of Object.entries(deep))
      it(`${route.name}: a visit nested ${shape === 'arrays' ? '30,000' : '9,000'} deep (${shape}) still makes the lead`, async () => {
        const phone = phoneAE();
        const text = wire(route.body('A', { visit: '@@NEST@@' }, phone)).replace(NEST, nested);
        expect(text.includes(nested), 'planted').toBe(true);
        const r = await route.send('A', text);
        expect(r.status, `${route.name}: ${r.body.slice(0, 120)}`).toBe(202);
        await rig.drain();
        expect(await rig.leadOf(rig.A, phone)).toBeDefined();
      });

  it('POST /v1/form-submissions: a retry with the same Idempotency-Key and another visit is the same request: one lead, no refusal; other answers are still refused', async () => {
    const phone = phoneAE();
    const key = uuidv7();
    const submissionId = sid();
    const body = (visit: Json, ph: string = phone) =>
      wire(
        apiBody(formA.key, { submission_id: submissionId, ...(visit === undefined ? {} : { visit }) }, ph),
      );
    const first = await rig.sendApi('A', body(goodVisit(rig.clock)), key);
    expect(first.status, first.body).toBe(202);
    const other = await rig.sendApi(
      'A',
      body(
        goodVisit(rig.clock, { visitor_id: 'v_retry_other_1', click_ids: { gclid: 'GclidRetryQuillZq3' } }),
      ),
      key,
    );
    expect(other.status, other.body).toBe(202);
    expect(other.body).toBe(first.body);
    const nested = wire(
      apiBody(formA.key, { submission_id: submissionId, visit: '@@NEST@@' }, phone),
    ).replace(NEST, deep.arrays);
    const deepRetry = await rig.sendApi('A', nested, key);
    expect(deepRetry.status, deepRetry.body).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone), 'one lead for all three').toHaveLength(1);
    expect(Object.keys(await rig.scan(['GclidRetryQuillZq3'])), "the retry's visit was never stored").toEqual(
      [],
    );
    // control: the key still protects the answers
    const changed = await rig.sendApi('A', body(undefined, phoneAE()), key);
    expect(changed.status, changed.body).toBe(422);
    expect(JSON.parse(changed.body).code).toBe('idempotency_key_reused');
  });

  for (const route of ROUTES)
    it(`${route.name}: a body with a leading byte order mark is accepted`, async () => {
      const phone = phoneAE();
      const r = await route.send(
        'A',
        `\ufeff${wire(route.body('A', { visit: goodVisit(rig.clock) }, phone))}`,
      );
      expect(r.status, `${route.name}: ${r.body.slice(0, 120)}`).toBe(202);
      await rig.drain();
      expect(await rig.leadOf(rig.A, phone)).toBeDefined();
    });

  it('a visit that makes the processing fail: the first two attempts leave the entry waiting, the third makes the lead without the visit', async () => {
    const leads = rig.runtime.inbound.leads;
    if (!leads) throw new Error('the runtime has no lead wiring');
    const calls: { visit: boolean }[] = [];
    const faulty = {
      ...leads,
      intake: {
        createLead: async (req: LeadIntakeRequest) => {
          calls.push({ visit: req.visit !== undefined });
          if (req.visit !== undefined) throw new Error('simulated visit fault');
          return leads.intake.createLead(req);
        },
      },
    };
    rig.runtime.inbound.leads = faulty;
    try {
      // control: a form without a visit is not touched by the fault (so the fault is the visit's, not the wiring's)
      const plain = phoneAE();
      expect(
        (await rig.sendPublic(formA.key, wire(publicBody({}, plain)), { origin: ORIGIN_A })).status,
      ).toBe(202);
      await rig.drain();
      expect(await rig.leadOf(rig.A, plain), 'a form without a visit').toBeDefined();
      calls.length = 0;

      const phone = phoneAE();
      expect(
        (
          await rig.sendPublic(formA.key, wire(publicBody({ visit: goodVisit(rig.clock) }, phone)), {
            origin: ORIGIN_A,
          })
        ).status,
      ).toBe(202);
      // one step of the worker can take another item that is due (retry delays are random): step until this one was tried
      const nextTry = async (n: number) => {
        for (let i = 0; i < 20 && calls.length < n; i += 1) await rig.pool.runOnce();
      };
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await nextTry(attempt);
        expect(calls.length, `attempt ${attempt}`).toBe(attempt);
        expect(calls[attempt - 1]?.visit, `attempt ${attempt} still carries the visit`).toBe(true);
        expect(await rig.leadOf(rig.A, phone), `no lead after attempt ${attempt}`).toBeUndefined();
        rig.clock.advance(120_000); // past the retry delay
      }
      await nextTry(3);
      expect(calls.map((c) => c.visit)).toEqual([true, true, false]);
      expect(
        await rig.leadOf(rig.A, phone),
        'the third attempt makes the lead without the visit',
      ).toBeDefined();
      const id = (await rig.leadOf(rig.A, phone)) as string;
      expect((await rig.visitOf(rig.A, id)).touches, 'and without a visit').toEqual([]);
      // nothing is left to run
      rig.clock.advance(120_000);
      await rig.drain();
      expect(calls).toHaveLength(3);
    } finally {
      rig.runtime.inbound.leads = leads;
    }
  });
});

describe('bad characters in an answer', () => {
  it("today's fault: PostgreSQL jsonb refuses a NUL and half a surrogate pair, which is what stops such a form", async () => {
    const pg = await rig.pg();
    for (const [name, text] of [
      ['a NUL', '{"a":"x\\u0000y"}'],
      ['half a surrogate pair', '{"a":"x\\ud800y"}'],
      ['a NUL in a name', '{"a\\u0000b":"x"}'],
    ] as const)
      await expect(pg.query('select $1::jsonb', [text]), name).rejects.toThrow();
    // control: a clean text is accepted, so the refusals above are the characters
    await expect(pg.query('select $1::jsonb', ['{"a":"xy"}'])).resolves.toBeDefined();
  });

  for (const route of ROUTES) {
    it(`${route.name}: a NUL and half a surrogate pair in a value make the lead; the character is replaced, the text around it stays`, async () => {
      const phone = phoneAE();
      const { id } = await lead(
        route,
        'A',
        {
          fields: {
            phone,
            full_name: `Synthetic${BAD.NUL}Bad Value`,
            bad_value_nul: `Before${BAD.NUL}After`,
            bad_value_half: `Before${BAD.LONE}After`,
          },
        },
        phone,
      );
      expect(id).toBeTypeOf('string');
      const listed = (await rig.unmapped(rig.A)).filter((u) => u.field_key.startsWith('bad_value_'));
      expect([...new Set(listed.map((u) => u.field_key))].sort(), 'both answers are listed').toEqual([
        'bad_value_half',
        'bad_value_nul',
      ]);
      for (const u of listed)
        for (const v of u.raw_values) {
          expect(v.includes('\u0000')).toBe(false);
          expect(wellFormed(v)).toBe(true);
          expect(v, 'the text around the character stays').toMatch(/^Before.{0,2}After$/u);
        }
    });

    it(`${route.name}: a NUL and half a surrogate pair in the NAME of an answer make the lead too`, async () => {
      const phone = phoneAE();
      const { id } = await lead(
        route,
        'A',
        {
          fields: {
            phone,
            best_time: 'NameFaultControl',
            [`odd${BAD.NUL}name`]: 'x',
            [`odd${BAD.LONE}name`]: 'y',
          },
        },
        phone,
      );
      expect(id).toBeTypeOf('string');
      // whatever was kept has no bad character in a name or a value; the ordinary answer is listed (the list is read)
      const listed = await rig.unmapped(rig.A);
      expect(listed.map((u) => u.field_key)).toContain('best_time');
      for (const u of listed) {
        expect(wellFormed(u.field_key), u.field_key).toBe(true);
        expect(u.field_key.includes('\u0000')).toBe(false);
      }
    });
  }
});

describe('a click id typed into a field the form map names', () => {
  it('the mapped field is filled as today AND the click id is stored when the business keeps it; a business that ignores it stores no click id, the field is still filled', async () => {
    const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
    async function mapped(who: Who) {
      const tenant = tenantOf(who);
      const f = await rig.t.db.withTenant(tenant.tenantId, (tx) =>
        createFieldDefinition(tx, rig.clock, buildPermissionCatalogue(), actor, {
          entityType: 'inquiry',
          key: 'gclid_copy',
          label: 'Gclid copy',
          type: 'text',
          permission: null,
        }),
      );
      const fm = await rig.addForm(tenant);
      await rig.t.db.withTenant(tenant.tenantId, (tx) =>
        setFieldMapping(
          tx,
          { hostedFormId: fm.id },
          HOSTED_FORM_ID,
          'gclid',
          { kind: 'inquiry_field', fieldKey: 'gclid_copy' },
          rig.clock.now(),
        ),
      );
      return { fieldId: f.id, key: fm.key };
    }
    const sendTo = (route: Route, who: Who, key: string, fields: Json, phone: string) =>
      route === ROUTES[0]
        ? rig.sendPublic(key, wire(publicBody({ fields }, phone)), {
            origin: who === 'A' ? ORIGIN_A : ORIGIN_B,
          })
        : rig.sendApi(who, wire(apiBody(key, { fields }, phone)));
    const a = await mapped('A');
    const b = await mapped('B');
    for (const [n, route] of ROUTES.entries()) {
      const click = `GclidMappedQuillZq6${n}`;
      const pa = phoneAE();
      expect(
        (await sendTo(route, 'A', a.key, { phone: pa, gclid: click, best_time: 'MappedControl' }, pa)).status,
      ).toBe(202);
      const pb = phoneAE();
      expect((await sendTo(route, 'B', b.key, { phone: pb, gclid: `${click}B` }, pb)).status).toBe(202);
      await rig.drain();
      const la = (await rig.leadOf(rig.A, pa)) as string;
      const lb = (await rig.leadOf(rig.B, pb)) as string;
      // as today: the mapped field is filled, in both businesses
      const customOf = async (who: Who, id: string, fieldId: string) =>
        (await rig.t.db.withTenant(tenantOf(who).tenantId, (tx) => getInquiry(tx, id)))?.customValues?.[
          fieldId
        ];
      expect(await customOf('A', la, a.fieldId), `${route.name}: A's mapped field`).toBe(click);
      expect(await customOf('B', lb, b.fieldId), `${route.name}: B's mapped field`).toBe(`${click}B`);
      // and the click id is stored where click ids live, for the business that keeps it only
      expect((await rig.visitOf(rig.A, la)).identifier?.gclid, `${route.name}: A keeps gclid`).toBe(click);
      expect(
        (await rig.visitOf(rig.B, lb)).identifier?.gclid ?? null,
        `${route.name}: B ignores gclid`,
      ).toBeNull();
      // a mapped answer is not an unmapped one
      expect((await rig.unmapped(rig.A)).map((u) => u.field_key)).not.toContain('gclid');
    }
  });
});

describe('the answer to a form does not depend on a visit', () => {
  it('a bad origin, an unknown key, a form no map can identify and a filled honeypot answer byte for byte the same with a visit', async () => {
    const visit = goodVisit(rig.clock);
    const stored = async () => (await rowsOf('A')).length + (await rowsOf('B')).length;
    const cases: [string, (v: boolean) => Promise<import('./support/api.ts').Captured>][] = [
      [
        'a bad origin',
        (v) =>
          rig.sendPublic(
            formA.key,
            wire(publicBody({ submission_id: 'sub_fixed_000001', ...(v ? { visit } : {}) }, '+971500001201')),
            { origin: 'https://evil.example.invalid' },
          ),
      ],
      [
        'an unknown key',
        (v) =>
          rig.sendPublic(
            'unknown-key-unknown-key-unknown-ke',
            wire(publicBody({ submission_id: 'sub_fixed_000002', ...(v ? { visit } : {}) }, '+971500001202')),
            { origin: ORIGIN_A },
          ),
      ],
      [
        "another business's key",
        (v) =>
          rig.sendPublic(
            formB.key,
            wire(publicBody({ submission_id: 'sub_fixed_000003', ...(v ? { visit } : {}) }, '+971500001203')),
            { origin: ORIGIN_A },
          ),
      ],
      [
        'no phone and no e-mail',
        (v) =>
          rig.sendPublic(
            formA.key,
            wire(
              publicBody({
                submission_id: 'sub_fixed_000004',
                fields: { best_time: 'x' },
                ...(v ? { visit } : {}),
              }),
            ),
            { origin: ORIGIN_A },
          ),
      ],
      [
        'a filled honeypot',
        (v) =>
          rig.sendPublic(
            formA.key,
            wire(
              publicBody(
                { submission_id: 'sub_fixed_000005', website: 'bot', ...(v ? { visit } : {}) },
                '+971500001205',
              ),
            ),
            { origin: ORIGIN_A },
          ),
      ],
      [
        'the API: an unknown form key',
        (v) =>
          rig.sendApi(
            'A',
            wire(
              apiBody(
                'unknown-key-unknown-key-unknown-ke',
                { submission_id: 'sub_fixed_000006', ...(v ? { visit } : {}) },
                '+971500001206',
              ),
            ),
          ),
      ],
      [
        "the API: another business's key",
        (v) =>
          rig.sendApi(
            'A',
            wire(
              apiBody(
                formB.key,
                { submission_id: 'sub_fixed_000007', ...(v ? { visit } : {}) },
                '+971500001207',
              ),
            ),
          ),
      ],
      [
        'the API: no phone and no e-mail',
        (v) =>
          rig.sendApi(
            'A',
            wire(
              apiBody(formA.key, {
                submission_id: 'sub_fixed_000008',
                fields: { best_time: 'x' },
                ...(v ? { visit } : {}),
              }),
            ),
          ),
      ],
    ];
    const before = await stored();
    for (const [name, send] of cases) {
      const without = await send(false);
      const withIt = await send(true);
      expect(stable(withIt), name).toEqual(stable(without));
      expect([202, 400, 404], name).toContain(without.status);
    }
    expect(await stored(), 'a refused or dropped form stores nothing, a visit or not').toBe(before);
    // control: the refusals are real statuses, not one status for everything
    expect(
      new Set((await Promise.all(cases.map(([, s]) => s(false)))).map((r) => r.status)).size,
    ).toBeGreaterThan(1);
  });
});

describe('isolation: a visit never crosses businesses', () => {
  it("each business holds only its own visit; the other's visitor id, values and names are not there, and each sees its own", async () => {
    const a = await lead(ROUTES[0] as Route, 'A', {
      visit: goodVisit(rig.clock, {
        visitor_id: 'v_cross_a_0001',
        first: {
          at: new Date(rig.clock.now().getTime() - 3_600_000).toISOString(),
          page: 'https://a-shop.example.com/',
          values: { utm_source: 'only_a_source', only_in_a_name: 'x' },
        },
      }),
    });
    const b = await lead(ROUTES[1] as Route, 'B', {
      visit: goodVisit(rig.clock, {
        visitor_id: 'v_cross_b_0001',
        first: {
          at: new Date(rig.clock.now().getTime() - 3_600_000).toISOString(),
          page: 'https://b-shop.example.com/',
          values: { utm_source: 'only_b_source', only_in_b_name: 'x' },
        },
      }),
    });
    const inTenant = async (who: Who, query: ReturnType<typeof sql>) =>
      (await rig.t.db.withTenant(
        tenantOf(who).tenantId,
        async (tx) => (await query.execute(tx.db)).rows,
      )) as Record<string, unknown>[];
    const count = async (who: Who, like: string) =>
      Number(
        (
          await inTenant(
            who,
            sql`select (select count(*) from inquiry.touch where visitor_id = ${like} or page like ${`%${like}%`})
                     + (select count(*) from inquiry.touch_value where value = ${like})
                     + (select count(*) from inquiry.url_name_seen where name = ${like}) as n`,
          )
        )[0]?.n,
      );
    expect(await count('A', 'v_cross_a_0001'), 'A sees its own visitor (control)').toBe(2);
    expect(await count('B', 'v_cross_b_0001'), 'B sees its own visitor (control)').toBe(2);
    expect(await count('A', 'only_a_source'), 'A sees its own value (control)').toBe(1);
    expect(await count('B', 'only_b_source'), 'B sees its own value (control)').toBe(1);
    expect(await count('B', 'v_cross_a_0001')).toBe(0);
    expect(await count('A', 'v_cross_b_0001')).toBe(0);
    expect(
      (await count('B', 'only_a_source')) +
        (await count('B', 'only_in_a_name')) +
        (await count('B', 'a-shop.example.com')),
    ).toBe(0);
    expect(
      (await count('A', 'only_b_source')) +
        (await count('A', 'only_in_b_name')) +
        (await count('A', 'b-shop.example.com')),
    ).toBe(0);
    expect((await rig.visitOf(rig.A, a.id)).touches.map((x) => x.visitor_id)).toEqual([
      'v_cross_a_0001',
      'v_cross_a_0001',
    ]);
    expect((await rig.visitOf(rig.B, b.id)).touches.map((x) => x.visitor_id)).toEqual([
      'v_cross_b_0001',
      'v_cross_b_0001',
    ]);
  });
});

describe('privacy: no click id, visitor id, address or Referer in a log, a metric, the audit log, the feed, an event, a work item or an error', () => {
  it('after accepted, refused and broken forms carrying planted values, on both routes', async () => {
    const S = {
      visitor: 'v_leak_quill_zq81',
      gclid: 'GclidLeakQuillZq82',
      pageQuery: 'PageQueryLeakQuillZq83',
      refQuery: 'RefQueryLeakQuillZq84',
      value: 'ValueLeakQuillZq85',
      referer: 'RefererHeaderLeakQuillZq86',
      ignored: 'GclidIgnoredLeakQuillZq87',
      ip: '203.0.113.99',
    };
    const visit = (click: string) =>
      goodVisit(rig.clock, {
        visitor_id: S.visitor,
        first: {
          at: new Date(rig.clock.now().getTime() - 86_400_000).toISOString(),
          page: `https://shop.example.com/offer?gclid=${S.pageQuery}#frag`,
          referrer: `https://search.example.com/r?q=${S.refQuery}`,
          values: { utm_campaign: S.value },
        },
        click_ids: { gclid: click },
      });
    const logsBefore = rig.logLines.length;
    const answers: string[] = [];
    // business A keeps gclid, B ignores it: the same visit shape to each
    answers.push(
      (
        await rig.sendPublic(formA.key, wire(publicBody({ visit: visit(S.gclid) })), {
          origin: ORIGIN_A,
          ip: S.ip,
          referer: `https://shop.example.com/p?x=${S.referer}`,
        })
      ).body,
    );
    answers.push(
      (
        await rig.sendPublic(formB.key, wire(publicBody({ visit: visit(S.ignored) })), {
          origin: ORIGIN_B,
          ip: S.ip,
        })
      ).body,
    );
    answers.push((await rig.sendApi('A', wire(apiBody(formA.key, { visit: visit(S.gclid) })))).body);
    // refused: a bad origin, a bad body (an error never echoes what the sender typed), a broken visit
    answers.push(
      (
        await rig.sendPublic(formA.key, wire(publicBody({ visit: visit(S.gclid) })), {
          origin: 'https://evil.example.invalid',
          ip: S.ip,
        })
      ).body,
    );
    answers.push(
      (
        await rig.sendPublic(
          formA.key,
          wire(publicBody({ fields: { 'Bad Key': 'x' }, visit: visit(S.gclid) })),
          { origin: ORIGIN_A },
        )
      ).body,
    );
    answers.push(
      (
        await rig.sendPublic(
          formA.key,
          wire(publicBody({ visit: { ...visit(S.gclid), first: `${S.value}` } })),
          { origin: ORIGIN_A },
        )
      ).body,
    );
    // the raw copy of an ignored click id waits only in the answers row until it is processed
    const waiting = Object.keys(await rig.scan([S.ignored]));
    expect(waiting, 'planted: it is where the visit waits, so the scans below are trusted').toEqual([
      'inbound.hosted_submission',
    ]);
    await rig.drain();
    expect(await rig.scan([S.ignored]), 'and nowhere once processed').toEqual({});
    const dump = async (who: Who, table: string) =>
      (
        await rig.t.db.withTenant(
          tenantOf(who).tenantId,
          async (tx) =>
            (
              await sql<{ j: string }>`select to_jsonb(x)::text as j from ${sql.table(table)} x`.execute(
                tx.db,
              )
            ).rows,
        )
      )
        .map((x) => x.j)
        .join('\n');
    const per = async (table: string) => `${await dump('A', table)}\n${await dump('B', table)}`;
    const places: [string, string][] = [
      ['log', rig.logLines.slice(logsBefore).join('\n')],
      ['metrics', JSON.stringify(rig.metrics.snapshot())],
      ['audit', await per('platform.audit_log')],
      ['feed', await per('platform.change_entry')],
      ['events', await per('platform.business_event')],
      ['work items', await per('platform.work_item')],
      ['answers sent back', answers.join('\n')],
    ];
    // the visit of the kept click id lives only in the lead: none of these places holds it
    for (const [name, text] of places)
      for (const [what, secret] of Object.entries(S))
        expect(text, `${name} holds ${what}`).not.toContain(secret);
    // control: the same click id IS in the lead of the business that keeps it (the visit was really processed)
    const kept = await rig.scan([S.gclid]);
    expect(Object.keys(kept)).toEqual(['inquiry.first_touch_identifier']);
    // and the page's query never reached any table, even before processing
    expect(await rig.scan([S.pageQuery, S.refQuery, S.referer])).toEqual({});
  });
});

describe('isolation: the raw visit of an entry that was never processed is purged with its answers', () => {
  it('an ignored click id waits in the answers row of a dead entry; the existing purge deletes the row and the visit, and only the old one', async () => {
    const IGNORED = 'GclidPurgeQuillZq91';
    const FRESH = 'GclidFreshQuillZq92';
    const DAY = 86_400_000;
    const send = (who: Who, click: string, phone: string) =>
      rig.sendPublic(
        form(who).key,
        wire(publicBody({ visit: goodVisit(rig.clock, { click_ids: { gclid: click } }) }, phone)),
        {
          origin: who === 'A' ? ORIGIN_A : ORIGIN_B,
        },
      );
    await rig.drain(); // nothing else is waiting
    const oldPhone = phoneAE();
    const freshPhone = phoneAE();
    // business B ignores gclid, so this click id is stored in no lead: the raw visit is the only place it is
    expect((await send('B', IGNORED, oldPhone)).status).toBe(202);
    expect((await send('A', FRESH, freshPhone)).status).toBe(202);
    expect(Object.keys(await rig.scan([IGNORED])), 'planted: the raw visit holds it').toEqual([
      'inbound.hosted_submission',
    ]);
    const old = await rowWith('B', oldPhone);
    const fresh = await rowWith('A', freshPhone);
    expect(old && fresh).toBeTruthy();
    // the entry never becomes a lead: its processing item is dead (the purge leaves an entry that is still being processed)
    const pg = await rig.pg();
    await pg.query(
      `update platform.work_item set state = 'dead', finished_at = $2, last_error_code = 'lead_not_identified'
        where ref_id = $1 and kind = 'inbound.process_inbox'`,
      [old?.inbox_id, rig.clock.now()],
    );
    await pg.query('update inbound.hosted_submission set created_at = $2 where inbox_id = $1', [
      old?.inbox_id,
      new Date(rig.clock.now().getTime() - 35 * DAY),
    ]);
    // the existing purge kind alone (a registry with only it, as hosted-answers-purge-live.test.ts does), run when it is due
    const registry = new WorkRegistry();
    registerHostedAnswersPurge(registry, { clock: rig.clock, db: rig.t.db });
    const purge = new WorkerPool(rig.t.db, registry, rig.clock, {
      pool: 'b',
      workerId: 'm16-04a-purge',
      concurrency: 1,
      random: () => 0,
    });
    rig.clock.advance(DAY + 60_000);
    for (let i = 0; i < 20; i += 1) if ((await purge.runOnce()).length === 0) break;
    expect(await rowWith('B', oldPhone), "the old entry's answers and visit are gone").toBeUndefined();
    expect(await rig.scan([IGNORED]), 'the ignored click id is in no table').toEqual({});
    expect(await rig.leadOf(rig.B, oldPhone), 'it never became a lead').toBeUndefined();
    // control: the purge is not "delete everything": the other business's fresh entry keeps its row and its visit
    expect((await rowWith('A', freshPhone))?.answers?.visit, 'the fresh entry keeps its visit').toBeTypeOf(
      'object',
    );
    expect(Object.keys(await rig.scan([FRESH]))).toEqual(['inbound.hosted_submission']);
  });
});
