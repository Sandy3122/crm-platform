// M16-06b: `POST /v1/public/websites/{key}/whatsapp-taps`, the tap on a business's WhatsApp button, over HTTP through the real composed
// server on real PostgreSQL 18. Written from the task's criteria and the approved plan (.local/m16-plans/m16-06-plan.md, section 5 and the
// parts on top) before the code. Synthetic data only; time from the platform clock.
//
// Criteria proved here (the join itself is in test/whatsapp-tap-join.test.ts, the lead in test/whatsapp-tap-lead.test.ts):
//   * a tap is kept once, for 7 days, under the business that owns the key; the code is stored as its hash only; a second tap with the
//     same code does not replace the first (also two at the same moment, repeated); an accepted tap, a repeated code and a visit with
//     nothing worth keeping answer byte-identically (204, no-store)
//   * what is kept: only the names the business keeps (an unkept name and an ignored click id are not stored); the answer of another
//     business is the control, so nothing passes by storing nothing
//   * isolation: the tenant comes from the key, never from the body; another business's key, a wrong or missing origin, a paused website,
//     a malformed key, a moved-out business all answer ONE byte-identical 404, also with a broken body (no 400 leaks that the key is real),
//     and store nothing; the same website domain in two businesses changes nothing
//   * limits: a body that is too large, a visit that is too large (no visit at all), a flood from one source (429, other sources and
//     other websites go on), 600 stored taps a minute for one website (above it nothing is stored and the answer is still 204), and at
//     most 20,000 unused codes for one website (full: nothing is stored, 204; room again: stored)
//   * no code, visitor id, click id or page in a log line (the planted values are found in the table, so the scan can see)
// Not covered here: the script (06c), and the exact words of any answer. A new Problem code is NOT added by this route (it answers
// `not_found`, `rate_limited` and the existing 400); the path is new, which the oasdiff gate in GitHub CI does not count as breaking.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUrlValue, setUrlValue } from '../src/modules/inquiry/tracking.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { updateWebsite } from '../src/platform/inbound/websites.ts';
import { stable } from './support/api.ts';
import {
  DAY,
  type JoinRig,
  MIN,
  newCode,
  ORIGIN_SHOP,
  scanTables,
  startJoinRig,
  type Tenant,
  tapsOf,
} from './support/chat-join-rig.ts';
import { corsHeaders, header } from './support/hosted-form-rig.ts';
import { trackingCtx } from './support/tracking-rig.ts';

const ORIGIN_B2 = 'https://clinic-b2.example.com';
const unknownKey = () => uuidv7().replaceAll('-', '').padEnd(32, 'x').slice(0, 32);
// the plan says "the normalised code": upper case, with or without its dash; either way it is a SHA-256 of 32 bytes and never the code
const hashesOf = (code: string) =>
  [code.toUpperCase(), code.toUpperCase().replace('-', '')].map((c) =>
    createHash('sha256').update(c, 'utf8').digest(),
  );

let rig: JoinRig;
let A: Tenant;
let B: Tenant;
let siteA: Awaited<ReturnType<JoinRig['site']>>;
let siteB: Awaited<ReturnType<JoinRig['site']>>;
let siteB2: Awaited<ReturnType<JoinRig['site']>>;

const tapRow = async (tenantId: string, code: string) =>
  (
    await rig.pg.query(
      'select website_id, visit, created_at, expires_at, code_hash from inbound.whatsapp_tap where tenant_id = $1 and code_hash = any($2::bytea[])',
      [tenantId, hashesOf(code)],
    )
  ).rows[0] as
    | {
        website_id: string;
        // biome-ignore lint/suspicious/noExplicitAny: the stored visit is read by path in the assertions
        visit: Record<string, any>;
        created_at: Date;
        expires_at: Date;
        code_hash: Buffer;
      }
    | undefined;
/** the clock moves, so every group of taps starts with all buckets full */
const quiet = () => rig.clock.advance(5 * MIN);

beforeAll(async () => {
  rig = await startJoinRig();
  A = await rig.tenant('Tap Route A', 'AE');
  B = await rig.tenant('Tap Route B', 'IN');
  // the SAME website domain in two businesses: the key, not the domain, says whose it is
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Tap Site A' });
  siteB = await rig.site(B, { origins: [ORIGIN_SHOP], name: 'Tap Site B' });
  siteB2 = await rig.site(B, { origins: [ORIGIN_B2], name: 'Tap Site B2' });
  // business B keeps its own URL name and ignores a click id and a standard name; business A has none of this
  await rig.t.db.withTenant(B.tenantId, async (tx) => {
    const c = trackingCtx(tx, rig.clock);
    await addUrlValue(c, { name: 'promo_code_b' });
    await setUrlValue(c, 'fbclid', { state: 'ignored' });
    await setUrlValue(c, 'utm_term', { state: 'ignored' });
  });
}, 120_000);
afterAll(async () => rig?.stop());

describe('a tap is kept once, for 7 days, under the business that owns the key', () => {
  it('stores the visit under the key owner with the platform clock, the code only as its hash, and answers 204 no-store', async () => {
    const code = newCode();
    const visit = rig.visit();
    const r = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code, visit });
    expect(r.status, r.body).toBe(204);
    expect(r.body).toBe('');
    expect(header(r, 'cache-control')).toBe('no-store');
    expect(header(r, 'set-cookie')).toBeUndefined();
    const row = await tapRow(A.tenantId, code);
    expect(row, 'the tap is stored under the business of the key').toBeDefined();
    expect(row?.website_id).toBe(siteA.id);
    expect(row?.created_at).toEqual(rig.clock.now());
    expect(row?.expires_at.getTime(), 'kept 7 days').toBe(rig.clock.now().getTime() + 7 * DAY);
    expect(row?.code_hash).toHaveLength(32);
    expect(row?.visit.visitor_id).toBe(visit.visitor_id);
    expect(row?.visit.clicked_at).toBe(visit.clicked_at);
    expect(row?.visit.first?.values?.utm_source).toBe('google');
    expect(await tapRow(B.tenantId, code), 'B holds nothing of it').toBeUndefined();
    // the code itself is nowhere: not in a table, not in a log line (the visitor id is in the table, so the scan can see)
    expect(await scanTables(rig.pg, [code])).toEqual({});
    expect(Object.keys(await scanTables(rig.pg, [visit.visitor_id]))).toContain('inbound.whatsapp_tap');
    for (const needle of [code, visit.visitor_id, visit.click_ids.gclid, 'offer-'])
      expect(rig.logged.join('\n'), `a log line holds ${needle}`).not.toContain(needle);
  });

  it('a second tap with the same code does not replace the first; both answer alike, also with nothing worth keeping', async () => {
    quiet();
    const code = newCode();
    const first = rig.visit();
    const second = rig.visit();
    const r1 = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code, visit: first });
    const r2 = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code, visit: second });
    expect(r1.status).toBe(204);
    expect(stable(r2), 'a code that is already there answers like an accepted tap').toEqual(stable(r1));
    expect(
      (await tapRow(A.tenantId, code))?.visit.visitor_id,
      "nobody can replace another visitor's visit",
    ).toBe(first.visitor_id);
    // nothing worth keeping: an empty visit, an unknown key only, no visit at all
    const before = await tapsOf(rig.pg, A.tenantId);
    for (const visit of [{}, { nothing: 'here' }, null]) {
      const r = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, visit });
      expect(stable(r), JSON.stringify(visit)).toEqual(stable(r1));
    }
    expect(await tapsOf(rig.pg, A.tenantId), 'nothing was stored for them').toBe(before);
  });

  it('two taps with one code at the same moment: one row, the first one stays whole, both answer 204 (repeated)', async () => {
    for (let round = 0; round < 8; round++) {
      const code = newCode();
      const visits = [rig.visit(), rig.visit()];
      const answers = await Promise.all(
        visits.map((visit) => rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code, visit })),
      );
      expect(
        answers.map((a) => a.status),
        `round ${round}`,
      ).toEqual([204, 204]);
      const rows = await rig.pg.query(
        'select visit from inbound.whatsapp_tap where tenant_id = $1 and code_hash = any($2::bytea[])',
        [A.tenantId, hashesOf(code)],
      );
      expect(rows.rowCount, `round ${round}`).toBe(1);
      expect(
        visits.map((v) => v.visitor_id),
        `round ${round}: the stored visit is one of them, whole`,
      ).toContain(rows.rows[0].visit.visitor_id);
    }
  });
});

describe('only what the business keeps is stored', () => {
  it('an unkept URL name, an ignored click id and an ignored standard name are not stored; the business that keeps them stores them', async () => {
    quiet();
    const visit = rig.visit({
      first: {
        at: new Date(rig.clock.now().getTime() - DAY).toISOString(),
        page: 'https://shop.example.com/offer',
        values: {
          utm_source: 'google',
          utm_term: 'crown',
          promo_code_b: 'SPRING26',
          zz_unkept_name: 'secret-zz',
        },
      },
      click_ids: { gclid: 'GclidKeptByBoth', fbclid: 'FbclidIgnoredByB' },
    });
    const codeA = newCode();
    const codeB = newCode();
    expect((await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code: codeA, visit })).status).toBe(204);
    expect((await rig.tap(siteB.publicKey, { origin: ORIGIN_SHOP, code: codeB, visit })).status).toBe(204);
    const a = (await tapRow(A.tenantId, codeA))?.visit;
    const b = (await tapRow(B.tenantId, codeB))?.visit;
    expect(a, 'A stored its tap (the control)').toBeDefined();
    expect(b, 'B stored its tap').toBeDefined();
    // A keeps the standard names and click ids, and has no name of its own
    expect(a?.first.values).toMatchObject({ utm_source: 'google', utm_term: 'crown' });
    expect(a?.first.values).not.toHaveProperty('promo_code_b');
    expect(a?.click_ids).toMatchObject({ gclid: 'GclidKeptByBoth', fbclid: 'FbclidIgnoredByB' });
    // B keeps its own name, ignores utm_term and fbclid; a name nobody kept is in neither
    expect(b?.first.values).toMatchObject({ utm_source: 'google', promo_code_b: 'SPRING26' });
    expect(b?.first.values).not.toHaveProperty('utm_term');
    expect(b?.click_ids).toEqual({ gclid: 'GclidKeptByBoth' });
    for (const stored of [a, b]) {
      expect(JSON.stringify(stored)).not.toContain('zz_unkept_name');
      expect(JSON.stringify(stored)).not.toContain('secret-zz');
    }
  });
});

describe('isolation: the key says whose tap it is, and every refusal is the one 404', () => {
  it("the tenant comes from the key, never from the body: another business's ids in the body change nothing", async () => {
    quiet();
    const code = newCode();
    const beforeB = await tapsOf(rig.pg, B.tenantId);
    const r = await rig.tap(siteA.publicKey, {
      origin: ORIGIN_SHOP,
      code,
      extra: { tenant_id: B.tenantId, website_id: siteB.id, tenantId: B.tenantId, key: siteB.publicKey },
    });
    expect(r.status).toBe(204);
    expect((await tapRow(A.tenantId, code))?.website_id).toBe(siteA.id);
    expect(await tapRow(B.tenantId, code), 'not under B').toBeUndefined();
    expect(await tapsOf(rig.pg, B.tenantId)).toBe(beforeB);
    // B's own key, from the same domain, stores under B (and not under A): B can write its own, so nothing passed by seeing nothing
    const codeB = newCode();
    expect((await rig.tap(siteB.publicKey, { origin: ORIGIN_SHOP, code: codeB })).status).toBe(204);
    expect((await tapRow(B.tenantId, codeB))?.website_id).toBe(siteB.id);
    expect(await tapRow(A.tenantId, codeB)).toBeUndefined();
  });

  async function expectOne404(
    r: Awaited<ReturnType<JoinRig['tap']>>,
    name: string,
    stored: () => Promise<number>,
    before: number,
  ) {
    const reference = await rig.tap(unknownKey(), { origin: ORIGIN_SHOP });
    expect(reference.status, 'the reference is a 404').toBe(404);
    expect(JSON.parse(reference.body).code).toBe('not_found');
    expect(stable(r), name).toEqual(stable(reference));
    expect(corsHeaders(r), `${name}: no CORS headers`).toEqual([]);
    expect(header(r, 'cache-control'), name).toBe('no-store');
    for (const secret of [
      A.tenantId,
      B.tenantId,
      siteA.id,
      siteB.id,
      siteA.publicKey,
      siteB.publicKey,
      siteB2.publicKey,
    ])
      expect(r.body, name).not.toContain(secret);
    expect(await stored(), `${name}: nothing was stored`).toBe(before);
  }
  const all = () => tapsOf(rig.pg, A.tenantId).then(async (a) => a + (await tapsOf(rig.pg, B.tenantId)));

  it("another business's key from an origin it does not allow, a missing origin, near-miss origins and a broken body all answer one 404 (never a 400); the key from its own origin stores", async () => {
    quiet();
    const before = await all();
    await expectOne404(
      await rig.tap(siteB2.publicKey, { origin: ORIGIN_SHOP }),
      "B2's key from the shop's origin",
      all,
      before,
    );
    await expectOne404(
      await rig.tap(siteA.publicKey, { origin: ORIGIN_B2 }),
      "A's key from B2's origin",
      all,
      before,
    );
    await expectOne404(await rig.tap(siteA.publicKey), 'no Origin', all, before);
    for (const [name, origin] of [
      ['another site', 'https://evil.example.invalid'],
      ['a trailing slash', `${ORIGIN_SHOP}/`],
      ['http instead of https', 'http://shop.example.com'],
      ['another port', 'https://shop.example.com:8443'],
      ['a prefix subdomain', 'https://evil.shop.example.com'],
      ['the string null', 'null'],
    ] as const)
      await expectOne404(await rig.tap(siteA.publicKey, { origin }), name, all, before);
    // the refusal comes before the body is read: a broken body or a bad code from a wrong origin is the same 404
    await expectOne404(
      await rig.tap(siteA.publicKey, { origin: ORIGIN_B2, raw: '{not json' }),
      'broken body, wrong origin',
      all,
      before,
    );
    await expectOne404(
      await rig.tap(unknownKey(), { origin: ORIGIN_SHOP, code: 'nope' }),
      'bad code, unknown key',
      all,
      before,
    );
    // controls: the same keys from their own origins store (the refusals above were not "everything is a 404")
    expect((await rig.tap(siteB2.publicKey, { origin: ORIGIN_B2 })).status).toBe(204);
    expect((await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
    expect(await all()).toBe(before + 2);
  });

  it('a malformed key, another letter case of a real key and an unknown key answer alike', async () => {
    const before = await all();
    const swapped = [...siteA.publicKey]
      .map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
      .join('');
    expect(swapped, 'the key has both cases, so the swap is another key').not.toBe(siteA.publicKey);
    for (const key of ['short', 'x'.repeat(200), '../etc/passwd', `${siteA.publicKey}%00`, swapped])
      await expectOne404(await rig.tap(key, { origin: ORIGIN_SHOP }), key.slice(0, 12), all, before);
    // control: the real key from its own origin stores, so the 404s above are the keys
    expect((await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
  });

  it('a paused website answers like an unknown key and stores nothing; switched on again it stores (the status, not luck)', async () => {
    quiet();
    const site = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Paused Tap Site' });
    const set = (status: 'active' | 'paused') =>
      rig.t.db.withTenant(A.tenantId, (tx) =>
        updateWebsite(trackingCtx(tx, rig.clock) as never, site.id, {
          name: site.name,
          allowedOrigins: [ORIGIN_SHOP],
          status,
        }),
      );
    const n = () => tapsOf(rig.pg, A.tenantId, site.id);
    expect((await rig.tap(site.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
    expect(await n()).toBe(1);
    await set('paused');
    await expectOne404(await rig.tap(site.publicKey, { origin: ORIGIN_SHOP }), 'paused', n, 1);
    await set('active');
    expect((await rig.tap(site.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
    expect(await n()).toBe(2);
  });

  it('a key that two unrelated businesses hold is unclear, so unknown, from either origin, and stores nothing', async () => {
    quiet();
    const shared = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Shared Key Tap Site' });
    await rig.pg.query(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, created_at, updated_at)
       values ($1, $2, 'Copy', $3, array['https://copy.example.com'], now(), now())`,
      [B.tenantId, uuidv7(), shared.publicKey],
    );
    const before = await all();
    await expectOne404(await rig.tap(shared.publicKey, { origin: ORIGIN_SHOP }), 'A origin', all, before);
    await expectOne404(
      await rig.tap(shared.publicKey, { origin: 'https://copy.example.com' }),
      'copy origin',
      all,
      before,
    );
    expect((await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
  });

  /** the website's row in a second business, as a move leaves it (the same marks as test/tracking-public-route.test.ts) */
  async function moved(opts: { opened: boolean }) {
    const from = await rig.tenant(`Move From ${uuidv7().slice(-6)}`);
    const to = await rig.tenant(`Move To ${uuidv7().slice(-6)}`);
    const old = await rig.site(from, { origins: [ORIGIN_SHOP], name: 'Moved Tap Site' });
    await rig.pg.query(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, consent_mode, created_at, updated_at)
       select $1, id, name, public_key, allowed_origins, 'wait', created_at, updated_at from inbound.website where id = $2 and tenant_id = $3`,
      [to.tenantId, old.id, from.tenantId],
    );
    await rig.pg.query('set session_replication_role = replica');
    await rig.pg.query(
      'update platform.tenant set moved_out_at = now(), moved_to = $2, moved_target_changes = 1 where id = $1',
      [from.tenantId, to.tenantId],
    );
    await rig.pg.query(
      'update platform.tenant set move_source = $2, move_loaded_at = now(), mode_changes = $3 where id = $1',
      [to.tenantId, from.tenantId, opts.opened ? 2 : 1],
    );
    await rig.pg.query('set session_replication_role = origin');
    return { from, to, key: old.publicKey };
  }

  it('after a move only the business that was opened stores the tap; the old business never does; before the opening neither', async () => {
    quiet();
    const m = await moved({ opened: true });
    const code = newCode();
    expect((await rig.tap(m.key, { origin: ORIGIN_SHOP, code })).status).toBe(204);
    expect(await tapRow(m.to.tenantId, code), 'the new business holds it').toBeDefined();
    expect(await tapRow(m.from.tenantId, code), 'the old business never').toBeUndefined();
    const n = await moved({ opened: false });
    const before = (await tapsOf(rig.pg, n.from.tenantId)) + (await tapsOf(rig.pg, n.to.tenantId));
    const r = await rig.tap(n.key, { origin: ORIGIN_SHOP });
    expect(stable(r)).toEqual(stable(await rig.tap(unknownKey(), { origin: ORIGIN_SHOP })));
    expect((await tapsOf(rig.pg, n.from.tenantId)) + (await tapsOf(rig.pg, n.to.tenantId))).toBe(before);
  });
});

describe('a body that is wrong or too large', () => {
  it('a broken body, a code of the wrong shape or no code is a 400 after the key was accepted; nothing is stored; a good one stores (control)', async () => {
    quiet();
    const before = await tapsOf(rig.pg, A.tenantId);
    const cases: [string, string][] = [
      ['not JSON', '{not json'],
      ['an array', '[1,2,3]'],
      ['a string', '"hello"'],
      ['no code', JSON.stringify({ visit: rig.visit() })],
      ['a number as code', JSON.stringify({ code: 12345, visit: rig.visit() })],
      ['a code that is too short', JSON.stringify({ code: 'ABC', visit: rig.visit() })],
      ['letters the alphabet does not have', JSON.stringify({ code: 'IIIII-LLLLL', visit: rig.visit() })],
      ['a code with a space', JSON.stringify({ code: 'K7M2Q 9XWRT', visit: rig.visit() })],
      ['an empty body', ''],
    ];
    for (const [name, raw] of cases) {
      const r = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, raw });
      expect(r.status, `${name}: ${r.body}`).toBe(400);
    }
    expect(await tapsOf(rig.pg, A.tenantId), 'nothing was stored').toBe(before);
    expect((await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP })).status).toBe(204);
    expect(await tapsOf(rig.pg, A.tenantId)).toBe(before + 1);
  });

  it('a body over 16 KiB is refused whole and stores nothing', async () => {
    quiet();
    const before = await tapsOf(rig.pg, A.tenantId);
    const raw = JSON.stringify({
      code: newCode(),
      visit: { visitor_id: 'v_big' },
      pad: 'x'.repeat(20 * 1024),
    });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(16 * 1024);
    const r = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, raw });
    expect([400, 413], `status ${r.status}`).toContain(r.status);
    expect(await tapsOf(rig.pg, A.tenantId)).toBe(before);
  });

  it('a visit over 8 KiB is no visit at all (the answer is still 204, nothing is stored); one a little under is stored', async () => {
    quiet();
    const fat = (names: string[], size: number) =>
      Object.fromEntries(names.map((n) => [n, 'v'.repeat(size)]));
    const NINE = [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'utm_id',
      'utm_source_platform',
      'utm_creative_format',
      'utm_marketing_tactic',
    ];
    const at = new Date(rig.clock.now().getTime() - DAY).toISOString();
    const huge = {
      visitor_id: 'v_huge',
      first: { at, values: fat(NINE, 500) },
      latest: { at, values: fat(NINE, 500) },
    };
    const fits = {
      visitor_id: 'v_fits',
      first: { at, values: fat(NINE, 500) },
      latest: { at, values: fat(NINE.slice(0, 3), 500) },
    };
    expect(Buffer.byteLength(JSON.stringify(huge))).toBeGreaterThan(8 * 1024);
    expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThan(16 * 1024);
    expect(Buffer.byteLength(JSON.stringify(fits))).toBeLessThan(8 * 1024);
    const before = await tapsOf(rig.pg, A.tenantId);
    const okCode = newCode();
    const ok = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, code: okCode, visit: fits });
    const big = await rig.tap(siteA.publicKey, { origin: ORIGIN_SHOP, visit: huge });
    expect(ok.status).toBe(204);
    expect(stable(big), 'the visit that is too large answers like an accepted one').toEqual(stable(ok));
    expect(await tapsOf(rig.pg, A.tenantId), 'only the visit that fits was stored').toBe(before + 1);
    expect(await tapRow(A.tenantId, okCode)).toBeDefined();
  });
});

describe('the limits of the route', () => {
  const ipOf = (n: number) => `198.51.${(n >> 8) & 255}.${n & 255}`;

  it('a flood from one source gets 429 with Retry-After after a few; another source goes on, and the source is free again a minute later', async () => {
    quiet();
    const site = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Flood Tap Site' });
    const other = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Quiet Tap Site' });
    const flood = '203.0.113.7';
    const statuses: number[] = [];
    let limited: Awaited<ReturnType<JoinRig['tap']>> | undefined;
    for (let i = 0; i < 30; i++) {
      const r = await rig.tap(site.publicKey, { origin: ORIGIN_SHOP, ip: flood });
      statuses.push(r.status);
      if (r.status === 429) limited ??= r;
    }
    expect(new Set(statuses)).toEqual(new Set([204, 429]));
    expect(
      statuses.filter((s) => s === 204).length,
      'a limit of the plan: 20 a minute per source and website',
    ).toBeLessThanOrEqual(20);
    expect(statuses.filter((s) => s === 204).length).toBeGreaterThan(0);
    expect(header(limited as never, 'retry-after')).toBeDefined();
    expect(JSON.parse((limited as { body: string }).body).code).toBe('rate_limited');
    // only the accepted ones were stored: a 429 stores nothing
    expect(await tapsOf(rig.pg, A.tenantId, site.id)).toBe(statuses.filter((s) => s === 204).length);
    // another source on THIS website is not held; the flooding source on another website has the bucket of that website
    expect((await rig.tap(other.publicKey, { origin: ORIGIN_SHOP, ip: '203.0.113.50' })).status).toBe(204);
    expect((await rig.tap(site.publicKey, { origin: ORIGIN_SHOP, ip: '203.0.113.99' })).status).toBe(204);
    // and the source is free again when the minute has passed
    rig.clock.advance(2 * MIN);
    expect((await rig.tap(site.publicKey, { origin: ORIGIN_SHOP, ip: flood })).status).toBe(204);
  });

  it('600 stored taps a minute for one website: above it nothing is stored and the answer is still 204; later it stores again', async () => {
    quiet();
    const site = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Busy Tap Site' });
    const quietSite = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Calm Tap Site' });
    const total = 660;
    const statuses: number[] = [];
    for (let i = 0; i < total; i += 60) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(60, total - i) }, (_, k) =>
          rig.tap(site.publicKey, {
            origin: ORIGIN_SHOP,
            ip: ipOf(1000 + i + k),
            visit: { visitor_id: `v_busy_${i + k}` },
          }),
        ),
      );
      for (const r of batch) statuses.push(r.status);
    }
    expect(
      new Set(statuses),
      'no refusal: a flood of sources must not show the business that it was limited',
    ).toEqual(new Set([204]));
    const stored = await tapsOf(rig.pg, A.tenantId, site.id);
    expect(stored, 'at most 600 a minute').toBeLessThanOrEqual(600);
    expect(stored, 'the limit is reached, not far below it').toBeGreaterThanOrEqual(500);
    // another website of the same business has its own count
    expect((await rig.tap(quietSite.publicKey, { origin: ORIGIN_SHOP, ip: ipOf(5000) })).status).toBe(204);
    expect(await tapsOf(rig.pg, A.tenantId, quietSite.id)).toBe(1);
    // a minute later the website stores again
    rig.clock.advance(2 * MIN);
    expect((await rig.tap(site.publicKey, { origin: ORIGIN_SHOP, ip: ipOf(6000) })).status).toBe(204);
    expect(await tapsOf(rig.pg, A.tenantId, site.id)).toBe(stored + 1);
  }, 120_000);

  it('a website with 20,000 unused codes stores no more and still answers 204; another website of the business stores; room again, it stores', async () => {
    quiet();
    const full = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Full Tap Site' });
    const other = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Room Tap Site' });
    const now = rig.clock.now();
    await rig.pg.query(
      `insert into inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
       select $1, sha256(convert_to('planted-' || g::text, 'UTF8')), $2, '{"visitor_id":"v_planted"}'::jsonb, $3, $4
         from generate_series(1, 20500) g`,
      [A.tenantId, full.id, now, new Date(now.getTime() + 7 * DAY)],
    );
    expect(await tapsOf(rig.pg, A.tenantId, full.id)).toBe(20_500);
    const code = newCode();
    const r = await rig.tap(full.publicKey, { origin: ORIGIN_SHOP, code, ip: ipOf(7001) });
    expect(r.status, 'the answer does not tell the visitor that the store is full').toBe(204);
    expect(await tapRow(A.tenantId, code), 'nothing new is stored').toBeUndefined();
    expect(await tapsOf(rig.pg, A.tenantId, full.id)).toBe(20_500);
    const codeOther = newCode();
    expect(
      (await rig.tap(other.publicKey, { origin: ORIGIN_SHOP, code: codeOther, ip: ipOf(7002) })).status,
    ).toBe(204);
    expect(await tapRow(A.tenantId, codeOther), 'the other website is not affected').toBeDefined();
    // room again (the count is kept for 60 seconds in the process: wait it out on the platform clock)
    await rig.pg.query('delete from inbound.whatsapp_tap where tenant_id = $1 and website_id = $2', [
      A.tenantId,
      full.id,
    ]);
    rig.clock.advance(2 * MIN);
    const again = newCode();
    expect((await rig.tap(full.publicKey, { origin: ORIGIN_SHOP, code: again, ip: ipOf(7003) })).status).toBe(
      204,
    );
    expect(await tapRow(A.tenantId, again), 'it was the cap that held it back').toBeDefined();
  }, 120_000);
});

describe('the contract', () => {
  it('api/openapi.yaml documents the route: POST, text/plain body, 204 and the same 404 as the settings route, and no new Problem code', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
      // biome-ignore lint/suspicious/noExplicitAny: the contract is read by path
      paths: Record<string, Record<string, any>>;
    };
    const path = spec.paths['/v1/public/websites/{key}/whatsapp-taps'];
    expect(path, 'the new path is in the contract').toBeDefined();
    const post = path?.post;
    expect(post, 'POST').toBeDefined();
    expect(Object.keys(post.requestBody.content)).toEqual(['text/plain']);
    expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(['204', '400', '404', '429']));
    expect(
      post.security === undefined || (Array.isArray(post.security) && post.security.length === 0),
      'public: no token',
    ).toBe(true);
    const settings = spec.paths['/v1/public/websites/{key}/tracking']?.get;
    expect(JSON.stringify(post.responses['404'])).toBe(JSON.stringify(settings.responses['404']));
  });
});
