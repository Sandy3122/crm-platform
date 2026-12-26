// M16-14b part 1: the Google adapter of the ad results port (src/platform/adresults/google.ts, google-errors.ts), from the outline
// (.local/m16-plans/m16-14b1-outline.md) and the decisions (m16-14b-decisions.md). Everything runs on a local fake of the Data
// Manager API (test/support/google-ads-fake.ts) that fails the test when any other host is called. No database, no network.
//   1  exact body per case (an extra key fails)          6  the access token source and the connection: no request when not ok
//   2  the token only in the Authorization header        7  age, future, abort, our own deadline
//   3  every first answer by reason, then by status      8  the correction to value 0
//   4  every later status                                9  test seams refused in production; nothing leaks
//   5  the pace of the process                           10 the port contract over the fake
// Not covered: Google itself (nothing here proves what Google does with an event), the access token cache and the sender's wiring
// (part 2), a real timeout of 10 s (a short one is used).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  AdResultsError,
  createGoogleSender,
  DATAMANAGER_HOST,
  GOOGLE_LIMITS,
  GOOGLE_MATCH_KEYS,
  type GoogleAccessAnswer,
  type GoogleAccount,
  GooglePace,
  type PlatformIdKind,
  type SendMode,
} from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import { type AdResultsHarness, adResultsContract, PLANTED } from './support/adresults-contract.ts';
import {
  ACTION,
  CUSTOMER,
  errorReply,
  GOOGLE_FAKE_BASE,
  GOOGLE_TEXT,
  GOOGLE_TOKEN,
  type GoogleFake,
  type GoogleReply,
  type GoogleStatusReply,
  googleFake,
  MANAGER,
  replyOf,
  statusReplyOf,
} from './support/google-ads-fake.ts';
import { watchOutput } from './support/meta-events-fake.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = '2036-05-05T10:00:00Z';
const REF = 'ref-google-refresh' as SecretRef;
const CONN = { id: 'conn-google', secretRef: REF };
const ID = {
  gclid: 'Cj0KCQiA-SyntheticGclid_Mixed',
  wbraid: 'SyntheticWbraid_0001',
  gbraid: 'SyntheticGbraid_0001',
};
const HASH_P = 'c'.repeat(64);
const HASH_E = 'd'.repeat(64);
const EVENT = 'ev_google_0123456789abcdef';

interface Rig {
  clock: TestClock;
  fake: GoogleFake;
  pace: GooglePace;
  sender: AdResultSender;
  account: { value: GoogleAccount | undefined };
  access: { value: GoogleAccessAnswer | (() => never) };
  tokenAsks: number;
  message(kind: PlatformIdKind | null, over?: Record<string, unknown>): AdResultMessage;
  send(
    m: AdResultMessage,
    o?: { mode?: SendMode; signal?: AbortSignal; connection?: typeof CONN | null },
  ): Promise<AdResultAnswer>;
  check(requestId: string, o?: { signal?: AbortSignal }): Promise<AdResultAnswer>;
  correct(m: AdResultMessage, o?: { mode?: SendMode }): Promise<AdResultAnswer>;
}

const rigs: Rig[] = [];
function rig(o: { timeoutMs?: number; pace?: GooglePace; loginCustomerId?: string | null } = {}): Rig {
  const clock = new TestClock(START);
  const fake = googleFake(clock);
  const pace = o.pace ?? new GooglePace();
  const account: Rig['account'] = {
    value: { customerId: CUSTOMER, loginCustomerId: o.loginCustomerId ?? null, secretRef: REF },
  };
  const access: Rig['access'] = { value: { kind: 'ok', accessToken: { expose: () => GOOGLE_TOKEN } } };
  const r = {
    clock,
    fake,
    pace,
    account,
    access,
    tokenAsks: 0,
  } as unknown as Rig;
  r.sender = createGoogleSender({
    clock,
    pace,
    account: async (id) => (id === CONN.id ? account.value : undefined),
    accessToken: async (c) => {
      r.tokenAsks += 1;
      expect(c).toEqual(CONN);
      const v = access.value;
      return typeof v === 'function' ? v() : v;
    },
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    testSeams: { fetch: fake.fetch, baseUrl: GOOGLE_FAKE_BASE },
  });
  r.message = (kind, over = {}) =>
    ({
      eventId: EVENT,
      target: ACTION,
      eventTime: new Date(clock.now().getTime() - HOUR),
      ...(kind ? { [kind]: ID[kind as keyof typeof ID] } : { phoneSha256: HASH_P }),
      ...over,
    }) as unknown as AdResultMessage;
  const opts = (x: { mode?: SendMode; signal?: AbortSignal; connection?: typeof CONN | null } = {}) => ({
    mode: x.mode ?? 'live',
    signal: x.signal ?? new AbortController().signal,
    ...(x.connection === null ? {} : { connection: x.connection ?? CONN }),
  });
  r.send = (m, x) => r.sender.send(m, opts(x));
  r.check = (id, x) => (r.sender.check as NonNullable<AdResultSender['check']>)(id, opts(x));
  r.correct = (m, x) => (r.sender.correct as NonNullable<AdResultSender['correct']>)(m, opts(x));
  rigs.push(r);
  return r;
}
afterEach(() => {
  for (const r of rigs.splice(0)) r.fake.assertClean();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const errorText = (e: unknown): string =>
  e instanceof Error
    ? `${e.name} ${e.message} ${String(e.stack)} ${String(e.cause)} ${JSON.stringify(e, Object.getOwnPropertyNames(e))}`
    : String(e);
const thrown = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected an error');
};
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await thrown(p);
  if (!(e instanceof AdResultsError)) throw e;
  expect(e.message).toBe(`adresults: ${e.code}`);
  expect(e.cause).toBeUndefined();
  return e.code;
};
const event = (r: Rig): Record<string, unknown> =>
  (r.fake.lastBody().events as Record<string, unknown>[])[0] ?? {};

describe('1. the exact body per case', () => {
  it('gclid with hashes, value, consent and a manager account: exactly these fields', async () => {
    const r = rig({ loginCustomerId: MANAGER });
    const m = r.message('gclid', {
      value: 250.5,
      currency: 'AED',
      phoneSha256: HASH_P,
      emailSha256: HASH_E,
      consent: 'granted',
    });
    expect((await r.send(m)).kind).toBe('taken');
    expect(r.fake.lastBody()).toEqual({
      destinations: [
        {
          operatingAccount: { accountType: 'GOOGLE_ADS', accountId: CUSTOMER },
          loginAccount: { accountType: 'GOOGLE_ADS', accountId: MANAGER },
          productDestinationId: ACTION,
        },
      ],
      encoding: 'HEX',
      events: [
        {
          eventTimestamp: '2036-05-05T09:00:00.000Z',
          eventSource: 'WEB',
          transactionId: EVENT,
          adIdentifiers: { gclid: ID.gclid },
          conversionValue: 250.5,
          currency: 'AED',
          consent: { adPersonalization: 'CONSENT_DENIED', adUserData: 'CONSENT_GRANTED' },
          userData: { userIdentifiers: [{ emailAddress: HASH_E }, { phoneNumber: HASH_P }] },
        },
      ],
    });
    // the click id keeps its case; the token is nowhere in the body
    expect(r.fake.lastId()).toBe(ID.gclid);
    expect(r.fake.calls[0]?.body).not.toContain(GOOGLE_TOKEN);
  });

  it('wbraid and gbraid never carry hashes (Google ignores them there), and no encoding then', async () => {
    for (const kind of ['wbraid', 'gbraid'] as const) {
      const r = rig();
      await r.send(r.message(kind, { phoneSha256: HASH_P, emailSha256: HASH_E }));
      expect(Object.keys(r.fake.lastBody()).sort()).toEqual(['destinations', 'events']);
      expect(event(r)).toEqual({
        eventTimestamp: '2036-05-05T09:00:00.000Z',
        eventSource: 'WEB',
        transactionId: EVENT,
        adIdentifiers: { [kind]: ID[kind] },
        consent: { adPersonalization: 'CONSENT_DENIED' },
      });
    }
  });

  it('hash only: userData alone, no adIdentifiers; consent is never granted without a yes; no login account when direct', async () => {
    const r = rig();
    await r.send(r.message(null, { emailSha256: HASH_E }));
    const body = r.fake.lastBody();
    expect(body.destinations).toEqual([
      { operatingAccount: { accountType: 'GOOGLE_ADS', accountId: CUSTOMER }, productDestinationId: ACTION },
    ]);
    expect(body.encoding).toBe('HEX');
    expect(event(r)).toEqual({
      eventTimestamp: '2036-05-05T09:00:00.000Z',
      eventSource: 'WEB',
      transactionId: EVENT,
      consent: { adPersonalization: 'CONSENT_DENIED' },
      userData: { userIdentifiers: [{ emailAddress: HASH_E }, { phoneNumber: HASH_P }] },
    });
  });

  it('validateOnly only in test mode; test mode answers accepted (nothing stored, no status)', async () => {
    const r = rig();
    expect(await r.send(r.message('gclid'), { mode: 'test' })).toEqual({ kind: 'accepted' });
    expect(r.fake.lastBody().validateOnly).toBe(true);
    expect(r.fake.counted(ACTION, EVENT, 'live')).toBe(0);
    await r.send(r.message('gclid'));
    expect('validateOnly' in r.fake.lastBody()).toBe(false);
  });

  it('a conversion action that is not a number never leaves', async () => {
    const r = rig();
    expect(await codeOf(r.send(r.message('gclid', { target: 'QualifiedLead' })))).toBe('invalid_message');
    expect(r.fake.requests()).toBe(0);
  });
});

describe('2. the token only in the Authorization header', () => {
  it('ingest and status: Bearer header, never in an address; no redirect is followed', async () => {
    const r = rig();
    const a = await r.send(r.message('gclid'));
    if (a.kind !== 'taken') throw new Error(a.kind);
    await r.check(a.requestId);
    expect(r.fake.calls).toHaveLength(2);
    for (const c of r.fake.calls) {
      expect(c.headers.authorization).toBe(`Bearer ${GOOGLE_TOKEN}`);
      expect(c.url).not.toContain(GOOGLE_TOKEN);
      expect(c.redirect).toBe('error');
    }
    expect(r.fake.calls[0]?.url).toBe(`${GOOGLE_FAKE_BASE}/v1/events:ingest`);
    // the status address holds the request id and nothing else
    expect(r.fake.calls[1]?.url).toBe(
      `${GOOGLE_FAKE_BASE}/v1/requestStatus:retrieve?requestId=${a.requestId}`,
    );
    expect(r.fake.calls[1]?.method).toBe('GET');
    expect(r.fake.calls[1]?.body).toBeNull();
    r.fake.will({ kind: 'reply', status: 302, headers: { location: 'https://elsewhere.example.invalid/' } });
    expect(await r.send(r.message('gclid', { eventId: 'ev_google_redirect_000000' }))).toEqual({
      kind: 'no_answer',
    });
  });

  it('the real host is Google Data Manager, fixed', () => {
    expect(DATAMANAGER_HOST).toBe('https://datamanager.googleapis.com');
  });
});

describe('3. the first answer: by reason first, then by status', () => {
  const cases: [string, GoogleReply, AdResultAnswer][] = [
    ['401', errorReply(401, 'UNAUTHENTICATED'), { kind: 'access_expired', code: 'expired' }],
    [
      '403 permission denied',
      errorReply(403, 'PERMISSION_DENIED', { infoReason: 'PERMISSION_DENIED' }),
      { kind: 'access_expired', code: 'no_permission' },
    ],
    ['404', errorReply(404, 'NOT_FOUND'), { kind: 'access_expired', code: 'not_found' }],
    [
      '429 per day per project',
      errorReply(429, 'RESOURCE_EXHAUSTED', { quotaLimit: 'IngestionMutateRequestsPerDayPerProject' }),
      { kind: 'daily_limit', scope: 'app' },
    ],
    [
      "any other per-day limit is still the app's",
      errorReply(429, 'RESOURCE_EXHAUSTED', { quotaLimit: 'SyntheticRequestsPerDayPerAccount' }),
      { kind: 'daily_limit', scope: 'app' },
    ],
    [
      '429 per minute',
      errorReply(429, 'RESOURCE_EXHAUSTED', { quotaLimit: 'IngestionMutateRequestsPerMinutePerProject' }),
      { kind: 'busy', retryAt: null, taken: 'no' },
    ],
    ['503 with a Google error', errorReply(503, 'UNAVAILABLE'), { kind: 'busy', retryAt: null, taken: 'no' }],
    ['409 aborted', errorReply(409, 'ABORTED'), { kind: 'busy', retryAt: null, taken: 'no' }],
    [
      '502 without a readable body',
      { kind: 'reply', status: 502, body: '<html/>' },
      { kind: 'busy', retryAt: null, taken: 'maybe' },
    ],
    [
      'action too new',
      errorReply(400, 'INVALID_ARGUMENT', { violations: ['CONVERSION_ACTION_TOO_RECENTLY_CREATED'] }),
      { kind: 'later', retryAt: new Date(new Date(START).getTime() + 6 * HOUR) },
    ],
    [
      'fieldViolations before ErrorInfo',
      errorReply(400, 'INVALID_ARGUMENT', {
        infoReason: 'INVALID_ARGUMENT',
        violations: ['INVALID_CONVERSION_ACTION_ID'],
      }),
      { kind: 'refused', code: 'INVALID_CONVERSION_ACTION_ID' },
    ],
    [
      'terms not signed',
      errorReply(400, 'INVALID_ARGUMENT', {
        violations: ['DESTINATION_ACCOUNT_ENHANCED_CONVERSIONS_TERMS_NOT_SIGNED'],
      }),
      { kind: 'refused', code: 'DESTINATION_ACCOUNT_ENHANCED_CONVERSIONS_TERMS_NOT_SIGNED' },
    ],
    ['400 without a reason', { kind: 'reply', status: 400, body: {} }, { kind: 'refused', code: 'http_400' }],
    [
      'not allowlisted',
      errorReply(400, 'FAILED_PRECONDITION', { infoReason: 'NOT_ALLOWLISTED' }),
      { kind: 'blocked' },
    ],
    ['200 without a request id', { kind: 'reply', status: 200, body: {} }, { kind: 'no_answer' }],
    ['200 not readable', { kind: 'reply', status: 200, body: 'not json' }, { kind: 'no_answer' }],
    [
      '200 too large',
      { kind: 'reply', status: 200, body: `{"requestId":"${'x'.repeat(70_000)}"}` },
      { kind: 'no_answer' },
    ],
    ['the connection breaks', { kind: 'lose' }, { kind: 'no_answer' }],
  ];
  for (const [name, reply, answer] of cases)
    it(name, async () => {
      const r = rig();
      r.fake.will(reply);
      expect(await r.send(r.message('gclid'))).toEqual(answer);
    });

  it('SERVICE_DISABLED is our own project: unusable (operations), never "reconnect"', async () => {
    const r = rig();
    r.fake.will(errorReply(403, 'PERMISSION_DENIED', { infoReason: 'SERVICE_DISABLED' }));
    expect(await codeOf(r.send(r.message('gclid')))).toBe('unusable');
  });

  it('Retry-After, when Google gives one, is the time to try again', async () => {
    const r = rig();
    r.fake.will(errorReply(429, 'RESOURCE_EXHAUSTED', {}, { 'retry-after': '90' }));
    expect(await r.send(r.message('gclid'))).toEqual({
      kind: 'busy',
      retryAt: new Date(new Date(START).getTime() + 90_000),
      taken: 'no',
    });
  });
});

describe('4. the later status', () => {
  const cases: [string, GoogleStatusReply, AdResultAnswer | 'taken'][] = [
    ['SUCCESS', { kind: 'status', requestStatus: 'SUCCESS' }, { kind: 'accepted' }],
    ['PROCESSING', { kind: 'status', requestStatus: 'PROCESSING' }, 'taken'],
    ['REQUEST_STATUS_UNKNOWN', { kind: 'status', requestStatus: 'REQUEST_STATUS_UNKNOWN' }, 'taken'],
    [
      'TOO_RECENT_CLICK',
      { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_TOO_RECENT_CLICK'], uncount: true },
      { kind: 'later', retryAt: new Date(new Date(START).getTime() + 6 * HOUR) },
    ],
    [
      'INTERNAL_ERROR',
      { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_INTERNAL_ERROR'], uncount: true },
      { kind: 'later', retryAt: new Date(new Date(START).getTime() + HOUR) },
    ],
    [
      'DUPLICATE_TRANSACTION_ID',
      { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_DUPLICATE_TRANSACTION_ID'], uncount: false },
      { kind: 'not_known' },
    ],
    [
      'DUPLICATE_GCLID',
      { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_DUPLICATE_GCLID'], uncount: false },
      { kind: 'not_known' },
    ],
    [
      'EXPIRED_CLICK',
      { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_EXPIRED_CLICK'], uncount: true },
      { kind: 'refused', code: 'EXPIRED_CLICK' },
    ],
    [
      'the account mismatch keeps its own name',
      {
        kind: 'failed',
        reasons: ['PROCESSING_ERROR_OPERATING_ACCOUNT_MISMATCH_FOR_AD_IDENTIFIER'],
        uncount: true,
      },
      { kind: 'refused', code: 'PROCESSING_ERROR_OPERATING_ACCOUNT_MISMATCH_FOR_AD_IDENTIFIER' },
    ],
    [
      'FAILED without a reason',
      { kind: 'failed', reasons: [], uncount: true },
      { kind: 'refused', code: 'unreadable' },
    ],
    [
      'a bare 404 to the question: not known, the connection is not marked broken',
      { kind: 'reply', status: 404, body: { error: { code: 404, status: 'NOT_FOUND' } } },
      { kind: 'not_known' },
    ],
    [
      'a 404 with a reason to the question is still the access',
      {
        kind: 'reply',
        status: 404,
        body: {
          error: {
            code: 404,
            status: 'NOT_FOUND',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SYNTHETIC_ACCOUNT_GONE' },
            ],
          },
        },
      },
      { kind: 'access_expired', code: 'not_found' },
    ],
    [
      'REQUEST_TOO_OLD',
      {
        kind: 'reply',
        status: 400,
        body: {
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'REQUEST_TOO_OLD' }],
          },
        },
      },
      { kind: 'not_known' },
    ],
    [
      'INVALID_REQUEST_ID',
      {
        kind: 'reply',
        status: 400,
        body: {
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.BadRequest',
                fieldViolations: [{ reason: 'INVALID_REQUEST_ID' }],
              },
            ],
          },
        },
      },
      { kind: 'not_known' },
    ],
    ['a status that is not readable', { kind: 'reply', status: 200, body: {} }, { kind: 'no_answer' }],
    [
      '429 on the question',
      { kind: 'reply', status: 429, body: {} },
      { kind: 'busy', retryAt: null, taken: 'no' },
    ],
  ];
  for (const [name, reply, answer] of cases)
    it(name, async () => {
      const r = rig();
      const a = await r.send(r.message('gclid'));
      if (a.kind !== 'taken') throw new Error(a.kind);
      r.fake.statusWill(reply);
      expect(await r.check(a.requestId)).toEqual(answer === 'taken' ? a : answer);
    });

  it('a malformed request id never leaves', async () => {
    const r = rig();
    expect(await codeOf(r.check('req id with spaces'))).toBe('invalid_message');
    expect(r.fake.requests()).toBe(0);
  });
});

describe('5. the pace of the process', () => {
  it('a full minute answers busy (not counted) without a request, at the time the minute has room again; status questions count apart', async () => {
    const pace = new GooglePace({ perMinute: 2 });
    const r = rig({ pace });
    const first = await r.send(r.message('gclid', { eventId: 'ev_google_pace_1_00000000' }));
    await r.send(r.message('gclid', { eventId: 'ev_google_pace_2_00000000' }));
    expect(await r.send(r.message('gclid', { eventId: 'ev_google_pace_3_00000000' }))).toEqual({
      kind: 'busy',
      retryAt: new Date(new Date(START).getTime() + MIN + 1),
      taken: 'no',
    });
    expect(r.fake.ingests()).toBe(2);
    if (first.kind !== 'taken') throw new Error(first.kind);
    expect((await r.check(first.requestId)).kind).toBe('taken'); // the status bucket has room
    r.clock.advance(MIN + 1);
    expect((await r.send(r.message('gclid', { eventId: 'ev_google_pace_3_00000000' }))).kind).toBe('taken');
  });

  it('at most the cap in flight: the next one is busy without a request; a place comes back when an answer ends', async () => {
    const pace = new GooglePace({ inFlight: 2, waitMs: 0 });
    const r = rig({ pace });
    r.fake.will({ kind: 'hang' }, { kind: 'hang' });
    const a = r.send(r.message('gclid', { eventId: 'ev_google_fly_1_000000000' }));
    const b = r.send(r.message('gclid', { eventId: 'ev_google_fly_2_000000000' }));
    await vi.waitFor(() => expect(r.fake.hanging()).toBe(2));
    expect(await r.send(r.message('gclid', { eventId: 'ev_google_fly_3_000000000' }))).toEqual({
      kind: 'busy',
      retryAt: null,
      taken: 'no',
    });
    r.fake.release();
    await Promise.all([a, b]);
    expect(pace.inFlight()).toBe(0);
    expect((await r.send(r.message('gclid', { eventId: 'ev_google_fly_3_000000000' }))).kind).toBe('taken');
  });
});

describe('5b. a full cap in flight waits (M16-14b part 2)', () => {
  it('the next request waits for a place instead of answering busy, and goes when an answer ends', async () => {
    const pace = new GooglePace({ inFlight: 1, waitMs: 5_000 });
    const r = rig({ pace });
    r.fake.will({ kind: 'hang' });
    const a = r.send(r.message('gclid', { eventId: 'ev_google_wait_1_00000000' }));
    await vi.waitFor(() => expect(r.fake.hanging()).toBe(1));
    const b = r.send(r.message('gclid', { eventId: 'ev_google_wait_2_00000000' }));
    r.fake.release();
    expect((await a).kind).toBe('taken');
    expect((await b).kind, 'no busy: it waited for the place').toBe('taken');
    expect(pace.inFlight()).toBe(0);
  });
});

describe('6. the access token and the connection', () => {
  it('access not ok: its answer, and no request', async () => {
    const r = rig();
    r.access.value = { kind: 'access_expired', code: 'no_permission' };
    expect(await r.send(r.message('gclid'))).toEqual({ kind: 'access_expired', code: 'no_permission' });
    r.access.value = { kind: 'busy', retryAt: null };
    expect(await r.send(r.message('gclid'))).toEqual({ kind: 'busy', retryAt: null, taken: 'no' });
    r.access.value = { kind: 'unusable' };
    expect(await codeOf(r.send(r.message('gclid')))).toBe('unusable');
    r.access.value = () => {
      throw new Error(`token source failed ${GOOGLE_TOKEN}`);
    };
    const e = await thrown(r.send(r.message('gclid')));
    expect(errorText(e)).not.toContain(GOOGLE_TOKEN);
    expect(r.fake.requests()).toBe(0);
  });

  it('no connection, no active account, another reference, a malformed account number: unusable, no request, no token asked', async () => {
    const r = rig();
    expect(await codeOf(r.send(r.message('gclid'), { connection: null }))).toBe('unusable');
    r.account.value = undefined;
    expect(await codeOf(r.send(r.message('gclid')))).toBe('unusable');
    r.account.value = { customerId: CUSTOMER, loginCustomerId: null, secretRef: 'ref-other' as SecretRef };
    expect(await codeOf(r.send(r.message('gclid')))).toBe('unusable');
    r.account.value = { customerId: '123-456-7890', loginCustomerId: null, secretRef: REF };
    expect(await codeOf(r.send(r.message('gclid')))).toBe('unusable');
    expect(r.tokenAsks).toBe(0);
    expect(r.fake.requests()).toBe(0);
  });
});

describe('7. age, time, abort, deadline', () => {
  it('a click id: 90 days; a hash alone: 63 days; refused event_too_old before any request', async () => {
    const r = rig();
    const at = (ms: number) => new Date(r.clock.now().getTime() - ms);
    expect((await r.send(r.message('gclid', { eventTime: at(90 * DAY - MIN) }))).kind).toBe('taken');
    expect(await r.send(r.message('gclid', { eventTime: at(90 * DAY + MIN) }))).toEqual({
      kind: 'refused',
      code: 'event_too_old',
    });
    expect(
      (await r.send(r.message(null, { eventId: 'ev_google_hash_age_00000', eventTime: at(63 * DAY - MIN) })))
        .kind,
    ).toBe('taken');
    expect(await r.send(r.message(null, { eventTime: at(63 * DAY + MIN) }))).toEqual({
      kind: 'refused',
      code: 'event_too_old',
    });
    expect(r.fake.ingests()).toBe(2);
    expect(GOOGLE_LIMITS.gclid?.eventMaxAgeMs).toBe(90 * DAY);
    expect(GOOGLE_MATCH_KEYS.phoneSha256).toEqual({
      eventMaxAgeMs: 63 * DAY,
      clickMaxAgeMs: null,
      repeat: { kind: 'always' },
    });
  });

  it('more than five minutes ahead is refused; an aborted signal sends nothing; our own deadline ends a hang', async () => {
    const r = rig({ timeoutMs: 40 });
    expect(
      await r.send(r.message('gclid', { eventTime: new Date(r.clock.now().getTime() + 6 * MIN) })),
    ).toEqual({
      kind: 'refused',
      code: 'event_in_future',
    });
    const ac = new AbortController();
    ac.abort();
    expect(await r.send(r.message('gclid'), { signal: ac.signal })).toEqual({ kind: 'no_answer' });
    expect(r.fake.requests()).toBe(0);
    r.fake.will({ kind: 'hang' });
    expect(await r.send(r.message('gclid'))).toEqual({ kind: 'no_answer' });
    expect(r.fake.hanging()).toBe(0);
    expect(r.pace.inFlight()).toBe(0);
  });
});

describe('8. the correction to value 0', () => {
  it('the same body with value 0 and the same currency, never validateOnly; 200 is accepted ("Google was asked")', async () => {
    const r = rig();
    const m = r.message('gclid', { value: 99, currency: 'AED', phoneSha256: HASH_P });
    await r.send(m);
    const first = structuredClone(event(r));
    expect(await r.correct(m)).toEqual({ kind: 'accepted' });
    expect(event(r)).toEqual({ ...first, conversionValue: 0, currency: 'AED' });
    expect('validateOnly' in r.fake.lastBody()).toBe(false);
    expect(r.fake.counted(ACTION, EVENT)).toBe(1);
  });

  it('nothing to correct without a value; never in test mode', async () => {
    const r = rig();
    expect(await codeOf(r.correct(r.message('gclid')))).toBe('invalid_message');
    expect(await codeOf(r.correct(r.message('gclid', { value: 1, currency: 'AED' }), { mode: 'test' }))).toBe(
      'not_supported',
    );
    expect(r.fake.requests()).toBe(0);
  });
});

describe('9. seams and leaks', () => {
  it('test seams are refused in production; a seam to another host than https or this machine is unusable', () => {
    const base = {
      clock: new TestClock(START),
      pace: new GooglePace(),
      account: async () => undefined,
      accessToken: async () => ({ kind: 'unusable' }) as const,
    };
    for (const env of ['production', 'staging', '']) {
      vi.stubEnv('NODE_ENV', env);
      expect(() => createGoogleSender({ ...base, testSeams: { baseUrl: GOOGLE_FAKE_BASE } })).toThrow(
        'adresults: refused_in_production',
      );
    }
    vi.stubEnv('NODE_ENV', 'test');
    expect(() => createGoogleSender({ ...base, testSeams: { baseUrl: 'http://10.0.0.1' } })).toThrow(
      'adresults: unusable',
    );
  });

  it("Google's real address is production only: without seams the sender is refused in development, test and unset", () => {
    const base = {
      clock: new TestClock(START),
      pace: new GooglePace(),
      account: async () => undefined,
      accessToken: async () => ({ kind: 'unusable' }) as const,
    };
    for (const env of ['development', 'test', '']) {
      vi.stubEnv('NODE_ENV', env);
      expect(() => createGoogleSender(base)).toThrow('adresults: refused_outside_production');
    }
    vi.stubEnv('NODE_ENV', 'test');
  });

  it('no token, account number, click id, hash or Google text in any answer, error or output', async () => {
    const out = watchOutput();
    const texts: string[] = [];
    try {
      const r = rig({ loginCustomerId: MANAGER });
      const m = r.message('gclid', { emailSha256: HASH_E, value: 5, currency: 'AED' });
      const replies: GoogleReply[] = [
        errorReply(400, 'INVALID_ARGUMENT', { violations: [`${GOOGLE_TEXT} ${ID.gclid} ${HASH_E}`] }),
        errorReply(403, 'PERMISSION_DENIED', { infoReason: 'SERVICE_DISABLED' }),
        errorReply(500, 'INTERNAL'),
        { kind: 'reply', status: 200, body: { requestId: `${GOOGLE_TEXT} ${CUSTOMER}` } },
      ];
      for (const reply of replies) {
        r.fake.will(reply);
        try {
          texts.push(JSON.stringify(await r.send(m)));
        } catch (e) {
          texts.push(errorText(e));
        }
      }
      r.account.value = undefined;
      texts.push(errorText(await thrown(r.send(m))));
    } finally {
      out.stop();
    }
    const all = `${texts.join('\n')}\n${out.text()}`;
    expect(all).toContain('unreadable');
    for (const secret of [
      GOOGLE_TOKEN,
      CUSTOMER,
      MANAGER,
      ID.gclid,
      HASH_E,
      GOOGLE_TEXT,
      ...Object.values(PLANTED),
    ])
      expect(all).not.toContain(secret);
    expect(out.text()).toBe('');
  });
});

describe('10. the port contract over the fake', () => {
  const harnessOf = (r: Rig): AdResultsHarness => {
    const sender: AdResultSender = {
      platform: 'google',
      limits: r.sender.limits,
      ...(r.sender.matchKeys ? { matchKeys: r.sender.matchKeys } : {}),
      send: (m, o) => r.send(m, { mode: o.mode, signal: o.signal }),
      check: (id, o) => r.check(id, { signal: o.signal }),
    };
    return {
      sender,
      clock: r.clock,
      target: ACTION,
      will: (...b) => r.fake.will(...b.map((x) => replyOf(x, r.clock.now()))),
      checkWill: (...b) => r.fake.statusWill(...b.map(statusReplyOf)),
      expireAccess: r.fake.expireAccess,
      reconnect: r.fake.reconnect,
      block: r.fake.block,
      release: r.fake.release,
      hanging: r.fake.hanging,
      settleTaken: r.fake.settleTaken,
      lastId: r.fake.lastId,
      counted: r.fake.counted,
      requests: r.fake.requests,
      answersLater: true,
    };
  };
  // `daily_limit` with scope `account`: Google documents only per-project limits, and the adapter says `app` for every per-day limit
  // until the engine items for `account` are built (TASKS-M16, M16-14b)
  const notForGoogle = (name: string) => name.startsWith('daily_limit, scope account');
  for (const c of adResultsContract.filter((x) => !notForGoogle(x.name)))
    it(c.name, async () => c.run(harnessOf(rig())));

  it('the adapter carries the id kinds and hashes of the decisions and no other', () => {
    const r = rig();
    expect(Object.keys(r.sender.limits).sort()).toEqual(['gbraid', 'gclid', 'wbraid']);
    expect(Object.keys(r.sender.matchKeys ?? {}).sort()).toEqual(['emailSha256', 'phoneSha256']);
    expect(typeof r.sender.check).toBe('function');
    expect(typeof r.sender.correct).toBe('function');
  });
});
