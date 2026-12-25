// M16-05 part 05b, the repairs after the security review (decisions in .local/m16-plans/m16-05b-repairs.md): one test per point.
// Real PostgreSQL 18, the real worker, the platform clock. Counted, not timed: the route's own database handle counts how many
// router and tenant calls were open at the same moment (test/support/lead-webhook-rig.ts). Synthetic data only; secrets and
// markers are made at run time.
//
//   H1  a flood on the route never takes the router pool from the other routes, and never costs a proven delivery a 429
//   M1  a person's name is never part of a path (a list of people gets index paths; a list of name and value pairs gets named ones)
//   M2  no click id and no address with a query reaches the unmapped answers, whatever it looks like
//   L1  an over-size body with unproven signature headers is the same 401 for a real and an unknown id, with the same 429 count
//   L2  a secret value lives at most 5 minutes in the cache; many misses at once make one store call
//   L3  thousands of null fields are cut at the reader's cap
//   L4  after 24 hours the same id is a plain duplicate, also when the purge has not run yet
//   L6  an empty or over-long X-Webhook-Secret does not hide a valid Bearer token; a latin-1 form keeps an accented name
// Not covered: the negative and positive id caches themselves (only their effect on the router pool), the gzip body (stays
// "cannot be read"), the wording of the mark.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { removeLeadSource } from '../src/platform/inbound/lead-sources.ts';
import { stable } from './support/api.ts';
import { insertText } from './support/lead-source.ts';
import {
  eventId,
  HOUR,
  type LeadWebhookRig,
  marker,
  phoneAE,
  SIZE_LIMIT,
  type Source,
  startLeadWebhookRig,
  toolBody,
} from './support/lead-webhook-rig.ts';

const MIN = 60_000;
const header = (r: { headers: [string, string][] }, name: string) => r.headers.find(([k]) => k === name)?.[1];
const wrongSecret = () => `whsec_${randomBytes(32).toString('base64')}`;
const unknownId = () => randomBytes(24).toString('base64url');

let rig: LeadWebhookRig;
beforeAll(async () => {
  rig = await startLeadWebhookRig();
}, 120_000);
afterAll(async () => rig?.stop());

/** Runs the tasks with at most `width` open at once (a browser-sized crowd; more only breaks the test machine's sockets). */
async function crowd<T>(count: number, width: number, one: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(count);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let i = next++; i < count; i = next++) out[i] = await one(i);
    }),
  );
  return out;
}

/** map one more path of a source (the usual paths are mapped by the rig) */
async function map(s: Source, path: string, field: 'phone' | 'full_name' | 'email') {
  await (await rig.pg()).query(
    insertText('inbound.form_field_map', {
      tenant_id: s.tenant.tenantId,
      id: uuidv7(),
      lead_source_id: s.id,
      form_id: s.id,
      field_key: path,
      kind: 'contact',
      target: { field },
    }),
  );
}
const unmappedOf = async (s: Source) =>
  (
    await (
      await rig.pg()
    ).query(
      'select field_key, raw_values::text as raw from inbound.unmapped_answer where lead_source_id = $1',
      [s.id],
    )
  ).rows as { field_key: string; raw: string | null }[];

describe('H1: a flood never takes the router pool from the other routes', () => {
  it('300 unknown ids, 40 at a time: at most one router call of this route is open at any moment, other users of the router still answer, and proven deliveries are 202 (or 503 with Retry-After, then 202), never 429', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    rig.resetStats();
    const flood = crowd(300, 40, () =>
      rig.deliver(s, toolBody(), { publicId: unknownId(), secret: wrongSecret() }),
    );
    const phones = Array.from({ length: 8 }, () => phoneAE());
    const proven = Promise.all(phones.map((p) => rig.deliver(s, toolBody({}, p))));
    // another user of the router pool (the WhatsApp or form route is the same call), while the flood runs
    const probes: number[] = [];
    for (let i = 0; i < 10; i += 1)
      probes.push(
        (await rig.t.db.withRouter((tx) => sql<{ one: number }>`select 1 as one`.execute(tx.db))).rows[0]
          ?.one ?? 0,
      );
    const [floodAnswers, provenAnswers] = await Promise.all([flood, proven]);
    expect(probes, 'the other users were answered').toEqual(Array(10).fill(1));
    expect(rig.stats.router.max, 'router calls of this route open at once').toBeLessThanOrEqual(1);
    expect(
      rig.stats.router.calls,
      'the flood did reach the router (so the count above is not vacuous)',
    ).toBeGreaterThan(10);
    for (const r of floodAnswers) expect([401, 503], r.body).toContain(r.status);
    expect(floodAnswers.some((r) => r.status === 401)).toBe(true);
    const later: number[] = [];
    for (const [i, r] of provenAnswers.entries()) {
      expect(r.status, 'a proven delivery is never limited by strangers').not.toBe(429);
      expect([202, 503]).toContain(r.status);
      if (r.status === 503) {
        expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
        later.push((await rig.deliver(s, toolBody({}, phones[i] as string))).status);
      }
    }
    for (const status of later) expect(status).toBe(202);
    await rig.drain();
    for (const p of phones) expect(await rig.leadsOf(rig.A, p), p).toHaveLength(1);
  });

  it('200 wrong secrets for a REAL source, 40 at a time: only a few tenant reads of this route are open at once (fewer than the pool of 5), and proven deliveries are never 429', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    rig.resetStats();
    const answers = await crowd(200, 40, () => rig.deliver(s, toolBody(), { secret: wrongSecret() }));
    expect(rig.stats.tenant.max, 'tenant calls open at once').toBeLessThan(5);
    for (const r of answers) expect([401, 503], r.body).toContain(r.status);
    expect(answers.some((r) => r.status === 401)).toBe(true);
    // phase two: proven deliveries while the flood runs
    const phones = Array.from({ length: 6 }, () => phoneAE());
    const [, provenAnswers] = await Promise.all([
      crowd(150, 40, () => rig.deliver(s, toolBody(), { secret: wrongSecret() })),
      Promise.all(phones.map((p) => rig.deliver(s, toolBody({}, p)))),
    ]);
    for (const [i, r] of provenAnswers.entries()) {
      expect(r.status).not.toBe(429);
      expect([202, 503]).toContain(r.status);
      if (r.status === 503) {
        expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
        expect((await rig.deliver(s, toolBody({}, phones[i] as string))).status).toBe(202);
      }
    }
    await rig.drain();
    for (const p of phones) expect(await rig.leadsOf(rig.A, p), p).toHaveLength(1);
  });
});

describe('M1: a name is never part of a path', () => {
  it('a list of people gets index paths: the name is in no path (test fields, unmapped answers); a real list of name and value pairs still gets named paths', async () => {
    const name = marker('Namey');
    const second = marker('Other');
    const test = await rig.addSource(rig.A, { status: 'testing' });
    const phone = phoneAE();
    await rig.deliver(test, {
      contacts: [
        { name, phone },
        { name: second, phone: phoneAE() },
      ],
    });
    const fields = JSON.stringify((await rig.sourceRow(test)).test_fields);
    expect(fields).toContain('contacts[0].phone');
    expect(fields).toContain('contacts[1].phone');
    expect(fields, 'no name in a path').not.toContain(name);
    expect(fields).not.toContain(second);
    expect(fields).not.toContain('[name=');
    // a list with ONE person is a list of people too
    await rig.deliver(test, { contacts: [{ name, phone }] });
    expect(JSON.stringify((await rig.sourceRow(test)).test_fields)).not.toContain(name);

    // the pairs: named paths, so a skipped question does not move the others
    const city = marker('Town');
    await rig.deliver(test, {
      answers: [
        { name: 'email', value: `${marker('mail')}@example.invalid` },
        { name: 'city', value: city },
      ],
    });
    const pairs = JSON.stringify((await rig.sourceRow(test)).test_fields);
    expect(pairs).toContain('answers[name=email].value');
    expect(pairs).toContain('answers[name=city].value');

    // an active source: the name stays out of the unmapped answers (the lead is made from the mapped phone)
    const live = await rig.addSource(rig.A, { status: 'active' });
    await map(live, 'contacts[0].phone', 'phone');
    const p2 = phoneAE();
    expect((await rig.deliver(live, { contacts: [{ name, phone: p2 }] })).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, p2)).toHaveLength(1);
    const rows = await unmappedOf(live);
    expect(rows.length, 'control: the unmapped name field is recorded').toBeGreaterThan(0);
    // the name as a VALUE of an unmapped field is kept for re-mapping, as every unmapped answer is; it must never be in a PATH
    for (const r of rows)
      expect(r.field_key, 'no name in the path of an unmapped answer').not.toContain(name);
  });
});

describe('M2: no click id and no address with a query reaches the unmapped answers', () => {
  it('addresses, fragments and plain text that carry a click id (any case, after ? & # ; or a space), and a relative address with a query, are all dropped', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const m = Array.from({ length: 8 }, (_, i) => marker(`Click${i}x`));
    const note = marker('PlainNote');
    const phone = phoneAE();
    const body = {
      contact: { phone },
      f1: `/landing?gclid=${m[0]}`,
      f2: `example.com/?fbclid=${m[1]}`,
      f3: `utm_source=x&gclid=${m[2]}`,
      f4: `see GCLID=${m[3]} please`,
      f5: `a;wbraid=${m[4]}`,
      f6: `#gbraid=${m[5]}`,
      f7: `/relative?step=${m[6]}`,
      f8: `https://shop.example.com/p?utm_medium=${m[7]}`,
      note,
    };
    expect((await rig.deliver(s, body)).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(1);
    const rows = await unmappedOf(s);
    expect(
      rows.some((r) => r.field_key === 'note'),
      'control: unmapped answers are recorded at all',
    ).toBe(true);
    const text = JSON.stringify(rows).toLowerCase();
    for (const x of m) expect(text, x).not.toContain(x.toLowerCase());
    for (const x of ['gclid=', 'fbclid=', 'wbraid=', 'gbraid=', '?step=', '/landing?', '/?fbclid'])
      expect(text, x).not.toContain(x);
  });
});

describe('L1: a stranger learns nothing from the size of a body', () => {
  it('an over-size body with unproven signature headers is the same 401 for a real and an unknown id, and both reach 429 after the same number of tries', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const big = Buffer.from(JSON.stringify({ pad: 'x'.repeat(SIZE_LIMIT + 2_000) }));
    const unknown = unknownId();
    const tries = async (publicId: string, ip: string) => {
      const first = await rig.deliver(s, big, { publicId, badSignature: true, secret: null, ip });
      let n = 1;
      let last = first;
      while (last.status !== 429 && n < 400) {
        last = await rig.deliver(s, big, { publicId, badSignature: true, secret: null, ip });
        n += 1;
      }
      return { first, n, last };
    };
    const real = await tries(s.publicId, '100.64.240.1');
    const fake = await tries(unknown, '100.64.240.2');
    expect(real.first.status).toBe(401);
    expect(stable(real.first)).toEqual(stable(fake.first));
    expect(real.last.status).toBe(429);
    expect(fake.last.status).toBe(429);
    expect(real.n, 'tries until 429, real and unknown id').toBe(fake.n);
  });
});

describe('L2: the secret cache', () => {
  it('a secret value is read from the store again when it was read 5 minutes ago, not before', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const base = rig.secrets.reveals;
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    expect(rig.secrets.reveals - base, 'the first delivery reads the store').toBe(1);
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    rig.clock.advance(5 * MIN - 1_000);
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    expect(rig.secrets.reveals - base, 'at 4:59 it is still in memory').toBe(1);
    rig.clock.advance(2_000);
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    expect(rig.secrets.reveals - base, 'at 5:01 the store is asked again').toBe(2);
  });

  it('twenty first deliveries at the same moment make ONE store call', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const base = rig.secrets.reveals;
    const answers = await Promise.all(Array.from({ length: 20 }, () => rig.deliver(s, toolBody())));
    // the front door's gate may turn a few away for a moment (503 with Retry-After); those that got in made one store call
    for (const r of answers) {
      expect([202, 503], r.body).toContain(r.status);
      if (r.status === 503) expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
    }
    expect(answers.filter((r) => r.status === 202).length).toBeGreaterThan(0);
    expect(rig.secrets.reveals - base).toBe(1);
  });
});

describe('L3: thousands of null fields', () => {
  it('are cut at the reader\u2019s cap (the test fields stay at most 300), and the lead whose phone comes first is still made', async () => {
    const nulls = Array.from({ length: 4_000 }, (_, i) => `"n${i}":null`).join(',');
    const phone = phoneAE();
    const text = `{"contact":{"phone":"${phone}"},${nulls}}`;
    expect(Buffer.byteLength(text)).toBeLessThan(SIZE_LIMIT);
    const test = await rig.addSource(rig.A, { status: 'testing' });
    expect((await rig.deliver(test, text)).status).toBe(202);
    const fields = (await rig.sourceRow(test)).test_fields as unknown[];
    expect(Array.isArray(fields)).toBe(true);
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.length, 'cut at the cap').toBeLessThanOrEqual(300);
    const live = await rig.addSource(rig.A, { status: 'active' });
    expect((await rig.deliver(live, text)).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(1);
  });
});

describe('L4: the 24 hours of the repeat rule do not wait for the purge', () => {
  it('30 hours later, with the purge not yet run, the same id with other content is a plain duplicate: no new entry, no repeat, no second lead', async () => {
    const s = await rig.addSource(rig.A, { idPath: 'event.id' });
    const id = eventId();
    const first = phoneAE();
    const later = phoneAE();
    expect((await rig.deliver(s, toolBody({ event: { id } }, first))).status).toBe(202);
    await rig.drain();
    const [entry] = await rig.inbox(s);
    rig.clock.advance(30 * HOUR); // no drain: the purge has not run
    const hash = async () =>
      (await (await rig.pg()).query('select body_hash from inbound.inbox where id = $1', [entry?.id])).rows[0]
        ?.body_hash;
    expect(await hash(), 'the purge has not cleared the hash').not.toBeNull();
    const again = await rig.deliver(s, toolBody({ event: { id } }, later));
    expect(again.status, again.body).toBe(202);
    const entries = await rig.inbox(s);
    expect(entries, 'no new entry').toHaveLength(1);
    expect(entries.some((e) => e.event_type === 'repeat_with_other_content')).toBe(false);
    await rig.settle(2, MIN);
    expect(await rig.leadsOf(rig.A, later), 'no second lead').toHaveLength(0);
    expect(await rig.leadsOf(rig.A, first)).toHaveLength(1);
  });
});

describe('L6: odd headers and character sets', () => {
  it('an empty X-Webhook-Secret, or an over-long one, does not hide a valid Authorization: Bearer', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const a = phoneAE();
    const b = phoneAE();
    const empty = await rig.deliver(s, toolBody({}, a), {
      auth: 'bearer',
      headers: { 'x-webhook-secret': '' },
    });
    expect(empty.status, empty.body).toBe(202);
    const long = await rig.deliver(s, toolBody({}, b), {
      auth: 'bearer',
      headers: { 'x-webhook-secret': 'x'.repeat(8_000) },
    });
    expect(long.status, long.body).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, a)).toHaveLength(1);
    expect(await rig.leadsOf(rig.A, b)).toHaveLength(1);
    // control: with a wrong Bearer the same empty header proves nothing
    expect(
      (
        await rig.deliver(s, toolBody(), {
          auth: 'bearer',
          secret: wrongSecret(),
          headers: { 'x-webhook-secret': '' },
        })
      ).status,
    ).toBe(401);
  });

  it('a form sent in latin-1 keeps an accented name; the default character set (UTF-8) keeps it too', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const latin = phoneAE();
    const utf = phoneAE();
    const form = (p: string, name: string) => `phone=${encodeURIComponent(p)}&name=${name}`;
    const one = await rig.deliver(s, form(latin, 'Jos%E9'), {
      contentType: 'application/x-www-form-urlencoded; charset=iso-8859-1',
    });
    const two = await rig.deliver(s, form(utf, 'Jos%C3%A9'), {
      contentType: 'application/x-www-form-urlencoded',
    });
    expect(one.status, one.body).toBe(202);
    expect(two.status, two.body).toBe(202);
    await rig.drain();
    expect(await rig.contactNameOf(rig.A, latin), 'percent-encoded, as a browser sends it').toBe('Jos\u00e9');
    expect(await rig.contactNameOf(rig.A, utf)).toBe('Jos\u00e9');
    // the same bytes sent raw (text/plain in latin-1)
    const raw = phoneAE();
    const three = await rig.deliver(s, Buffer.from(`phone=${raw}&name=Jos\u00e9`, 'latin1'), {
      contentType: 'application/x-www-form-urlencoded; charset=iso-8859-1',
    });
    expect(three.status, three.body).toBe(202);
    await rig.drain();
    expect(await rig.contactNameOf(rig.A, raw), 'raw latin-1 bytes').toBe('Jos\u00e9');
  });
});

// ---- the second round (N1, N3, N5; N2 is in lead-webhook-receive.test.ts) ----

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('N1: a stranger at the front door never keeps a proven delivery at 503', () => {
  it('a source delivered once, two minutes on (its id mapping is old), a flood of random ids keeps the router gate busy: proven deliveries of that source are still 202, not 503', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    rig.clock.advance(2 * MIN);
    const flood = crowd(500, 40, () =>
      rig.deliver(s, toolBody(), { publicId: unknownId(), secret: wrongSecret() }),
    );
    await pause(100); // the gate is full by now
    const phones = Array.from({ length: 10 }, () => phoneAE());
    const answers = await Promise.all(phones.map((p) => rig.deliver(s, toolBody({}, p))));
    for (const r of answers) expect(r.status, r.body).toBe(202);
    const floodAnswers = await flood;
    expect(
      floodAnswers.filter((r) => r.status === 503).length,
      'the flood really kept the gate full',
    ).toBeGreaterThan(0);
    await rig.drain();
    for (const p of phones) expect(await rig.leadsOf(rig.A, p), p).toHaveLength(1);
  });

  it('a flood of wrong secrets on a real id: proven deliveries of ANOTHER source are 202, and at most one tenant call for the flooded business is open at once', async () => {
    const a = await rig.addSource(rig.A, { status: 'active' });
    const b = await rig.addSource(rig.B, { status: 'active' });
    expect((await rig.deliver(b, toolBody())).status).toBe(202);
    rig.resetStats();
    const flood = crowd(400, 40, () => rig.deliver(a, toolBody(), { secret: wrongSecret() }));
    await pause(100);
    const phones = Array.from({ length: 10 }, () => phoneAE());
    const answers = await Promise.all(phones.map((p) => rig.deliver(b, toolBody({}, p))));
    for (const r of answers) expect(r.status, r.body).toBe(202);
    const floodAnswers = await flood;
    for (const r of floodAnswers) expect([401, 503], r.body).toContain(r.status);
    expect(floodAnswers.some((r) => r.status === 401)).toBe(true);
    expect(
      rig.stats.byTenant[rig.A.tenantId]?.max,
      'tenant calls for the flooded business, open at once',
    ).toBeLessThanOrEqual(1);
    await rig.drain();
    for (const p of phones) expect(await rig.leadsOf(rig.B, p), p).toHaveLength(1);
  });
});

describe('N5: click ids written another way never reach the unmapped answers', () => {
  it('a percent-encoded click id (gclid%3D, also twice encoded) and a JSON text with the key gclid are dropped', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const m = Array.from({ length: 5 }, (_, i) => marker(`Enc${i}x`));
    const phone = phoneAE();
    const body = {
      contact: { phone },
      f1: `see gclid%3D${m[0]}`,
      f2: `/p?x=1&fbclid%3D${m[1]}`,
      f3: `{"gclid":"${m[2]}","other":1}`,
      f4: `{ "GCLID" : "${m[3]}" }`,
      f5: `gclid%253D${m[4]}`,
      note: marker('PlainNote'),
    };
    expect((await rig.deliver(s, body)).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(1);
    const rows = await unmappedOf(s);
    expect(
      rows.some((r) => r.field_key === 'note'),
      'control: unmapped answers are recorded at all',
    ).toBe(true);
    const text = JSON.stringify(rows).toLowerCase();
    for (const x of m) expect(text, x).not.toContain(x.toLowerCase());
    for (const x of ['gclid%3d', 'fbclid%3d', 'gclid%253d', '\\"gclid\\"']) expect(text, x).not.toContain(x);
  });
});

describe('R1: a flood of random ids from one address slows only that address', () => {
  let fresh: LeadWebhookRig;
  beforeAll(async () => {
    fresh = await startLeadWebhookRig(); // nothing is remembered yet
  }, 120_000);
  afterAll(async () => fresh?.stop());

  it('a never-used source answers a proven delivery from another address 202 (at most after a 503 with Retry-After) while the flood goes on; the flooding address gets 503 without more router reads; a remembered unknown id stays 401', async () => {
    const s = await fresh.addSource(fresh.A, { status: 'active' });
    fresh.resetStats();
    const flooder = '100.64.230.1';
    const sender = '100.64.230.2';
    const remembered = unknownId();
    const ask = (publicId: string, ip: string) =>
      fresh.deliver(s, toolBody(), { publicId, secret: wrongSecret(), ip });
    expect((await ask(remembered, flooder)).status, 'the first look-up finds no row').toBe(401);

    const flood = (async () => {
      const out = [];
      for (let i = 0; i < 80; i += 1) out.push(await ask(unknownId(), flooder));
      return out;
    })();
    await pause(30);
    const phone = phoneAE();
    let proven = await fresh.deliver(s, toolBody({}, phone), { ip: sender });
    for (let tries = 0; proven.status === 503 && tries < 3; tries += 1) {
      expect(Number(header(proven, 'retry-after'))).toBeGreaterThan(0);
      proven = await fresh.deliver(s, toolBody({}, phone), { ip: sender });
    }
    expect(proven.status, proven.body).toBe(202);

    const answers = await flood;
    for (const r of answers) expect([401, 503], r.body).toContain(r.status);
    expect(
      answers.some((r) => r.status === 401),
      'the first look-ups are 401',
    ).toBe(true);
    const refused = answers.filter((r) => r.status === 503);
    expect(refused.length, 'then the flooding address is slowed').toBeGreaterThan(0);
    for (const r of refused) expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
    expect(answers.every((r) => r.status !== 429)).toBe(true);

    const reads = fresh.stats.router.calls;
    expect(reads, 'router reads of 81 requests from one address and one proven delivery').toBeLessThanOrEqual(
      40,
    );
    // the flooding address is used up: more random ids get 503 and touch nothing
    for (let i = 0; i < 20; i += 1) {
      const r = await ask(unknownId(), flooder);
      expect(r.status, r.body).toBe(503);
      expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
    }
    expect(fresh.stats.router.calls, 'no router read for the used-up address').toBe(reads);
    // an id that is remembered as unknown costs nothing, even from the used-up address, and stays the one 401
    expect((await ask(remembered, flooder)).status).toBe(401);
    expect(fresh.stats.router.calls).toBe(reads);
    await fresh.drain();
    expect(await fresh.leadsOf(fresh.A, phone)).toHaveLength(1);
  });
  it('ids of REMOVED sources use up an address too: after its look-ups are spent it gets 503 without router reads, a remembered removed id stays 401, and a cold source from another address is still 202', async () => {
    const removed: Source[] = [];
    for (let i = 0; i < 44; i += 1) {
      const gone = await fresh.addSource(fresh.B, { status: 'active' });
      await fresh.t.db.withTenant(fresh.B.tenantId, (tx) =>
        removeLeadSource(
          tx,
          { clock: fresh.clock, registry: fresh.runtime.registry },
          { kind: 'service_client', id: uuidv7(), correlationId: uuidv7() },
          gone.id,
        ),
      );
      removed.push(gone);
    }
    const cold = await fresh.addSource(fresh.B, { status: 'active' });
    fresh.resetStats();
    const flooder = '100.64.231.1';
    const ask = (s: Source) => fresh.deliver(s, toolBody(), { ip: flooder }); // its own, formerly right, secret
    const first = await ask(removed[0] as Source);
    expect(first.status, 'a removed source is the one 401').toBe(401);
    const answers = [first];
    for (const s of removed.slice(1, 40)) answers.push(await ask(s));
    for (const r of answers) expect([401, 503], r.body).toContain(r.status);
    const refused = answers.filter((r) => r.status === 503);
    expect(refused.length, 'the address is slowed after its burst').toBeGreaterThan(0);
    for (const r of refused) expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
    const reads = fresh.stats.router.calls;
    expect(reads, 'router reads for 40 removed ids from one address').toBeLessThanOrEqual(35);
    for (const s of removed.slice(40)) {
      const r = await ask(s);
      expect(r.status, r.body).toBe(503);
    }
    expect(fresh.stats.router.calls, 'no router read for the used-up address').toBe(reads);
    expect((await ask(removed[0] as Source)).status, 'a removed id is remembered as unknown').toBe(401);
    expect(fresh.stats.router.calls).toBe(reads);
    // another address, a source never used: not slowed
    const phone = phoneAE();
    let proven = await fresh.deliver(cold, toolBody({}, phone), { ip: '100.64.231.2' });
    for (let tries = 0; proven.status === 503 && tries < 3; tries += 1)
      proven = await fresh.deliver(cold, toolBody({}, phone), { ip: '100.64.231.2' });
    expect(proven.status, proven.body).toBe(202);
  });
});
