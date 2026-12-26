// M16-14a part 2: the Google sign-in routes and the Google connection, through the real API (POST /v1/ad-results/connections/google/sign-in
// and GET /oauth/google/callback), the product's own Google client and a local fake of Google's token endpoint (support/ad-google-product.ts).
// Written from the outline (.local/m16-plans/m16-14a2-outline.md) and the criteria of TASKS-M16 (M16-14a), not from the code.
//   * a state is used once (two answers at the same moment, repeated: one wins and Google is asked once), lives 10 minutes, and belongs to
//     the session and the business that started it; a forged, used, expired, other-session, other-business or missing-verifier answer
//     connects nothing and all end in the SAME redirect, with the same headers
//   * a refused code, a missing scope or a missing refresh token keeps nothing: no secret, no half connection; trying again works
//   * no right, no fresh second factor, a bad number: nothing starts; no Google client: a warning and a refusal, nothing breaks
//   * a suspended or maintained business connects nothing and Google is not asked
//   * the code, the state, the verifier and both tokens are in no log, table (outside the secret store), answer header or address; Google's
//     revoke is never called
//   * a Swap to other account numbers ends the rows being checked as `unknown` and removes the old token; the same numbers keep them
//   * the table's own rules: ten minutes from the platform clock (far from today), at most five open sign-ins
// Not covered: the real Google, a person's right taken away between the start and the return, a business moving (restore), the card's words.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '../src/platform/http/auth.ts';
import { plantFault } from './support/ad-connection-rig.ts';
import { type GoogleWorld, googleWorld } from './support/ad-google-product.ts';
import { insertResult, lead } from './support/ad-result.ts';
import {
  brokenStorage,
  cleanUp,
  connectionRows,
  HOUR,
  MANAGE,
  PATHS,
  platformEntry,
  problems,
  type Rig,
  type Side,
  startRig,
  VIEW,
  warningCodes,
} from './support/ad-result-routes-rig.ts';
import { makeSession } from './support/api.ts';
import { watchOutput } from './support/meta-events-fake.ts';
import { makeCookieSecondFactorFresh } from './support/second-factor.ts';

const PKCE = '__Host-crm_google_pkce';
const MINUTE = 60_000;
let g: GoogleWorld;
let r: Rig;
beforeAll(async () => {
  g = await googleWorld(); // before the API: its client takes this `fetch`
  r = await startRig({ google: true });
}, 180_000);
afterAll(async () => {
  expect(
    g?.fake.requests.filter((q) => q.path === '/revoke'),
    'a revoke would end every business’s access',
  ).toEqual([]);
  expect(g?.strays, 'nothing but the fake and this machine was asked').toEqual([]);
  await r?.stop();
  await g?.stop();
});

const acct = (): string => String(1_000_000_000 + Math.floor(Math.random() * 8_000_000_000));
const business = (label: string): Promise<Side> => r.side(label);

interface Started {
  status: number;
  json: { address?: string } & Record<string, unknown>;
  text: string;
  address: string;
  verifier: string | undefined;
  accountId: string;
  headers: Headers;
}
async function start(
  s: Side,
  o: { cookie?: string; body?: Record<string, unknown>; etag?: string } = {},
): Promise<Started> {
  const accountId = acct();
  const x = await r.call(o.cookie ?? s.admin, 'POST', `${PATHS.connections}/google/sign-in`, {
    body: o.body ?? { account_id: accountId },
    ...(o.etag ? { etag: o.etag } : {}),
  });
  const verifier = new RegExp(`${PKCE}=([^;,\\s]+)`).exec(x.headers.get('set-cookie') ?? '')?.[1];
  return {
    status: x.status,
    json: x.json ?? {},
    text: x.text,
    address: String(x.json?.address ?? ''),
    verifier,
    accountId: String(o.body?.account_id ?? accountId),
    headers: x.headers,
  };
}
interface Returned {
  status: number;
  location: string;
  cache: string | null;
  referrer: string | null;
  cookies: string;
  text: string;
}
async function back(
  cookie: string | undefined,
  q: { code?: string; state?: string; error?: string },
  verifier?: string,
  env: 'production' | 'test' | 'unset' = 'production',
): Promise<Returned> {
  const params = new URLSearchParams(
    Object.entries(q).filter(([, v]) => v !== undefined) as [string, string][],
  );
  const parts = [cookie ? `${SESSION_COOKIE}=${cookie}` : '', verifier ? `${PKCE}=${verifier}` : ''].filter(
    Boolean,
  );
  // the return runs as production runs it: only then may the product's client call Google (the router answers from the fake)
  const res = await g.during(env, () =>
    fetch(`${r.base}/oauth/google/callback?${params}`, {
      redirect: 'manual',
      ...(parts.length ? { headers: { cookie: parts.join('; ') } } : {}),
    }),
  );
  return {
    status: res.status,
    location: res.headers.get('location') ?? '',
    cache: res.headers.get('cache-control'),
    referrer: res.headers.get('referrer-policy'),
    cookies: res.headers.get('set-cookie') ?? '',
    text: await res.text(),
  };
}
/** what a person (and an attacker) can tell apart in an answer */
const shape = (x: Returned) => ({
  status: x.status,
  location: x.location,
  cache: x.cache,
  referrer: x.referrer,
  cleared: /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(x.cookies),
  body: x.text.length,
});
/** the version of the Google connection people see (the platform answer lists it), as an ETag */
const currentEtag = async (s: Side): Promise<string> => {
  const entry = await platformEntry(r, s.admin, 'google');
  const c = (entry.connections as { id: string; status: string; version: number }[]).find(
    (x) => x.status === 'active',
  );
  return `"${c?.version}"`;
};
const OUTCOME = (what: 'connected' | 'cancelled' | 'failed') => `/ads/connections?google=${what}`;

/** start, Google's consent, and the return: the whole of a good sign-in, in steps a test can interrupt */
async function signIn(s: Side, o: { cookie?: string; body?: Record<string, unknown>; etag?: string } = {}) {
  const a = await start(s, o);
  expect(a.status, a.text).toBe(200);
  const consent = await g.consent(a.address);
  return { ...a, ...consent };
}
const googleRows = async (s: Side) => (await connectionRows(r, s)).filter((c) => c.platform === 'google');
const active = async (s: Side) => (await googleRows(s)).filter((c) => c.status === 'active');
const putAts = () => r.store.calls.putAt;

describe('a good sign-in', () => {
  it('start, consent, return: connected once, the refresh token only in the secret store, one redirect with no code in it', async () => {
    const s = await business('good');
    const puts = putAts();
    const a = await signIn(s);
    expect(a.headers.get('cache-control')).toMatch(/no-store/);
    expect(a.verifier, 'the PKCE verifier travels in the short cookie only').toBeTruthy();
    expect(a.address, 'the address never holds the verifier').not.toContain(a.verifier ?? '?');
    const done = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    expect(done.status).toBe(303);
    expect(done.location).toBe(OUTCOME('connected'));
    expect(done.cache).toMatch(/no-store/);
    expect(done.referrer).toBe('no-referrer');
    expect(done.cookies, 'the PKCE cookie is cleared').toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    const rows = await active(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      platform: 'google',
      purpose: 'results',
      account_id: a.accountId,
      health: 'ok',
    });
    expect(putAts()).toBe(puts + 1);
    const refs = [...r.store.live].filter((ref) => ref === rows[0]?.secret_ref);
    expect(refs, 'the connection names its secret').toHaveLength(1);
    expect([...g.issued].some((t) => r.store.given.get(String(rows[0]?.secret_ref)) === t)).toBe(true);
    // no pending or half connection is left
    expect((await googleRows(s)).filter((c) => c.status === 'pending')).toEqual([]);
  });

  it('a person who cancels at Google gets `cancelled`, a state that is still good is not used up, and nothing is connected', async () => {
    const s = await business('cancel');
    const a = await signIn(s);
    const asked = g.tokenRequests();
    const x = await back(s.admin, { error: 'access_denied', state: a.state }, a.verifier);
    expect(x.status).toBe(303);
    expect(x.location).toBe(OUTCOME('cancelled'));
    expect(await active(s)).toEqual([]);
    expect(g.tokenRequests()).toBe(asked);
  });

  it('a state is good for 9 minutes 59 seconds and not for 10 minutes and one second', async () => {
    const s = await business('minutes');
    const early = await signIn(s);
    const late = await signIn(s);
    r.clock.advance(10 * MINUTE - 1_000 - 0);
    const ok = await back(s.admin, { code: early.code, state: early.state }, early.verifier);
    expect(ok.location, 'just inside the ten minutes').toBe(OUTCOME('connected'));
    r.clock.advance(2_000);
    const asked = g.tokenRequests();
    const gone = await back(s.admin, { code: late.code, state: late.state }, late.verifier);
    expect(gone.location, 'just outside').toBe(OUTCOME('failed'));
    expect(g.tokenRequests(), 'Google is not asked for an expired state').toBe(asked);
  });
});

describe('outside production nothing leaves for Google, even with a client configured', () => {
  it.each(['test', 'unset'] as const)(
    'NODE_ENV %s: a good return fails, no request to Google, nothing kept',
    async (env) => {
      const s = await business(`not-production-${env}`);
      const a = await signIn(s);
      const asked = g.tokenRequests();
      const strays = g.strays.length;
      const puts = putAts();
      const x = await back(s.admin, { code: a.code, state: a.state }, a.verifier, env);
      expect(x.location).toBe(OUTCOME('failed'));
      expect(g.tokenRequests(), 'not even the fake was asked').toBe(asked);
      expect(g.strays.length).toBe(strays);
      expect(putAts()).toBe(puts);
      expect((await googleRows(s)).filter((c) => c.status === 'active' || c.status === 'pending')).toEqual(
        [],
      );
    },
  );
});

describe('every wrong answer ends the same way and connects nothing', () => {
  it('forged, used, expired, other session, other business, no verifier and no session: one and the same redirect; Google is never asked; the good state is not burned', async () => {
    const A = await business('wrong-A');
    const B = await business('wrong-B');
    const good = await signIn(A);
    const results: [string, Returned][] = [];
    const asked = g.tokenRequests();
    const putsBefore = putAts();

    results.push([
      'forged state',
      await back(A.admin, { code: good.code, state: 'x'.repeat(43) }, good.verifier),
    ]);
    results.push(['no state', await back(A.admin, { code: good.code }, good.verifier)]);
    results.push(['no code', await back(A.admin, { state: good.state }, good.verifier)]);
    results.push([
      'another business',
      await back(B.admin, { code: good.code, state: good.state }, good.verifier),
    ]);
    const otherSession = await makeSession(
      r.t.db,
      A.tn.tenantId,
      A.tn.adminMembershipId as string,
      r.clock.now(),
      A.every,
    );
    await makeCookieSecondFactorFresh(r.t, otherSession, r.clock.now());
    results.push([
      'another session of the same person',
      await back(otherSession, { code: good.code, state: good.state }, good.verifier),
    ]);
    results.push(['no PKCE cookie', await back(A.admin, { code: good.code, state: good.state })]);
    results.push([
      'a PKCE cookie of the wrong shape',
      await back(A.admin, { code: good.code, state: good.state }, 'short'),
    ]);
    results.push([
      'no session',
      await back(undefined, { code: good.code, state: good.state }, good.verifier),
    ]);
    results.push([
      'a cancelled answer with a forged state',
      await back(A.admin, { error: 'access_denied', state: 'y'.repeat(43) }, good.verifier),
    ]);
    expect(g.tokenRequests(), 'not one of them reached Google').toBe(asked);
    expect(putAts()).toBe(putsBefore);
    expect(await active(A)).toEqual([]);
    expect(await active(B)).toEqual([]);

    const failed = results.filter(([name]) => name !== 'a cancelled answer with a forged state');
    for (const [name, x] of failed) {
      expect(x.location, name).toBe(OUTCOME('failed'));
      expect(shape(x), `${name} looks like the others`).toEqual(shape(failed[0]?.[1] as Returned));
    }
    // the real owner still can: none of the above used the state up
    const ok = await back(A.admin, { code: good.code, state: good.state }, good.verifier);
    expect(ok.location).toBe(OUTCOME('connected'));
    expect(await active(A)).toHaveLength(1);
    expect(shape(ok).status).toBe(303);

    // used: the same answer a second time, and an expired one, look like the forged ones
    const again = await back(A.admin, { code: good.code, state: good.state }, good.verifier);
    expect(shape(again)).toEqual(shape(failed[0]?.[1] as Returned));
    expect(again.location).toBe(OUTCOME('failed'));
    expect(await active(A), 'a used state connects nothing a second time').toHaveLength(1);
    expect(g.tokenRequests(), 'one exchange in all').toBe(asked + 1);

    const old = await signIn(A, { etag: await currentEtag(A) });
    r.clock.advance(11 * MINUTE);
    const expired = await back(A.admin, { code: old.code, state: old.state }, old.verifier);
    expect(expired.location).toBe(OUTCOME('failed'));
    expect(shape(expired)).toEqual(shape(failed[0]?.[1] as Returned));
    expect(g.tokenRequests()).toBe(asked + 1);
  });

  it('a wrong verifier: Google refuses the code, nothing is kept, no half connection; the state is not good a second time', async () => {
    const s = await business('verifier');
    const a = await signIn(s);
    const puts = putAts();
    const x = await back(s.admin, { code: a.code, state: a.state }, randomBytes(32).toString('base64url'));
    expect(x.location).toBe(OUTCOME('failed'));
    expect(putAts()).toBe(puts);
    expect((await googleRows(s)).filter((c) => c.status === 'active' || c.status === 'pending')).toEqual([]);
    const second = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    expect(second.location).toBe(OUTCOME('failed'));
    expect(await active(s)).toEqual([]);
  });
});

describe('two answers at the same moment: one wins', () => {
  it('five rounds of two simultaneous returns with one state: exactly one connected, one secret, Google asked once', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await business(`race-${round}`);
      const a = await signIn(s);
      const asked = g.tokenRequests();
      const puts = putAts();
      const answers = await Promise.all([
        back(s.admin, { code: a.code, state: a.state }, a.verifier),
        back(s.admin, { code: a.code, state: a.state }, a.verifier),
      ]);
      expect(answers.map((x) => x.location).sort(), `round ${round}`).toEqual(
        [OUTCOME('connected'), OUTCOME('failed')].sort(),
      );
      expect(await active(s), `round ${round}`).toHaveLength(1);
      expect(putAts(), `round ${round}: one secret kept`).toBe(puts + 1);
      expect(g.tokenRequests(), `round ${round}: the loser never reached Google`).toBe(asked + 1);
      expect((await googleRows(s)).filter((c) => c.status === 'pending')).toEqual([]);
    }
  });
});

describe('what Google or the store refuses keeps nothing', () => {
  const cases: [string, () => void, () => void][] = [
    [
      'the person did not grant the Data Manager scope',
      () => (g.fake.grantScope = 'openid'),
      () => (g.fake.grantScope = null),
    ],
    [
      'Google refuses the code',
      () => g.fake.trouble({ kind: 'status', status: 400, error: 'invalid_grant' }),
      () => undefined,
    ],
    ['Google is busy', () => g.fake.trouble({ kind: 'status', status: 503 }), () => undefined],
    [
      'Google gives no refresh token',
      () => (g.fake.omitRefreshToken = true),
      () => (g.fake.omitRefreshToken = false),
    ],
  ];
  it.each(cases)(
    '%s: failed, no secret, no half connection; trying again works',
    async (_name, arm, disarm) => {
      const s = await business('refused');
      const puts = putAts();
      arm();
      let x: Returned;
      try {
        const a = await signIn(s);
        x = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
      } finally {
        disarm();
      }
      expect(x.location).toBe(OUTCOME('failed'));
      expect(putAts(), 'nothing was stored').toBe(puts);
      expect((await googleRows(s)).filter((c) => c.status === 'active' || c.status === 'pending')).toEqual(
        [],
      );
      const retry = await signIn(s);
      expect((await back(s.admin, { code: retry.code, state: retry.state }, retry.verifier)).location).toBe(
        OUTCOME('connected'),
      );
      expect(await active(s)).toHaveLength(1);
    },
  );

  it('the secret store is down at the return: failed, the pending row ended, no secret left', async () => {
    const s = await business('store-down');
    const a = await signIn(s);
    const refs = new Set(r.store.live);
    r.store.before.putAt = () => {
      throw new Error('the store is down');
    };
    let x: Returned;
    try {
      x = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    } finally {
      r.store.heal();
    }
    expect(x.location).toBe(OUTCOME('failed'));
    expect([...r.store.live].filter((ref) => !refs.has(ref))).toEqual([]);
    expect((await googleRows(s)).filter((c) => c.status === 'active')).toEqual([]);
  });
});

describe('nobody starts a sign-in without the right and a fresh second factor', () => {
  it('no right, no fresh second factor, a bad number, a bad login number, a stale version: nothing is made and Google is not asked', async () => {
    const s = await business('no-start');
    const viewer = await s.as(['ad_results.view']);
    const stale = await s.as(['ad_results.manage'], { fresh: false });
    const before = g.fake.requests.length;
    const count = async () =>
      Number(
        (
          await r.root.query('select count(*)::int as n from adresult.google_sign_in where tenant_id = $1', [
            s.tn.tenantId,
          ])
        ).rows[0].n,
      );
    const cases: [string, Started][] = [
      ['no right', await start(s, { cookie: viewer.cookie })],
      ['no fresh second factor', await start(s, { cookie: stale.cookie })],
      ['letters for a number', await start(s, { body: { account_id: 'not-a-number' } })],
      ['a short number', await start(s, { body: { account_id: '12345' } })],
      ['a bad login number', await start(s, { body: { account_id: acct(), login_account_id: '99' } })],
    ];
    for (const [what, x] of cases) {
      expect(x.status, what).toBeGreaterThanOrEqual(400);
      expect(x.status, what).toBeLessThan(500);
      expect(x.verifier, `${what}: no cookie is set`).toBeUndefined();
      expect(x.text, `${what}: no address`).not.toContain('accounts.google.com');
    }
    expect(problems(cases[4]?.[1].json)).toEqual(['login_account_id:invalid']);
    expect(await count(), 'no sign-in row').toBe(0);
    expect(g.fake.requests.length).toBe(before);
    // control: the same person with the right and a fresh factor starts
    expect((await start(s)).status).toBe(200);
    expect(await count()).toBe(1);
  });

  it('a stale version when a Google connection is already shown: refused, no sign-in row', async () => {
    const s = await business('stale-version');
    const a = await signIn(s);
    await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    const shown = (await active(s))[0];
    expect(shown).toBeDefined();
    const before = Number(
      (
        await r.root.query('select count(*)::int as n from adresult.google_sign_in where tenant_id = $1', [
          s.tn.tenantId,
        ])
      ).rows[0].n,
    );
    const old = await start(s, { etag: '"0"' });
    expect(old.status).toBeGreaterThanOrEqual(400);
    const after = Number(
      (
        await r.root.query('select count(*)::int as n from adresult.google_sign_in where tenant_id = $1', [
          s.tn.tenantId,
        ])
      ).rows[0].n,
    );
    expect(after).toBe(before);
  });
});

describe('a business that is suspended or in maintenance connects nothing', () => {
  it.each([
    [
      'suspended',
      `update platform.tenant set state = 'suspended' where id = $1`,
      `update platform.tenant set state = 'active' where id = $1`,
    ],
    [
      'in maintenance',
      `update platform.tenant set mode = 'maintenance' where id = $1`,
      `update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`,
    ],
  ])('%s at the return: nothing connected, no secret, Google not asked', async (_name, on, off) => {
    const s = await business('standing');
    const a = await signIn(s);
    const asked = g.tokenRequests();
    const puts = putAts();
    await r.root.query(on, [s.tn.tenantId]);
    let x: Returned;
    try {
      x = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    } finally {
      await r.root.query(off, [s.tn.tenantId]);
    }
    expect(x.location).toBe(OUTCOME('failed'));
    expect(g.tokenRequests()).toBe(asked);
    expect(putAts()).toBe(puts);
    expect(await active(s)).toEqual([]);
  });
});

describe('the table’s own rules', () => {
  it('created and expiry come from the platform clock: ten minutes apart, far from the real date; the sixth open sign-in removes the oldest', async () => {
    const s = await business('table');
    const states: string[] = [];
    const verifiers: (string | undefined)[] = [];
    const codes: string[] = [];
    const first = r.clock.now();
    for (let i = 0; i < 6; i++) {
      r.clock.advance(1_000);
      const a = await signIn(s);
      states.push(a.state);
      codes.push(a.code);
      verifiers.push(a.verifier);
    }
    const rows = (
      await r.root.query(
        `select created_at, expires_at, used_at from adresult.google_sign_in where tenant_id = $1 order by created_at`,
        [s.tn.tenantId],
      )
    ).rows as { created_at: Date; expires_at: Date; used_at: Date | null }[];
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.expires_at.getTime() - row.created_at.getTime()).toBe(10 * MINUTE);
      expect(
        Math.abs(row.created_at.getTime() - first.getTime()),
        'the clock of the platform, not the database’s',
      ).toBeLessThan(MINUTE);
    }
    const oldest = await back(s.admin, { code: codes[0] ?? '', state: states[0] ?? '' }, verifiers[0]);
    expect(oldest.location, 'the oldest was removed').toBe(OUTCOME('failed'));
    const newest = await back(s.admin, { code: codes[5] ?? '', state: states[5] ?? '' }, verifiers[5]);
    expect(newest.location).toBe(OUTCOME('connected'));
  });
});

describe('a Swap to other account numbers', () => {
  it('the same numbers keep the rows being checked; other numbers end them `unknown` and remove the old token', async () => {
    const s = await business('swap');
    const first = await signIn(s, { body: { account_id: '1111111111', login_account_id: '2222222222' } });
    expect((await back(s.admin, { code: first.code, state: first.state }, first.verifier)).location).toBe(
      OUTCOME('connected'),
    );
    const conn = (await active(s))[0] as { id: string; secret_ref: string; version?: number };
    const oldRef = conn.secret_ref;
    const l = await lead(r.t, r.clock, r.runtime.registry, s.w);
    const checking = await insertResult(r.root, s.tn.tenantId, {
      inquiryId: l.id,
      platform: 'google',
      target: 'Purchase',
      state: 'checking',
      eventId: 'a'.repeat(64),
    });
    const etagOf = () => currentEtag(s);
    const stateOf = async () =>
      (await r.root.query('select state, reason from adresult.ad_result where id = $1', [checking]))
        .rows[0] as {
        state: string;
        reason: string | null;
      };

    // the same numbers again (a Reconnect): the question about the result goes on, the old token is replaced
    const again = await signIn(s, {
      body: { account_id: '1111111111', login_account_id: '2222222222' },
      etag: await etagOf(),
    });
    expect((await back(s.admin, { code: again.code, state: again.state }, again.verifier)).location).toBe(
      OUTCOME('connected'),
    );
    expect(await stateOf()).toMatchObject({ state: 'checking' });
    const midRef = ((await active(s))[0] as { secret_ref: string }).secret_ref;
    expect(r.store.live.has(oldRef), 'the first token is gone after the Reconnect').toBe(false);

    // other numbers: Google's status question needs the same accounts, so the row cannot be answered any more
    const other = await signIn(s, {
      body: { account_id: '3333333333', login_account_id: '2222222222' },
      etag: await etagOf(),
    });
    expect((await back(s.admin, { code: other.code, state: other.state }, other.verifier)).location).toBe(
      OUTCOME('connected'),
    );
    expect(await stateOf()).toMatchObject({ state: 'unknown', reason: 'no_answer' });
    expect(r.store.live.has(midRef), 'nothing can be sent with the old token').toBe(false);
    const now = (await active(s)) as { account_id: string; secret_ref: string }[];
    expect(now).toHaveLength(1);
    expect(now[0]?.account_id).toBe('3333333333');
    expect(r.store.live.has(now[0]?.secret_ref as string)).toBe(true);
    void conn;
  });
});

describe('another business’s Google connection answers 404', () => {
  it('B cannot remove A’s; A can remove its own and its token goes; nothing is sent to Google', async () => {
    const A = await business('del-A');
    const B = await business('del-B');
    const a = await signIn(A);
    await back(A.admin, { code: a.code, state: a.state }, a.verifier);
    const b = await signIn(B);
    await back(B.admin, { code: b.code, state: b.state }, b.verifier);
    const ca = (await active(A))[0] as { id: string; secret_ref: string };
    const seenByB = await platformEntry(r, B.admin, 'google');
    expect(JSON.stringify(seenByB), 'B’s screen does not show A’s connection').not.toContain(ca.id);
    const refused = await r.call(B.admin, 'DELETE', `${PATHS.connections}/${ca.id}`, { etag: '"1"' });
    expect(refused.status, refused.text).toBe(404);
    expect(await active(A), 'A’s connection is untouched').toHaveLength(1);
    const etag = await currentEtag(A);
    const ok = await r.call(A.admin, 'DELETE', `${PATHS.connections}/${ca.id}`, { etag });
    expect(ok.status, ok.text).toBe(200);
    expect(r.store.live.has(ca.secret_ref)).toBe(false);
  });
});

describe('nothing secret is kept, logged or shown', () => {
  it('the code, state, verifier and both tokens are in no log, no table, no header and no address of ours, for a good and a failed sign-in', async () => {
    const watch = watchOutput();
    try {
      const s = await business('leaks');
      const good = await signIn(s);
      const done = await back(s.admin, { code: good.code, state: good.state }, good.verifier);
      expect(done.location).toBe(OUTCOME('connected'));
      const bad = await signIn(s, { etag: await currentEtag(s) });
      g.fake.trouble({ kind: 'status', status: 400, error: 'invalid_grant' });
      const failed = await back(s.admin, { code: bad.code, state: bad.state }, bad.verifier);
      expect(failed.location).toBe(OUTCOME('failed'));

      const refresh = String(
        r.store.given.get(String(((await active(s))[0] as { secret_ref: string }).secret_ref)),
      );
      expect(refresh.length, 'the refresh token is in the secret store').toBeGreaterThan(10);
      const needles = [
        good.code,
        good.state,
        good.verifier ?? '',
        bad.code,
        bad.state,
        bad.verifier ?? '',
        ...g.issued,
      ].filter((x) => x.length > 8);
      expect(needles.length).toBeGreaterThanOrEqual(6);

      // answers: the callback's whole answer (address, headers, body) holds none of them; the start answer holds the state only inside the address
      for (const x of [done, failed]) {
        const text = `${x.location}\n${x.cookies}\n${x.text}`;
        for (const n of needles) expect(text.includes(n), 'the return answer shows a secret').toBe(false);
      }
      // logs and output
      const out = `${r.logs.join('\n')}\n${watch.text()}`;
      for (const n of needles) expect(out.includes(n), 'a log line shows a secret').toBe(false);
      expect(out).not.toContain('GOCSPX');
      // every table
      const tables = (
        await r.root.query(
          `select table_schema || '.' || table_name as t from information_schema.tables
            where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
        )
      ).rows.map((x: { t: string }) => x.t);
      const lowered = needles.map((n) => n.toLowerCase());
      const hits: string[] = [];
      for (const name of tables) {
        const q = await r.root.query(
          `select count(*)::int as n from ${name} z where ${lowered.map((_, i) => `strpos(lower(z::text), $${i + 1}) > 0`).join(' or ')}`,
          lowered,
        );
        if (Number(q.rows[0].n) > 0) hits.push(name);
      }
      expect(hits, 'a table outside the secret store holds a secret').toEqual([]);
      // the state is kept only as a hash
      const row = (
        await r.root.query('select state_hash from adresult.google_sign_in where tenant_id = $1 limit 1', [
          s.tn.tenantId,
        ])
      ).rows[0] as { state_hash: Buffer };
      expect(row.state_hash.length).toBe(32);
    } finally {
      watch.stop();
    }
  });
});

describe('a system without a Google client', () => {
  it('the platform answer warns, the start is refused on the field `platform`, a return connects nothing, nothing breaks, and Google is not asked', async () => {
    const plain = await startRig();
    try {
      const s = await plain.side('No Google client');
      const entry = await platformEntry(plain, s.admin, 'google');
      expect(warningCodes(entry)).toContain('google_sign_in_not_available');
      const before = g.fake.requests.length;
      const x = await plain.call(s.admin, 'POST', `${PATHS.connections}/google/sign-in`, {
        body: { account_id: acct() },
      });
      expect(x.status, x.text).toBe(400);
      expect(problems(x.json)).toEqual(['platform:not_available']);
      expect(x.headers.get('set-cookie') ?? '').not.toContain(PKCE);
      const res = await fetch(`${plain.base}/oauth/google/callback?code=abc&state=${'z'.repeat(43)}`, {
        redirect: 'manual',
        headers: { cookie: `${SESSION_COOKIE}=${s.admin}; ${PKCE}=${'v'.repeat(43)}` },
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(OUTCOME('failed'));
      expect(g.fake.requests.length).toBe(before);
      // the rest of the screen still works
      expect((await plain.call(s.admin, 'GET', PATHS.platforms)).status).toBe(200);
    } finally {
      await plain.stop();
    }
    // a system with the client has no such warning
    const s2 = await business('has client');
    expect(warningCodes(await platformEntry(r, s2.admin, 'google'))).not.toContain(
      'google_sign_in_not_available',
    );
  }, 180_000);
});

describe('the person or the session changed between the start and the return', () => {
  it('the right taken away, and a session that ended: nothing connected, Google not asked, no secret', async () => {
    const s = await business('changed');
    for (const [what, undo] of [
      [
        'the right was taken away',
        (p: { membershipId: string }) =>
          r.root.query('delete from iam.role_assignment where membership_id = $1', [p.membershipId]),
      ],
      [
        'the session ended',
        (p: { membershipId: string }) =>
          r.root.query(`update iam.session set ended_at = $2, end_reason = 'idle' where membership_id = $1`, [
            p.membershipId,
            r.clock.now(),
          ]),
      ],
    ] as const) {
      const p = await s.as([VIEW, MANAGE]);
      const a = await signIn(s, { cookie: p.cookie });
      const asked = g.tokenRequests();
      const puts = putAts();
      await undo(p);
      const x = await back(p.cookie, { code: a.code, state: a.state }, a.verifier);
      expect(x.location, what).toBe(OUTCOME('failed'));
      expect(g.tokenRequests(), `${what}: Google not asked`).toBe(asked);
      expect(putAts(), what).toBe(puts);
      expect(await active(s), what).toEqual([]);
    }
  });
});

describe('the business changes while a return is half done (Google has answered, the token is not yet kept)', () => {
  const worlds: [string, string, string][] = [
    [
      'a restore starts',
      `update platform.tenant set mode = 'maintenance', last_restore_at = $2 where id = $1`,
      `update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`,
    ],
    [
      'the business moves out',
      `update platform.tenant set moved_out_at = $2 where id = $1`,
      `update platform.tenant set moved_out_at = null where id = $1`,
    ],
    [
      'the business is suspended',
      `update platform.tenant set state = 'suspended' where id = $1 and $2::timestamptz is not null`,
      `update platform.tenant set state = 'active' where id = $1`,
    ],
  ];
  it.each(worlds)('%s: nothing is connected and no secret is left behind', async (_name, on, off) => {
    const s = await business('half-done');
    const a = await signIn(s);
    const refs = new Set(r.store.live);
    g.onToken(async () => {
      await r.root.query(on, [s.tn.tenantId, r.clock.now()]);
    });
    let x: Returned;
    try {
      x = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    } finally {
      g.onToken(undefined);
      await r.root.query(off, [s.tn.tenantId]);
    }
    expect(x.location).toBe(OUTCOME('failed'));
    expect(await active(s)).toEqual([]);
    expect(
      [...r.store.live].filter((ref) => !refs.has(ref)),
      'no secret was left',
    ).toEqual([]);
    expect(await brokenStorage(r)).toEqual([]);
    r.clock.advance(2 * HOUR);
    await cleanUp(r, s);
    expect((await googleRows(s)).filter((c) => c.status === 'pending')).toEqual([]);
  });
});

describe('two repairs after the audit', () => {
  it('another administrator’s Swap between the start and the return: this return fails and the other’s connection and token stay', async () => {
    const s = await business('other-admin');
    const first = await signIn(s);
    await back(s.admin, { code: first.code, state: first.state }, first.verifier);
    const mine = await signIn(s, { etag: await currentEtag(s) });
    // the other administrator replaces the connection first
    const other = await s.as(s.every);
    const theirs = await signIn(s, {
      cookie: other.cookie,
      etag: await currentEtag(s),
      body: { account_id: '4444444444' },
    });
    expect(
      (await back(other.cookie, { code: theirs.code, state: theirs.state }, theirs.verifier)).location,
    ).toBe(OUTCOME('connected'));
    const kept = (await active(s))[0] as { id: string; account_id: string; secret_ref: string };
    expect(kept.account_id).toBe('4444444444');
    const refs = new Set(r.store.live);
    const x = await back(s.admin, { code: mine.code, state: mine.state }, mine.verifier);
    expect(x.location).toBe(OUTCOME('failed'));
    const now = (await active(s)) as { id: string; account_id: string; secret_ref: string }[];
    expect(now).toHaveLength(1);
    expect(now[0]).toMatchObject({ id: kept.id, account_id: '4444444444', secret_ref: kept.secret_ref });
    expect(r.store.live.has(kept.secret_ref), 'the other’s token is still there').toBe(true);
    expect(
      [...r.store.live].filter((ref) => !refs.has(ref)),
      'this return left no secret',
    ).toEqual([]);
    expect(await brokenStorage(r)).toEqual([]);
  });

  it('the database fails after the token was kept: failed, nothing connected, no secret behind', async () => {
    const s = await business('fault-after-store');
    const a = await signIn(s);
    const refs = new Set(r.store.live);
    const fault = await plantFault(r.root, {
      name: 'google_return_switch_on',
      table: 'adresult.connection',
      when: `new.status = 'active' and old.status = 'pending'`,
    });
    await fault.arm();
    let x: Returned;
    try {
      x = await back(s.admin, { code: a.code, state: a.state }, a.verifier);
    } finally {
      await fault.disarm();
      await fault.remove();
    }
    expect(x.location).toBe(OUTCOME('failed'));
    expect(await active(s)).toEqual([]);
    expect(await brokenStorage(r)).toEqual([]);
    r.clock.advance(2 * HOUR);
    await cleanUp(r, s);
    expect(
      [...r.store.live].filter((ref) => !refs.has(ref)),
      'no secret behind',
    ).toEqual([]);
    expect((await googleRows(s)).filter((c) => c.status === 'pending')).toEqual([]);
  });
});

describe('the version of a Google sign-in, and what two starts give', () => {
  it('a Google connection shown and no If-Match: 428; an old version: 412; the first sign-in without one: 200, with one: 412', async () => {
    const s = await business('versions');
    const withVersion = await start(s, { etag: '"1"' });
    expect(withVersion.status, 'the first sign-in with a version').toBe(412);
    const first = await start(s);
    expect(first.status, 'the first sign-in without one').toBe(200);
    const done = await g.consent(first.address);
    await back(s.admin, { code: done.code, state: done.state }, first.verifier);
    expect(await active(s)).toHaveLength(1);
    const noVersion = await start(s);
    expect(noVersion.status, 'a connection is shown and no If-Match').toBe(428);
    const old = await start(s, { etag: '"999"' });
    expect(old.status, 'an old version').toBe(412);
    const good = await start(s, { etag: await currentEtag(s) });
    expect(good.status, 'the shown version').toBe(200);
  });

  it('two starts give two different states, each answer is no-store and the address is not kept by the idempotency store', async () => {
    const s = await business('two-starts');
    const a = await start(s);
    const b = await start(s);
    const stateOf = (x: Started) => new URL(x.address).searchParams.get('state');
    expect(stateOf(a)).toBeTruthy();
    expect(stateOf(a)).not.toBe(stateOf(b));
    expect(a.verifier).not.toBe(b.verifier);
    for (const x of [a, b]) expect(x.headers.get('cache-control')).toMatch(/no-store/);
    const kept = await r.root
      .query(`select count(*)::int as n from platform.idempotency_record z where strpos(z::text, $1) > 0`, [
        stateOf(a) ?? '?',
      ])
      .catch(() => ({ rows: [{ n: 0 }] }));
    expect(Number(kept.rows[0].n)).toBe(0);
  });
});
