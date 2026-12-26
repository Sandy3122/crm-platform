// M16-13a part 2, Connect checks the token with Meta before anything is stored (outline point 3), the warning `test_dataset_is_live`
// (point 4), through the real routes (PUT /v1/ad-results/connections/meta/:purpose, GET /v1/ad-results/platforms), the API composed as
// production composes it, and the fake of Meta. Nothing here reaches the network: the router (support/ad-meta-product.ts) answers
// Meta's host from the fake and a stray is a failure.
//   * `connected`: stored and active, health ok, no code, no warning; ONE request to Meta, with the token in the Authorization header
//     and never in the address; no database transaction open at that moment
//   * `token_refused` (190 and 102): 400 `token` / `refused_by_meta`, no row, nothing in the secret store, the token not echoed
//   * any other answer (an error, a lost answer): stored and active, health ok with the code `not_checked`, the warning, the token kept
//   * a caller without the right, without a fresh second factor, with a bad body or a stale version makes no request to Meta
//   * WhatsApp: a refusal still stops it; anything else is stored as not checked
//   * the same dataset typed for test and results warns (on Connect, on both orders, and on the platform), never blocks; two
//     datasets do not; another business's dataset does not
// Not covered: the first accepted result clearing `not_checked` (the sender's own test), the words of the warnings.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { productionMeta } from './support/ad-meta-product.ts';
import {
  connectionRows,
  datasetId,
  letters,
  PATHS,
  platformEntry,
  problems,
  type Rig,
  type Side,
  setMode,
  startRig,
  warningCodes,
} from './support/ad-result-routes-rig.ts';
import { errorReply, type MetaFake } from './support/meta-events-fake.ts';

let r: Rig;
let meta: ReturnType<typeof productionMeta>;
let fake: MetaFake;
/** transactions open on the database at the moment a request reaches Meta */
const openAtRequest: number[] = [];
beforeAll(async () => {
  r = await startRig({ production: true });
  meta = productionMeta(r.clock, async () => {
    const q = await r.root.query(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()
          and xact_start is not null`,
    );
    openAtRequest.push(Number(q.rows[0].n));
  });
}, 180_000);
afterAll(async () => {
  meta?.end();
  await r?.stop();
});
beforeEach(() => {
  openAtRequest.length = 0;
  fake = meta.begin();
});
afterEach(() => {
  fake.assertClean();
  meta.end();
});

const token = () => `tok${letters(30)}`;
const business = async (label: string): Promise<Side> => {
  const s = await r.side(label);
  await setMode(r, s, 'test');
  return s;
};
/** the PUT runs as production runs it (NODE_ENV `production`: Meta's host is allowed, and answered by the fake) */
const put = (s: Side, purpose: string, body: object, cookie = s.admin, etag?: string) =>
  meta.during(() =>
    r.call(cookie, 'PUT', `${PATHS.connections}/meta/${purpose}`, { body, ...(etag ? { etag } : {}) }),
  );
const stored = (s: Side) => connectionRows(r, s);
const meCalls = () => fake.calls;

describe('Connect asks Meta once, before anything is stored', () => {
  it('connected: one request, the token in the Authorization header only, no transaction open, then stored, active, health ok with no code', async () => {
    const s = await business('connected');
    const tok = token();
    const dataset = datasetId();
    const puts = r.store.calls.putAt;
    const x = await put(s, 'test', { account_id: dataset, token: tok });
    expect(x.status, x.text).toBe(200);
    expect(x.json).toMatchObject({ status: 'active', health: 'ok', health_code: null, token_set: true });
    expect(warningCodes(x.json)).not.toContain('token_not_checked');
    expect(meCalls()).toHaveLength(1);
    const call = meCalls()[0];
    expect(call?.method).toBe('GET');
    expect(call?.url).toContain(`/${dataset}`);
    expect(call?.url, 'never in an address').not.toContain(tok);
    expect(call?.headers.authorization).toBe(`Bearer ${tok}`);
    expect(openAtRequest, 'no database transaction was open while Meta was asked').toEqual([0]);
    expect(r.store.calls.putAt, 'the token is kept once, after the check').toBe(puts + 1);
    expect(JSON.stringify(x.json)).not.toContain(tok);
  });

  it.each([
    [190, undefined],
    [190, 463],
    [102, undefined],
  ])(
    'token_refused (code %s, subcode %s): 400 on the field `token`, no row, nothing stored, the token not echoed',
    async (code, sub) => {
      const s = await business('refused');
      fake.will(errorReply(400, code, sub));
      const tok = token();
      const puts = r.store.calls.putAt;
      const refs = new Set(r.store.live);
      const x = await put(s, 'test', { account_id: datasetId(), token: tok });
      expect(x.status, x.text).toBe(400);
      expect(problems(x.json)).toEqual(['token:refused_by_meta']);
      expect(await stored(s), 'no connection row, not even a pending one').toEqual([]);
      expect(r.store.calls.putAt, 'no token was kept').toBe(puts);
      expect(
        [...r.store.live].filter((ref) => !refs.has(ref)),
        'no secret was left',
      ).toEqual([]);
      expect(x.text).not.toContain(tok);
      expect(x.text, 'Meta’s own words are never repeated').not.toMatch(/MetaPlanted/);
      // the same person, a good token: it works (the refusal above was about the token)
      const ok = await put(s, 'test', { account_id: datasetId(), token: token() });
      expect(ok.status, ok.text).toBe(200);
    },
  );

  it.each([
    ['a server error', errorReply(500)],
    ['a lost answer', { kind: 'drop' } as const],
    ['an unreadable request answer', errorReply(400, 100)],
  ])(
    '%s: saved and active, health ok with `not_checked`, the warning, the token kept',
    async (_name, reply) => {
      const s = await business('unchecked');
      fake.will(reply);
      const tok = token();
      const puts = r.store.calls.putAt;
      const x = await put(s, 'test', { account_id: datasetId(), token: tok });
      expect(x.status, x.text).toBe(200);
      expect(x.json).toMatchObject({
        status: 'active',
        health: 'ok',
        health_code: 'not_checked',
        token_set: true,
      });
      expect(warningCodes(x.json)).toContain('token_not_checked');
      expect(r.store.calls.putAt).toBe(puts + 1);
      const rows = await stored(s);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'active', health: 'ok', health_code: 'not_checked' });
      expect(JSON.stringify(x.json)).not.toContain(tok);
    },
  );

  it('WhatsApp: a refused token stops it; any other answer saves it as not checked', async () => {
    const s = await business('whatsapp');
    fake.will(errorReply(400, 190));
    const refused = await put(s, 'whatsapp', {
      account_id: datasetId(),
      wa_account_id: datasetId(),
      token: token(),
    });
    expect(refused.status, refused.text).toBe(400);
    expect(problems(refused.json)).toEqual(['token:refused_by_meta']);
    expect(await stored(s)).toEqual([]);
    fake.will(errorReply(500));
    const unchecked = await put(s, 'whatsapp', {
      account_id: datasetId(),
      wa_account_id: datasetId(),
      token: token(),
    });
    expect(unchecked.status, unchecked.text).toBe(200);
    expect(unchecked.json).toMatchObject({ status: 'active', health: 'ok', health_code: 'not_checked' });
    expect(warningCodes(unchecked.json)).toContain('token_not_checked');
  });

  it('WhatsApp: even when Meta answers that the token reads the dataset, it is saved as not checked (that kind of token was never proved)', async () => {
    const s = await business('whatsapp connected');
    const x = await put(s, 'whatsapp', {
      account_id: datasetId(),
      wa_account_id: datasetId(),
      token: token(),
    });
    expect(x.status, x.text).toBe(200);
    expect(meCalls()).toHaveLength(1);
    expect(x.json).toMatchObject({ status: 'active', health: 'ok', health_code: 'not_checked' });
    expect(warningCodes(x.json)).toContain('token_not_checked');
  });

  it('a Swap is checked the same way: a refused new token leaves the working connection and its token as they were', async () => {
    const s = await business('swap');
    const first = await put(s, 'test', { account_id: datasetId(), token: token() });
    expect(first.status, first.text).toBe(200);
    const before = await stored(s);
    const refs = new Set(r.store.live);
    const puts = r.store.calls.putAt;
    fake.will(errorReply(400, 190));
    const swap = await put(
      s,
      'test',
      { account_id: datasetId(), token: token() },
      s.admin,
      first.headers.get('etag') ?? undefined,
    );
    expect(swap.status, swap.text).toBe(400);
    expect(problems(swap.json)).toEqual(['token:refused_by_meta']);
    expect(await stored(s), 'the connection people use is untouched').toEqual(before);
    expect(r.store.calls.putAt).toBe(puts);
    expect(new Set(r.store.live)).toEqual(refs);
  });
});

describe('nobody makes us call Meta without the right to connect', () => {
  it('no right, no fresh second factor, a bad body and a stale version: no request to Meta, nothing stored', async () => {
    const s = await business('no-call');
    const viewer = await s.as(['ad_results.view']);
    const stale = await s.as(['ad_results.manage'], { fresh: false });
    const good = { account_id: datasetId(), token: token() };
    const refs = new Set(r.store.live);
    const cases: [string, Awaited<ReturnType<typeof put>>][] = [
      ['a person without the right', await put(s, 'test', good, viewer.cookie)],
      ['no fresh second factor', await put(s, 'test', good, stale.cookie)],
      ['a bad dataset id', await put(s, 'test', { account_id: 'not a number', token: token() })],
      ['no token', await put(s, 'test', { account_id: datasetId() })],
    ];
    for (const [what, x] of cases) {
      expect(x.status, what).toBeGreaterThanOrEqual(400);
      expect(x.status, what).toBeLessThan(500);
    }
    // a stale version on a connection that exists
    const made = await put(s, 'test', { account_id: datasetId(), token: token() });
    expect(made.status, made.text).toBe(200);
    const before = meCalls().length;
    const old = await put(s, 'test', { account_id: datasetId(), token: token() }, s.admin, '"0"');
    expect(old.status, old.text).toBeGreaterThanOrEqual(400);
    expect(meCalls().length, 'a stale version asks nobody').toBe(before);
    expect(meCalls(), 'only the one good Connect reached Meta').toHaveLength(1);
    expect([...r.store.live].filter((ref) => !refs.has(ref))).toHaveLength(1);
  });
});

describe('the same dataset for test and for results warns, and never blocks', () => {
  it('on Connect in both orders, and on the platform; two datasets do not; another business’s dataset does not', async () => {
    const same = datasetId();
    const a = await business('same-1');
    expect((await put(a, 'results', { account_id: same, token: token() })).status).toBe(200);
    const testSame = await put(a, 'test', { account_id: same, token: token() });
    expect(testSame.status, 'a warning, not a block').toBe(200);
    expect(warningCodes(testSame.json)).toContain('test_dataset_is_live');
    expect(warningCodes(await platformEntry(r, a.admin))).toContain('test_dataset_is_live');

    const b = await business('same-2');
    expect(
      (await put(b, 'test', { account_id: same, token: token() })).status,
      'another business, the same number',
    ).toBe(200);
    expect(
      warningCodes((await put(b, 'test', { account_id: datasetId(), token: token() })).json),
      'two different datasets',
    ).not.toContain('test_dataset_is_live');
    const live = await put(b, 'results', { account_id: datasetId(), token: token() });
    expect(warningCodes(live.json)).not.toContain('test_dataset_is_live');
    expect(warningCodes(await platformEntry(r, b.admin))).not.toContain('test_dataset_is_live');

    // the other order: test first, results second with the same number
    const c = await business('same-3');
    const dataset = datasetId();
    const testOfC = await put(c, 'test', { account_id: dataset, token: token() });
    expect(testOfC.status, testOfC.text).toBe(200);
    const resultsSame = await put(c, 'results', { account_id: dataset, token: token() });
    expect(resultsSame.status).toBe(200);
    expect(warningCodes(resultsSame.json)).toContain('test_dataset_is_live');
    expect(warningCodes(await platformEntry(r, c.admin))).toContain('test_dataset_is_live');

    // a business's own datasets are the only ones that count: the first business still has its own warning
    expect(warningCodes(await platformEntry(r, a.admin))).toContain('test_dataset_is_live');
    // and the warning goes when the test connection moves to another dataset (a Swap at its version)
    const moved = await put(
      c,
      'test',
      { account_id: datasetId(), token: token() },
      c.admin,
      testOfC.headers.get('etag') ?? undefined,
    );
    expect(moved.status, moved.text).toBe(200);
    expect(warningCodes(await platformEntry(r, c.admin))).not.toContain('test_dataset_is_live');
  });
});
