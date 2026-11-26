// M5-07 the public hosted-form route, over HTTP and the real worker on real PostgreSQL (tests first, written from the
// task's criteria and the review conditions, not from the code).
//
//   POST    /v1/public/forms/:form_key/submissions   no token, no session: the key and the Origin are the only credentials
//   OPTIONS /v1/public/forms/:form_key/submissions   the CORS preflight
//
// Criteria (TASKS-M5 M5-07, A10 (g) and (c), the review conditions, the 000040 audit condition):
//   * a valid submission from an allowed Origin is stored in the FORM's tenant as `<hosted_form_id>:<submission_id>`
//     with the answers kept apart, queues `inbound.process_inbox`, and becomes a Contact and an Inquiry (website) under
//     the form's map; CORS echoes the allowed origin exactly (never `*`) with `Vary: Origin`;
//   * the same submission id again creates nothing and answers the same;
//   * a bad or missing Origin, an unknown key, a disabled form, another tenant's key and a key that exists in TWO
//     tenants all answer byte-identically, give no CORS headers and store nothing;
//   * a filled honeypot or a too-fast submission answers exactly like an accepted one, stores nothing and is counted
//     per form and reason (identifiers only);
//   * the body is capped by the route's own limit; a body the form's map cannot identify is 400 `not_identified`;
//   * no answers, phone, e-mail or source address in the logs, metric labels, work items or audit rows.
// Rate limits and /64 keying are in test/hosted-form-public-limits.test.ts. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_EVENT_TYPE, hostedVendorEventId } from '../src/platform/inbound/hosted-processing.ts';
import { stable } from './support/api.ts';
import {
  corsHeaders,
  goodBody,
  header,
  type Json,
  ORIGIN_A,
  ORIGIN_B,
  phoneAE,
  phoneIN,
  type Rig,
  sid,
  startRig,
  varyTokens,
} from './support/hosted-form-rig.ts';

let rig: Rig;
let formA: { id: string; key: string };
let formB: { id: string; key: string };
let formMapped: { id: string; key: string };
const ORIGIN_MAPPED = 'https://mapped.example.com';

beforeAll(async () => {
  rig = await startRig();
  formA = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
  formB = await rig.makeForm(rig.B, { origins: [ORIGIN_B] });
  formMapped = await rig.makeForm(rig.A, { origins: [ORIGIN_MAPPED, 'https://second.example.com'] });
  await rig.mapPhone(rig.A, formMapped.id, 'mobile');
}, 60_000);
afterAll(async () => rig?.stop());

const contactsByPhone = (tenant: Rig['A'], e164: string) =>
  rig.t.db.withTenant(tenant.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: e164 }));
const inquiriesOf = (tenant: Rig['A'], contactId: string) =>
  rig.t.db.withTenant(tenant.tenantId, (tx) => listInquiriesOfContact(tx, contactId));
const unknownKey = () => `unknown-${uuidv7()}`;

describe('a valid submission from an allowed Origin', () => {
  it('is stored in the form tenant under the form map, queued, and becomes a Contact and an Inquiry (website)', async () => {
    const phone = phoneAE();
    const subId = sid();
    const before = await rig.counts();
    const r = await rig.send(
      formMapped.key,
      goodBody({ submission_id: subId, fields: { full_name: 'Synthetic Mapped Person', mobile: phone } }),
      { origin: ORIGIN_MAPPED },
    );
    expect(r.status, r.body).toBe(202);

    const after = await rig.counts();
    expect(after.inboxA).toBe((before.inboxA ?? 0) + 1);
    expect(after.answersA).toBe((before.answersA ?? 0) + 1);
    expect(after.workA).toBe((before.workA ?? 0) + 1);
    // nothing in the other tenant
    expect([after.inboxB, after.answersB, after.workB]).toEqual([
      before.inboxB,
      before.answersB,
      before.workB,
    ]);

    const entry = (await rig.inbox(rig.A)).find(
      (e) => e.vendor_event_id === hostedVendorEventId(formMapped.id, subId),
    );
    expect(entry).toMatchObject({
      hosted_form_id: formMapped.id,
      system: 'hosted_form',
      source: 'hosted_form',
      event_type: HOSTED_EVENT_TYPE,
      processed: false,
    });
    // the answers are kept apart; the inbox row never holds them
    expect(JSON.stringify(entry?.payload)).not.toContain(phone);
    expect(JSON.stringify(entry?.payload)).not.toContain('Synthetic Mapped Person');
    const kept = (await rig.answerRows(rig.A)).find((a) => a.inbox_id === entry?.id);
    expect(JSON.stringify(kept?.answers)).toContain(phone);
    // the queued item is the one for this entry
    expect((await rig.workItems(rig.A)).some((w) => w.ref_id === entry?.id)).toBe(true);

    await rig.drain();
    expect((await rig.inbox(rig.A)).find((e) => e.id === entry?.id)?.processed).toBe(true);
    const [contactId, ...more] = await contactsByPhone(rig.A, phone);
    expect(more).toEqual([]);
    const inquiries = await inquiriesOf(rig.A, contactId as string);
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]?.firstTouch).toMatchObject({ sourceCategory: 'website', provenance: 'captured' });
    // the separate copy of the answers is gone once processed
    expect((await rig.answerRows(rig.A)).some((a) => a.inbox_id === entry?.id)).toBe(false);
    // the other tenant has no such person
    expect(await contactsByPhone(rig.B, phone)).toEqual([]);
  });

  it('the map decides: the same body to a form without the map is refused as not identified (control)', async () => {
    const r = await rig.send(formA.key, goodBody({ fields: { mobile: phoneAE() } }), { origin: ORIGIN_A });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).errors).toEqual([{ field: 'fields', code: 'not_identified' }]);
  });

  it('CORS: the allowed origin is echoed exactly (never *), with Vary: Origin; a second listed origin is echoed too', async () => {
    for (const origin of [ORIGIN_A]) {
      const r = await rig.send(formA.key, goodBody(), { origin });
      expect(r.status, r.body).toBe(202);
      expect(header(r, 'access-control-allow-origin')).toBe(origin);
      expect(varyTokens(r)).toContain('origin');
    }
    for (const origin of [ORIGIN_MAPPED, 'https://second.example.com']) {
      const r = await rig.send(formMapped.key, goodBody({ fields: { phone: phoneAE() } }), { origin });
      expect(r.status, r.body).toBe(202);
      expect(header(r, 'access-control-allow-origin')).toBe(origin);
      expect(varyTokens(r)).toContain('origin');
    }
  });

  it('the answer is a fixed 202: two submissions answer alike and the body never names the tenant or the form', async () => {
    const one = await rig.send(formA.key, goodBody(), { origin: ORIGIN_A });
    const two = await rig.send(formA.key, goodBody(), { origin: ORIGIN_A });
    expect(one.status).toBe(202);
    expect(stable(one)).toEqual(stable(two));
    const text = JSON.stringify(one);
    for (const secret of [rig.A.tenantId, formA.id, formA.key]) expect(text).not.toContain(secret);
  });

  it("tenant B's own form works from B's own origin and stores in B only (isolation control)", async () => {
    const phone = phoneIN();
    const before = await rig.counts();
    const r = await rig.send(formB.key, goodBody({}, phone), { origin: ORIGIN_B });
    expect(r.status, r.body).toBe(202);
    const after = await rig.counts();
    expect(after.inboxB).toBe((before.inboxB ?? 0) + 1);
    expect(after.inboxA).toBe(before.inboxA);
    await rig.drain();
    expect(await contactsByPhone(rig.B, phone)).toHaveLength(1);
    expect(await contactsByPhone(rig.A, phone)).toEqual([]);
  });
});

describe('a resubmission with the same submission id', () => {
  it('creates nothing and answers the same 202, before and after processing', async () => {
    const phone = phoneAE();
    const body = goodBody({}, phone);
    const first = await rig.send(formA.key, body, { origin: ORIGIN_A });
    expect(first.status).toBe(202);
    const afterFirst = await rig.counts();
    const again = await rig.send(formA.key, body, { origin: ORIGIN_A });
    expect(stable(again)).toEqual(stable(first));
    expect(await rig.counts()).toEqual(afterFirst);

    await rig.drain();
    const [contactId] = await contactsByPhone(rig.A, phone);
    expect(await inquiriesOf(rig.A, contactId as string)).toHaveLength(1);
    const processed = await rig.counts();
    const late = await rig.send(formA.key, body, { origin: ORIGIN_A });
    expect(stable(late)).toEqual(stable(first));
    expect(await rig.counts()).toEqual(processed);
    await rig.drain();
    expect(await inquiriesOf(rig.A, contactId as string)).toHaveLength(1);
  });

  it('is keyed per form: the same submission id on another form is its own submission', async () => {
    const subId = sid();
    const second = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    const a = await rig.send(formA.key, goodBody({ submission_id: subId }), { origin: ORIGIN_A });
    const b = await rig.send(second.key, goodBody({ submission_id: subId }), { origin: ORIGIN_A });
    expect([a.status, b.status]).toEqual([202, 202]);
    const ids = (await rig.inbox(rig.A)).map((e) => e.vendor_event_id);
    expect(ids).toContain(hostedVendorEventId(formA.id, subId));
    expect(ids).toContain(hostedVendorEventId(second.id, subId));
  });

  it('a double click (several identical posts at once, repeated) stores one entry, one answers row, one work item', async () => {
    for (let round = 0; round < 5; round += 1) {
      const body = goodBody();
      const before = await rig.counts();
      const rs = await Promise.all(
        Array.from({ length: 4 }, () => rig.send(formA.key, body, { origin: ORIGIN_A })),
      );
      for (const r of rs) expect(r.status, r.body).toBe(202);
      for (const r of rs) expect(stable(r)).toEqual(stable(rs[0] as typeof r));
      const after = await rig.counts();
      expect(after.inboxA).toBe((before.inboxA ?? 0) + 1);
      expect(after.answersA).toBe((before.answersA ?? 0) + 1);
      expect(after.workA).toBe((before.workA ?? 0) + 1);
    }
    await rig.drain();
  });
});

describe('the CORS preflight answers only for allowed origins', () => {
  it('an allowed origin gets its own origin back, the method and header it asked for, and Vary: Origin', async () => {
    const r = await rig.preflight(formA.key, ORIGIN_A);
    expect(r.status).toBeGreaterThanOrEqual(200);
    expect(r.status).toBeLessThan(300);
    expect(header(r, 'access-control-allow-origin')).toBe(ORIGIN_A);
    expect(header(r, 'access-control-allow-methods')?.toUpperCase()).toContain('POST');
    expect(header(r, 'access-control-allow-headers')?.toLowerCase()).toContain('content-type');
    expect(varyTokens(r)).toContain('origin');
    for (const [, v] of corsHeaders(r)) expect(v).not.toBe('*');
  });

  it('a bad origin, a missing origin, an unknown, a disabled and an ambiguous key answer alike and give no CORS headers', async () => {
    const off = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    await rig.disable(rig.A, off.id);
    const shared = `shared-${uuidv7()}`;
    await rig.makeFormWithKey(rig.A, shared, { origins: [ORIGIN_A] });
    await rig.makeFormWithKey(rig.B, shared, { origins: [ORIGIN_A] });
    const reference = await rig.preflight(unknownKey(), ORIGIN_A);
    expect(reference.status).toBeGreaterThanOrEqual(400);
    expect(corsHeaders(reference)).toEqual([]);
    const cases: [string, Promise<import('./support/api.ts').Captured>][] = [
      ['bad origin', rig.preflight(formA.key, 'https://evil.example.invalid')],
      ["another tenant's origin", rig.preflight(formA.key, ORIGIN_B)],
      ['disabled form', rig.preflight(off.key, ORIGIN_A)],
      ['ambiguous key', rig.preflight(shared, ORIGIN_A)],
    ];
    for (const [name, p] of cases) {
      const r = await p;
      expect(corsHeaders(r), name).toEqual([]);
      expect(stable(r), name).toEqual(stable(reference));
    }
    const noOrigin = await rig.preflight(formA.key);
    expect(corsHeaders(noOrigin)).toEqual([]);
    expect(stable(noOrigin)).toEqual(stable(await rig.preflight(unknownKey())));
  });
});

describe('refused, and nothing is stored', () => {
  // a body that would be accepted from the right origin: so every refusal below is the origin or the key, not the body
  const body = () => goodBody();

  it('control: the body is good (202 from the allowed origin)', async () => {
    expect((await rig.send(formA.key, body(), { origin: ORIGIN_A })).status).toBe(202);
  });

  it('an unknown key is 404 with no CORS headers', async () => {
    const r = await rig.send(unknownKey(), body(), { origin: ORIGIN_A });
    expect(r.status).toBe(404);
    expect(corsHeaders(r)).toEqual([]);
    expect(JSON.parse(r.body).code).toBe('not_found');
  });

  const NEAR_MISSES: [string, string][] = [
    ['another site', 'https://evil.example.invalid'],
    ["another tenant's site", ORIGIN_B],
    ['a trailing slash', `${ORIGIN_A}/`],
    ['http instead of https', 'http://clinic-a.example.com'],
    ['another port', 'https://clinic-a.example.com:8443'],
    ['a prefix subdomain', 'https://evil.clinic-a.example.com'],
    ['a longer host', 'https://clinic-a.example.com.evil.example.invalid'],
    ['the string null', 'null'],
  ];
  it.each(NEAR_MISSES)(
    'a bad origin (%s) answers like an unknown key (same status, body and headers), no CORS headers, stores nothing',
    async (_name, origin) => {
      const before = await rig.counts();
      const r = await rig.send(formA.key, body(), { origin });
      const unknown = await rig.send(unknownKey(), body(), { origin });
      expect(unknown.status).toBe(404);
      expect(stable(r)).toEqual(stable(unknown));
      expect(corsHeaders(r)).toEqual([]);
      expect(await rig.counts()).toEqual(before);
    },
  );

  it('a missing Origin answers like an unknown key and stores nothing', async () => {
    const before = await rig.counts();
    const r = await rig.send(formA.key, body());
    const unknown = await rig.send(unknownKey(), body());
    expect(r.status).toBe(404);
    expect(stable(r)).toEqual(stable(unknown));
    expect(corsHeaders(r)).toEqual([]);
    expect(await rig.counts()).toEqual(before);
  });

  it("another tenant's key used from this tenant's origin is refused like an unknown key, in both directions", async () => {
    const before = await rig.counts();
    const viaA = await rig.send(formB.key, body(), { origin: ORIGIN_A });
    const viaB = await rig.send(formA.key, body(), { origin: ORIGIN_B });
    const unknown = await rig.send(unknownKey(), body(), { origin: ORIGIN_A });
    expect(stable(viaA)).toEqual(stable(unknown));
    expect(stable(viaB)).toEqual(stable(unknown));
    expect(await rig.counts()).toEqual(before);
  });

  it("a disabled form (its own tenant, its own origin) answers like an unknown key; so does another tenant's disabled key", async () => {
    const off = await rig.makeForm(rig.B, { origins: [ORIGIN_B] });
    const control = await rig.send(off.key, goodBody({}, phoneIN()), { origin: ORIGIN_B });
    expect(control.status).toBe(202);
    await rig.disable(rig.B, off.id);
    const before = await rig.counts();
    const own = await rig.send(off.key, goodBody({}, phoneIN()), { origin: ORIGIN_B });
    const foreign = await rig.send(off.key, goodBody({}, phoneIN()), { origin: ORIGIN_A });
    const unknownB = await rig.send(unknownKey(), goodBody({}, phoneIN()), { origin: ORIGIN_B });
    const unknownA = await rig.send(unknownKey(), goodBody({}, phoneIN()), { origin: ORIGIN_A });
    expect(own.status).toBe(404);
    expect(stable(own)).toEqual(stable(unknownB));
    expect(stable(foreign)).toEqual(stable(unknownA));
    expect(await rig.counts()).toEqual(before);
  });

  it('the key is exact: another letter case of a real key is an unknown key', async () => {
    const swapped = formA.key.replace(/[a-z]/i, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    expect(swapped).not.toBe(formA.key);
    const before = await rig.counts();
    const r = await rig.send(swapped, body(), { origin: ORIGIN_A });
    expect(stable(r)).toEqual(stable(await rig.send(unknownKey(), body(), { origin: ORIGIN_A })));
    expect(await rig.counts()).toEqual(before);
  });

  it("a key that exists in TWO tenants is ambiguous, so unknown: refused from either tenant's origin, stored nowhere", async () => {
    const shared = `shared-${uuidv7()}`;
    await rig.makeFormWithKey(rig.A, shared, { origins: [ORIGIN_A] });
    // control: with one form the key works
    expect((await rig.send(shared, body(), { origin: ORIGIN_A })).status).toBe(202);
    await rig.makeFormWithKey(rig.B, shared, { origins: [ORIGIN_B] });
    const before = await rig.counts();
    const fromA = await rig.send(shared, body(), { origin: ORIGIN_A });
    const fromB = await rig.send(shared, goodBody({}, phoneIN()), { origin: ORIGIN_B });
    expect(fromA.status).toBe(404);
    expect(stable(fromA)).toEqual(stable(await rig.send(unknownKey(), body(), { origin: ORIGIN_A })));
    expect(stable(fromB)).toEqual(stable(await rig.send(unknownKey(), body(), { origin: ORIGIN_B })));
    expect(corsHeaders(fromA)).toEqual([]);
    expect(corsHeaders(fromB)).toEqual([]);
    expect(await rig.counts()).toEqual(before);
    // and never a pick: a drained queue changes nothing either
    await rig.drain();
    expect(await rig.counts()).toMatchObject({ inboxA: before.inboxA, inboxB: before.inboxB });
  });

  it('ambiguous also when one of the two forms is disabled (a disabled row still matches the key)', async () => {
    const shared = `shared-${uuidv7()}`;
    await rig.makeFormWithKey(rig.A, shared, { origins: [ORIGIN_A] });
    const other = await rig.makeFormWithKey(rig.B, shared, { origins: [ORIGIN_B] });
    await rig.disable(rig.B, other);
    const before = await rig.counts();
    const r = await rig.send(shared, body(), { origin: ORIGIN_A });
    expect(stable(r)).toEqual(stable(await rig.send(unknownKey(), body(), { origin: ORIGIN_A })));
    expect(await rig.counts()).toEqual(before);
  });
});

describe('bots are accepted and dropped', () => {
  const dropSeries = (formId: string, reason: string): number =>
    rig.metrics
      .snapshot()
      .flatMap((m) => m.series)
      .filter((s) => s.labels.includes(formId) && s.labels.includes(reason))
      .reduce((n, s) => n + (s.value ?? 0), 0);

  it('a filled honeypot answers byte-identically to an accepted submission, stores nothing and is counted', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    const real = await rig.send(form.key, goodBody(), { origin: ORIGIN_A });
    expect(real.status).toBe(202);
    const before = await rig.counts();
    const dropped = await rig.send(form.key, goodBody({ website: 'http://spam.example.invalid' }), {
      origin: ORIGIN_A,
    });
    expect(stable(dropped)).toEqual(stable(real));
    expect(await rig.counts()).toEqual(before);
    expect(dropSeries(form.id, 'honeypot')).toBe(1);
    expect(dropSeries(form.id, 'too_fast')).toBe(0);
    // another form's counter is untouched
    expect(dropSeries(formA.id, 'honeypot')).toBe(0);
  });

  it('a submission faster than MIN_FILL_MS is dropped the same way; exactly MIN_FILL_MS is accepted', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    const real = await rig.send(form.key, goodBody(), { origin: ORIGIN_A });
    const before = await rig.counts();
    const fast = await rig.send(form.key, goodBody({ elapsed_ms: 2_999 }), { origin: ORIGIN_A });
    expect(stable(fast)).toEqual(stable(real));
    expect(await rig.counts()).toEqual(before);
    expect(dropSeries(form.id, 'too_fast')).toBe(1);
    expect(dropSeries(form.id, 'honeypot')).toBe(0);
    const edge = await rig.send(form.key, goodBody({ elapsed_ms: 3_000 }), { origin: ORIGIN_A });
    expect(edge.status).toBe(202);
    expect((await rig.counts()).inboxA).toBe((before.inboxA ?? 0) + 1);
    expect(dropSeries(form.id, 'too_fast')).toBe(1);
  });

  it('the bot checks come before the shape checks: a filled honeypot on a broken body is still the plain 202', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    const real = await rig.send(form.key, goodBody(), { origin: ORIGIN_A });
    const before = await rig.counts();
    const r = await rig.send(form.key, { website: 'x', fields: { 'Bad Key': 1 } }, { origin: ORIGIN_A });
    expect(stable(r)).toEqual(stable(real));
    const noPhone = await rig.send(
      form.key,
      goodBody({ website: 'x', fields: { full_name: 'Only A Name' } }),
      {
        origin: ORIGIN_A,
      },
    );
    expect(stable(noPhone)).toEqual(stable(real));
    expect(await rig.counts()).toEqual(before);
  });

  it('a dropped submission leaves no trace that blocks a real one with the same id', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    const subId = sid();
    await rig.send(form.key, goodBody({ submission_id: subId, website: 'x' }), { origin: ORIGIN_A });
    const before = await rig.counts();
    const real = await rig.send(form.key, goodBody({ submission_id: subId }), { origin: ORIGIN_A });
    expect(real.status).toBe(202);
    expect((await rig.counts()).inboxA).toBe((before.inboxA ?? 0) + 1);
  });

  it('the counters carry ids and the fixed reason only: no answer, phone or address in any label', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    await rig.send(
      form.key,
      goodBody({
        website: 'spam-text-xyz',
        fields: { full_name: 'Synthetic Bot Name', phone: '+971500001900' },
      }),
      { origin: ORIGIN_A, ip: '203.0.113.201' },
    );
    const text = JSON.stringify(rig.metrics.snapshot());
    for (const pii of ['spam-text-xyz', 'Synthetic Bot Name', '500001900', '203.0.113.201'])
      expect(text).not.toContain(pii);
  });
});

describe('body and field caps', () => {
  /** n fields of 2,000 characters: valid under the field caps, only the body size differs */
  const wide = (n: number, phone: string): Json =>
    goodBody({
      fields: {
        phone,
        ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`note_${i}`, 'x'.repeat(2_000)])),
      },
    });

  it('the route has its own 64 KiB limit: a 59 KiB body is accepted, a 70 KiB one is refused (400) and stores nothing', async () => {
    const small = wide(28, phoneAE());
    const big = wide(36, phoneAE());
    const smallBytes = Buffer.byteLength(JSON.stringify(small));
    const bigBytes = Buffer.byteLength(JSON.stringify(big));
    expect(smallBytes).toBeLessThan(64 * 1024);
    expect(bigBytes).toBeGreaterThan(64 * 1024);
    // under Fastify's own 1 MiB default the big one would pass the field caps: only the route's limit refuses it
    const ok = await rig.send(formA.key, small, { origin: ORIGIN_A });
    expect(ok.status, ok.body.slice(0, 200)).toBe(202);
    const before = await rig.counts();
    const r = await rig.send(formA.key, big, { origin: ORIGIN_A });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).code).toBe('bad_request');
    expect(r.body).not.toContain('xxxxxxxx');
    expect(await rig.counts()).toEqual(before);
  });

  it('a body of several MiB is refused (an answer, or the connection closed while it was sent) and stores nothing', async () => {
    const before = await rig.counts();
    const status = await rig
      .send(formA.key, JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024) }), { origin: ORIGIN_A })
      .then((r) => r.status)
      .catch(() => 0); // the server may close the socket as soon as the length is over the limit
    expect([0, 400, 413]).toContain(status);
    expect(await rig.counts()).toEqual(before);
  });

  it('unknown or oversized fields are refused as the contract says (400), storing nothing', async () => {
    const before = await rig.counts();
    const bad: Json[] = [
      goodBody({ fields: { 'Bad Key': 'x' } }),
      goodBody({ fields: { website: 'x' } }),
      goodBody({ fields: { phone: 5 } }),
      goodBody({ fields: { a: 'x'.repeat(2_001) } }),
      goodBody({ fields: { a: Array.from({ length: 21 }, () => 'x') } }),
      goodBody({
        fields: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}`, 'x'])),
      }),
      goodBody({ fields: {} }),
      goodBody({ fields: [] }),
      goodBody({ consents: { marketing_optin: 'yes' } }),
      goodBody({ submission_id: 'short' }),
      goodBody({ submission_id: 'has spaces in it' }),
      goodBody({ submission_id: undefined }),
      goodBody({ elapsed_ms: undefined }),
      goodBody({ elapsed_ms: '9000' }),
    ];
    for (const b of bad) {
      const r = await rig.send(formA.key, b, { origin: ORIGIN_A });
      expect(r.status, JSON.stringify(b).slice(0, 120)).toBe(400);
      expect(JSON.parse(r.body).code).toBe('bad_request');
    }
    for (const notJson of ['not json', '[]', 'null', '']) {
      const r = await rig.send(formA.key, notJson, { origin: ORIGIN_A });
      expect(r.status, notJson).toBe(400);
    }
    expect(await rig.counts()).toEqual(before);
  });

  it('an error never carries what the sender typed', async () => {
    const r = await rig.send(
      formA.key,
      goodBody({ fields: { phone: '+971500001777', 'Bad Key': 'Synthetic Echo Person' } }),
      { origin: ORIGIN_A },
    );
    expect(r.status).toBe(400);
    expect(r.body).not.toContain('Synthetic Echo Person');
    expect(r.body).not.toContain('500001777');
  });
});

describe('a submission the form map cannot identify', () => {
  it('no phone and no e-mail mapped or filled: 400 not_identified (as POST /v1/form-submissions), nothing stored', async () => {
    const before = await rig.counts();
    const r = await rig.send(formA.key, goodBody({ fields: { full_name: 'Synthetic Name Only' } }), {
      origin: ORIGIN_A,
    });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).errors).toEqual([{ field: 'fields', code: 'not_identified' }]);
    // a mapped field the sender left out identifies nobody either
    const unfilled = await rig.send(
      formMapped.key,
      goodBody({ fields: { full_name: 'Synthetic Name Only' } }),
      {
        origin: ORIGIN_MAPPED,
      },
    );
    expect(unfilled.status).toBe(400);
    expect(JSON.parse(unfilled.body).errors).toEqual([{ field: 'fields', code: 'not_identified' }]);
    // a phone the locale component rejects, and no e-mail
    const junk = await rig.send(formA.key, goodBody({ fields: { phone: 'not a phone' } }), {
      origin: ORIGIN_A,
    });
    expect(junk.status).toBe(400);
    expect(await rig.counts()).toEqual(before);
    // control: the same form accepts an identified body
    expect((await rig.send(formA.key, goodBody(), { origin: ORIGIN_A })).status).toBe(202);
  });
});

describe('privacy: no answers, phone, e-mail or address in logs, metrics, work items or audit rows', () => {
  it('after an accepted, a refused and a dropped submission carrying planted values', async () => {
    const planted = [
      '+971500001555',
      '500001555',
      'Synthetic Privacy Person',
      'synthetic.privacy@example.com',
    ];
    const ips = ['203.0.113.77', '2001:db8:77::1'];
    const fields = {
      full_name: 'Synthetic Privacy Person',
      phone: '+971500001555',
      email: 'synthetic.privacy@example.com',
    };
    const accepted = await rig.send(formA.key, goodBody({ fields }), {
      origin: ORIGIN_A,
      ip: ips[0] as string,
    });
    expect(accepted.status).toBe(202);
    await rig.send(formA.key, goodBody({ fields: { ...fields, 'Bad Key': 'x' } }), {
      origin: ORIGIN_A,
      ip: ips[1] as string,
    });
    await rig.send(formA.key, goodBody({ fields, website: 'bot' }), {
      origin: ORIGIN_A,
      ip: ips[0] as string,
    });
    await rig.send(unknownKey(), goodBody({ fields }), {
      origin: 'https://evil.example.invalid',
      ip: ips[1] as string,
    });
    await rig.drain();
    const items = await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      tx.db.selectFrom('platform.work_item').selectAll().execute(),
    );
    const audit = await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').selectAll().execute(),
    );
    const text = JSON.stringify([rig.logLines, rig.metrics.snapshot(), items, audit]);
    for (const secret of [...planted, ...ips, '2001:db8:77']) expect(text, secret).not.toContain(secret);
    // the response never says which tenant owns the key
    expect(JSON.stringify(accepted)).not.toContain(rig.A.tenantId);
  });
});
