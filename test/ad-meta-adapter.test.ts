// M16-13a part 1: the Meta adapter of the ad results port (src/platform/adresults/meta.ts, meta-errors.ts), written from the outline
// (.local/m16-plans/m16-13a1-outline.md) and the decisions (m16-13a-decisions.md), not from the code. Everything runs on a local
// fake of Meta (test/support/meta-events-fake.ts) that fails the test when any other host is called. No database, no network.
//   1  exact body per case (an extra key fails)        6  no token, id or Meta text in errors, answers or logs
//   2  the lead id digit for digit                      7  unusable: purpose, connection, account, secret; seams refused in production
//   3  the token only where it may be                   8  age, future, abort, timeout
//   4  every Meta error to its answer, and the waits    9  the port contract over the fake
//   5  a 2xx that does not say "1 received" is not known  10 the token check
// Not covered: Meta itself (nothing here proves what Meta does with the event), a real timeout of 10 s (a short one is used), the
// hash-only message and `daily_limit` (they arrive with M16-12a part 2b).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AdResultAnswer,
  type AdResultSender,
  AdResultsError,
  checkMetaToken,
  classifyMetaError,
  createMetaSender,
  META_API_VERSION,
  META_GRAPH_HOST,
  META_LIMITS,
  metaRetryAt,
  type PlatformIdKind,
  SIMULATED_LIMITS,
} from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type AdResultsHarness, adResultsContract, PLANTED } from './support/adresults-contract.ts';
import {
  DATASETS,
  errorReply,
  FAKE_BASE,
  META_TEXT,
  META_TRACE,
  metaFake,
  replyOf,
  TOKEN,
  WABA,
  watchOutput,
} from './support/meta-events-fake.ts';
import {
  BAD_REF,
  CONN,
  HASH_E,
  HASH_P,
  ID,
  LEAD_SOURCE,
  lastEventOf,
  type MetaRig,
  metaRig,
  REF,
  START,
  scenarios,
} from './support/meta-rig.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const rigs: MetaRig[] = [];
const rig = (o: Parameters<typeof metaRig>[1] = {}): MetaRig => {
  const r = metaRig(createMetaSender, o);
  rigs.push(r);
  return r;
};
afterEach(() => {
  for (const r of rigs.splice(0)) {
    r.fake.assertClean();
    r.dispose();
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const keys = (o: unknown): string[] => Object.keys(o as object).sort();
const rawData = (r: MetaRig): string => r.fake.lastForm()?.get('data') ?? '';
/** the text of an error with everything that could hold a value: name, message, stack, cause, own fields */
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
  return undefined;
};
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await thrown(p);
  if (!(e instanceof AdResultsError)) throw new Error(`expected an AdResultsError, got ${String(e)}`);
  expect(e.message).toBe(`adresults: ${e.code}`);
  expect(e.cause).toBeUndefined();
  return e.code;
};

describe('1. the exact body of each request', () => {
  it("the constants: Meta's one host, one version in one place, the limits of the plan", () => {
    expect(META_GRAPH_HOST).toBe('https://graph.facebook.com');
    expect(META_API_VERSION).toBe('v27.0');
    expect(META_LIMITS).toEqual(SIMULATED_LIMITS.meta);
  });

  it('lead form: a form with data and access_token only; one event with exactly these keys; the custom data of the CRM payload', async () => {
    const r = rig();
    const m = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() - 3_600_000 + 123) });
    expect(await r.send(m)).toEqual({ kind: 'accepted' });
    const call = r.fake.calls.at(-1);
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.results}/events`);
    expect(keys(Object.fromEntries(r.fake.lastForm() ?? []))).toEqual(['access_token', 'data']);
    const e = lastEventOf(r);
    expect(keys(e)).toEqual([
      'action_source',
      'custom_data',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(e.event_name).toBe('QualifiedLead');
    expect(e.event_id).toBe((m as { eventId: string }).eventId);
    expect(e.event_time, 'Unix seconds, whole').toBe(Math.floor(m.eventTime.getTime() / 1000));
    expect(e.action_source).toBe('system_generated');
    expect(keys(e.user_data)).toEqual(['lead_id']);
    expect(e.custom_data).toEqual({ event_source: 'crm', lead_event_source: LEAD_SOURCE });
  });

  it('lead form with hashes and a value: em and ph in user_data, value and currency in custom_data, nothing more', async () => {
    const r = rig();
    await r.send(
      r.message('metaLeadId', { value: 250.5, currency: 'AED', phoneSha256: HASH_P, emailSha256: HASH_E }),
    );
    const e = lastEventOf(r);
    expect(keys(e.user_data)).toEqual(['em', 'lead_id', 'ph']);
    expect((e.user_data as Record<string, unknown>).em).toBe(HASH_E);
    expect((e.user_data as Record<string, unknown>).ph).toBe(HASH_P);
    expect(e.custom_data).toEqual({
      event_source: 'crm',
      lead_event_source: LEAD_SOURCE,
      value: 250.5,
      currency: 'AED',
    });
    await scenarios.exactKeysOfTheLeadForm(r);
  });

  it('only the hashes the message has go: one of the two, or none', async () => {
    const r = rig();
    await r.send(r.message('metaLeadId', { phoneSha256: HASH_P }));
    expect(keys(lastEventOf(r).user_data)).toEqual(['lead_id', 'ph']);
    await r.send(r.message('metaLeadId', { emailSha256: HASH_E }));
    expect(keys(lastEventOf(r).user_data)).toEqual(['em', 'lead_id']);
  });

  it('website lead (fbc): a non-web event, not the CRM payload: no event_source, no lead_event_source, no page, no browser', async () => {
    const r = rig();
    await r.send(r.message('fbc'));
    const e = lastEventOf(r);
    expect(keys(e)).toEqual(['action_source', 'event_id', 'event_name', 'event_time', 'user_data']);
    expect(e.action_source).toBe('system_generated');
    expect(e.user_data).toEqual({ fbc: ID.fbc });
    expect(rawData(r)).not.toMatch(/event_source|lead_event_source/);
    await r.send(r.message('fbc', { value: 10, currency: 'INR', emailSha256: HASH_E, phoneSha256: HASH_P }));
    const withValue = lastEventOf(r);
    expect(keys(withValue)).toEqual([
      'action_source',
      'custom_data',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(keys(withValue.user_data)).toEqual(['em', 'fbc', 'ph']);
    expect(withValue.custom_data).toEqual({ value: 10, currency: 'INR' });
    expect(rawData(r)).not.toMatch(/event_source|lead_event_source/);
  });

  it('WhatsApp click ad (ctwa_clid): business_messaging over whatsapp, the account id and the click id, never a hash', async () => {
    const r = rig();
    await r.send(r.message('ctwaClid', { phoneSha256: HASH_P, emailSha256: HASH_E }));
    expect(r.fake.calls.at(-1)?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.whatsapp}/events`);
    const e = lastEventOf(r);
    expect(keys(e).filter((k) => k !== 'custom_data')).toEqual([
      'action_source',
      'event_id',
      'event_name',
      'event_time',
      'messaging_channel',
      'user_data',
    ]);
    expect(e.action_source).toBe('business_messaging');
    expect(e.messaging_channel).toBe('whatsapp');
    expect(e.user_data).toEqual({ whatsapp_business_account_id: WABA, ctwa_clid: ID.ctwa });
    expect(rawData(r), 'never a hash on WhatsApp').not.toMatch(HASH_P);
    expect(rawData(r)).not.toMatch(HASH_E);
    // without a value there is no custom data worth the name
    const c = e.custom_data as Record<string, unknown> | undefined;
    expect(c === undefined || keys(c).length === 0).toBe(true);
    await r.send(r.message('ctwaClid', { value: 99, currency: 'AED' }));
    expect(lastEventOf(r).custom_data).toEqual({ value: 99, currency: 'AED' });
  });

  it('the request goes to the dataset of its connection: live, test and WhatsApp apart', async () => {
    const r = rig();
    await r.send(r.message('metaLeadId'));
    expect(r.fake.calls.at(-1)?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.results}/events`);
    await r.send(r.message('metaLeadId'), { mode: 'test' });
    expect(r.fake.calls.at(-1)?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.test}/events`);
  });

  it('never in any request: partner_agent, data_processing_options, external_id, IP, browser, test_event_code, consent, fbp, a page', async () => {
    const r = rig();
    for (const kind of ['metaLeadId', 'fbc', 'ctwaClid'] as const) {
      await r.send(r.message(kind, { consent: 'granted', value: 1, currency: 'AED', phoneSha256: HASH_P }));
      const raw = r.fake.calls.at(-1)?.body ?? '';
      const decoded = decodeURIComponent(raw.replaceAll('+', ' '));
      for (const forbidden of [
        'partner_agent',
        'data_processing_options',
        'external_id',
        'client_ip_address',
        'client_user_agent',
        'test_event_code',
        'consent',
        'fbp',
        'event_source_url',
      ])
        expect(decoded, `${kind}: ${forbidden}`).not.toContain(forbidden);
      expect(keys(Object.fromEntries(r.fake.lastForm() ?? [])), 'no top-level field but these').toEqual([
        'access_token',
        'data',
      ]);
    }
  });

  it('a message outside the closed type, with plain contact data, never leaves', async () => {
    const r = rig();
    const before = r.fake.requests();
    for (const over of [
      { name: PLANTED.name },
      { phone: PLANTED.phone },
      { email: PLANTED.email },
      { phoneSha256: PLANTED.phone },
    ]) {
      expect(await codeOf(r.send(r.message('metaLeadId', over)))).toBe('invalid_message');
    }
    expect(r.fake.requests()).toBe(before);
  });
});

describe('1b. a result with only hashes (M16-13a part 2)', () => {
  it('goes as a non-web event: exactly its keys, system_generated, the two hashes, never the CRM payload', async () => {
    const r = rig();
    const m = r.message('metaLeadId', {
      value: 99,
      currency: 'AED',
      phoneSha256: HASH_P,
      emailSha256: HASH_E,
    });
    const { metaLeadId: _id, ...hashOnly } = m as unknown as Record<string, unknown>;
    expect(await r.send(hashOnly as never)).toEqual({ kind: 'accepted' });
    const e = lastEventOf(r);
    expect(keys(e)).toEqual([
      'action_source',
      'custom_data',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(e.action_source).toBe('system_generated');
    expect(e.user_data).toEqual({ em: HASH_E, ph: HASH_P });
    expect(keys(e.custom_data), 'only the value and its currency').toEqual(['currency', 'value']);
    expect(JSON.stringify(e)).not.toMatch(/event_source|lead_event_source|lead_id/);
    expect(keys(Object.fromEntries(r.fake.lastForm() ?? []))).toEqual(['access_token', 'data']);
  });

  it('with one hash only the user_data holds that one; with none it is refused as invalid and nothing leaves', async () => {
    const r = rig();
    const base = {
      eventId: 'ev_hash_one_000001',
      target: 'QualifiedLead',
      eventTime: new Date(r.clock.now().getTime() - 3_600_000),
    };
    expect(await r.send({ ...base, phoneSha256: HASH_P } as never)).toEqual({ kind: 'accepted' });
    expect(lastEventOf(r).user_data).toEqual({ ph: HASH_P });
    const before = r.fake.requests();
    await expect(r.send({ ...base, eventId: 'ev_hash_none_000002' } as never)).rejects.toMatchObject({
      code: 'invalid_message',
    });
    expect(r.fake.requests()).toBe(before);
  });

  it('never goes over a WhatsApp connection: no request', async () => {
    const r = rig();
    const before = r.fake.requests();
    const m = {
      eventId: 'ev_hash_wa_000003',
      target: 'QualifiedLead',
      eventTime: new Date(r.clock.now().getTime() - 3_600_000),
      phoneSha256: HASH_P,
    };
    // `unusable` (the connection does not fit the message) or `not_supported`: either way nothing leaves
    await expect(
      r.send(m as never, { connection: { id: CONN.whatsapp, secretRef: REF } }),
    ).rejects.toBeInstanceOf(AdResultsError);
    expect(r.fake.requests()).toBe(before);
  });
});

describe('1c. the real address is production’s alone (M16-13a part 2)', () => {
  const seamless = () => ({
    clock: new TestClock(START),
    leadEventSource: 'CRM',
    account: async () => ({ datasetId: DATASETS.results, purpose: 'results' as const, secretRef: REF }),
    secrets: { reveal: async () => TOKEN },
  });
  it.each(['development', 'test', undefined])(
    'NODE_ENV %s: no sender and no token check without a test seam; no request is made',
    async (env) => {
      const fake = metaFake(new TestClock(START));
      const was = process.env.NODE_ENV;
      try {
        if (env === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = env;
        expect(() => createMetaSender(seamless())).toThrowError(
          expect.objectContaining({ code: 'refused_outside_production' }),
        );
        await expect(
          checkMetaToken({ datasetId: DATASETS.results, token: TOKEN, clock: new TestClock(START) }),
        ).rejects.toMatchObject({
          code: 'refused_outside_production',
        });
      } finally {
        if (was === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = was;
      }
      expect(fake.calls).toHaveLength(0);
      fake.assertClean();
      fake.uninstall();
    },
  );
});

describe('2. the lead id, digit for digit', () => {
  it('15, 17 and 22 digits arrive as the same digits, unquoted', async () => {
    await scenarios.leadIdDigitForDigit(rig());
  });

  it('a lead id with a leading zero is invalid_message and nothing leaves', async () => {
    const r = rig();
    for (const id of ['0123456789012345', '00', '0']) {
      expect(await codeOf(r.send(r.message('metaLeadId', { metaLeadId: id })))).toBe('invalid_message');
    }
    expect(r.fake.requests()).toBe(0);
  });

  it('the id kinds that are text (fbc, ctwa_clid) arrive as they are, case and all', async () => {
    const r = rig();
    await r.send(r.message('fbc'));
    expect(r.fake.lastId()).toBe(ID.fbc);
    await r.send(r.message('ctwaClid'));
    expect(r.fake.lastId()).toBe(ID.ctwa);
  });
});

describe('3. the token only where it may be', () => {
  it('an event request: in the form body (access_token) only; not in the address, any header or the event', async () => {
    await scenarios.tokenOnlyInTheBody(rig());
  });

  it('it is read from the store for this connection, once per send, never kept', async () => {
    const r = rig();
    await r.send(r.message('metaLeadId'));
    expect(r.reveals).toEqual([REF]);
    r.tokens.set(REF, 'anothersynthetictokenlettersonlyabcdef');
    await r.send(r.message('metaLeadId'));
    expect(r.reveals).toEqual([REF, REF]);
    expect(r.fake.lastForm()?.get('access_token'), 'the new value: nothing was kept').toBe(
      'anothersynthetictokenlettersonlyabcdef',
    );
  });

  it('the token check: Authorization: Bearer only; a GET with no body; not in the address', async () => {
    const r = rig();
    expect(
      await checkMetaToken({
        datasetId: DATASETS.results,
        token: TOKEN,
        clock: r.clock,
        testSeams: { fetch: r.fake.fetch, baseUrl: FAKE_BASE },
      }),
    ).toBe('connected');
    const call = r.fake.calls.at(-1);
    expect(call?.method).toBe('GET');
    expect(call?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.results}?fields=id,name`);
    expect(call?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call?.body).toBeNull();
    expect(call?.url).not.toContain(TOKEN);
    for (const [name, value] of Object.entries(call?.headers ?? {}))
      if (name !== 'authorization') expect(value).not.toContain(TOKEN);
  });
});

describe('4. every Meta error to its answer', () => {
  const now = () => new Date('2036-05-05T10:00:00Z');
  type Row = [string, ReturnType<typeof errorReply>, AdResultAnswer | ((n: Date) => AdResultAnswer)];
  const expired: AdResultAnswer = { kind: 'access_expired', code: 'expired' };
  const noPermission: AdResultAnswer = { kind: 'access_expired', code: 'no_permission' };
  const notFound: AdResultAnswer = { kind: 'access_expired', code: 'not_found' };
  const busyNo: AdResultAnswer = { kind: 'busy', retryAt: null, taken: 'no' };
  const busyMaybe: AdResultAnswer = { kind: 'busy', retryAt: null, taken: 'maybe' };
  const refused = (code: string): AdResultAnswer => ({ kind: 'refused', code });
  const rows: Row[] = [
    ['190', errorReply(400, 190), expired],
    ['190/463', errorReply(400, 190, 463), expired],
    ['190/458', errorReply(400, 190, 458), expired],
    ['190/492', errorReply(400, 190, 492), expired],
    ['102', errorReply(400, 102), expired],
    ['HTTP 401 with no code', errorReply(401), expired],
    ['3', errorReply(400, 3), noPermission],
    ['10', errorReply(400, 10), noPermission],
    ['200', errorReply(400, 200), noPermission],
    ['210', errorReply(403, 210), noPermission],
    ['250', errorReply(400, 250), noPermission],
    ['299', errorReply(400, 299), noPermission],
    ['200/5258001 (the app disrupted)', errorReply(400, 200, 5258001), noPermission],
    ['100/33', errorReply(400, 100, 33), noPermission],
    ['HTTP 403 with no code', errorReply(403), noPermission],
    ['803', errorReply(400, 803), notFound],
    ['HTTP 404 with no code', errorReply(404), notFound],
    [
      '200/5258005 is a block of the app, not an access problem',
      errorReply(400, 200, 5258005),
      { kind: 'blocked' },
    ],
    ['368', errorReply(400, 368), { kind: 'blocked' }],
    ['1404078', errorReply(400, 1404078), { kind: 'blocked' }],
    ['2859015', errorReply(400, 2859015), { kind: 'blocked' }],
    ['1404163', errorReply(400, 1404163), { kind: 'blocked' }],
    ['4', errorReply(400, 4), busyNo],
    ['17', errorReply(400, 17), busyNo],
    ['17/2446079', errorReply(400, 17, 2446079), busyNo],
    ['32', errorReply(400, 32), busyNo],
    ['341', errorReply(400, 341), busyNo],
    ['613', errorReply(400, 613), busyNo],
    ['613/1487742', errorReply(400, 613, 1487742), busyNo],
    ...Array.from({ length: 15 }, (_, i): Row => [`${80000 + i}`, errorReply(400, 80000 + i), busyNo]),
    ['HTTP 429 with no code', errorReply(429), busyNo],
    [
      'HTTP 503 with Retry-After: certainly not counted',
      errorReply(503, undefined, undefined, { 'retry-after': '30' }),
      (n) => ({ kind: 'busy', retryAt: new Date(n.getTime() + 30_000), taken: 'no' }),
    ],
    ['1: Meta may have counted it', errorReply(500, 1), busyMaybe],
    ['2', errorReply(500, 2), busyMaybe],
    ['code 1 on an HTTP 400', errorReply(400, 1), busyMaybe],
    ['HTTP 500', errorReply(500), busyMaybe],
    ['HTTP 502', errorReply(502), busyMaybe],
    ['HTTP 503 without Retry-After', errorReply(503), busyMaybe],
    ['HTTP 504', errorReply(504), busyMaybe],
    ['100 (other): final, the number is kept', errorReply(400, 100), refused('100')],
    ['100 with a subcode', errorReply(400, 100, 2804009), refused('100_2804009')],
    ['an unknown code', errorReply(400, 9999), refused('9999')],
    ['an unknown code with a subcode', errorReply(400, 105, 77), refused('105_77')],
    ['HTTP 400 with no code', errorReply(400), refused('http_400')],
    ['HTTP 418 with no code', errorReply(418), refused('http_418')],
  ];

  it.each(rows)('%s', async (_name, reply, expected) => {
    const r = rig();
    r.fake.will(reply);
    const answer = await r.send(r.message('metaLeadId'));
    const want = typeof expected === 'function' ? expected(now()) : expected;
    expect(answer).toEqual(want);
    // Meta's own words never reach the answer
    const text = JSON.stringify(answer);
    for (const secret of [META_TEXT, META_TRACE, TOKEN, ID.lead17]) expect(text).not.toContain(secret);
    expect(r.fake.requests(), 'one request, no retry of our own').toBe(1);
  });

  it('classifyMetaError, by itself: the same table without the network', () => {
    expect(classifyMetaError(400, 190, undefined)).toEqual({ kind: 'expired' });
    expect(classifyMetaError(400, 368, undefined)).toEqual({ kind: 'blocked' });
    expect(classifyMetaError(400, 200, 5258005)).toEqual({ kind: 'blocked' });
    expect(classifyMetaError(400, 4, undefined).kind).toBe('rate_limited');
    expect(classifyMetaError(500, undefined, undefined)).toMatchObject({
      kind: 'temporary',
      certainlyNot: false,
    });
    expect(classifyMetaError(400, 100, undefined)).toEqual({ kind: 'refused', code: '100' });
  });

  describe('the time to wait', () => {
    const at = (ms: number) => new Date(now().getTime() + ms);
    const wait = async (headers: Record<string, string>, status = 429) => {
      const r = rig();
      r.fake.will(errorReply(status, status === 429 ? 4 : 1, undefined, headers));
      const a = await r.send(r.message('metaLeadId'));
      if (a.kind !== 'busy') throw new Error(`expected busy, got ${a.kind}`);
      return a.retryAt;
    };
    const bucu = (minutes: number) =>
      JSON.stringify({
        '6000': [
          {
            type: 'ads_management',
            call_count: 90,
            total_cputime: 9,
            total_time: 9,
            estimated_time_to_regain_access: minutes,
          },
        ],
      });
    const adUsage = (seconds: number) =>
      JSON.stringify({ acc_id_util_pct: 99, reset_time_duration: seconds, ads_api_access_tier: 'standard' });

    it('Retry-After in seconds and as an HTTP date', async () => {
      expect(await wait({ 'retry-after': '120' })).toEqual(at(120_000));
      expect(await wait({ 'retry-after': at(90_000).toUTCString() })).toEqual(at(90_000));
    });
    it('the usage headers: minutes of the business header (both of its names), seconds of the ad account header', async () => {
      expect(await wait({ 'x-business-use-case-usage': bucu(15) })).toEqual(at(15 * MIN));
      expect(await wait({ 'x-business-use-case': bucu(20) })).toEqual(at(20 * MIN));
      expect(await wait({ 'x-ad-account-usage': adUsage(300) })).toEqual(at(300_000));
    });
    it('the largest wins, and never more than 24 hours', async () => {
      expect(
        await wait({
          'retry-after': '60',
          'x-business-use-case-usage': bucu(15),
          'x-ad-account-usage': adUsage(300),
        }),
      ).toEqual(at(15 * MIN));
      expect(await wait({ 'retry-after': '864000' })).toEqual(at(DAY));
      expect(await wait({ 'x-business-use-case-usage': bucu(5000) })).toEqual(at(DAY));
    });
    it('none, or unreadable: null (the engine waits its own time); a 5xx with a header carries it too', async () => {
      expect(await wait({})).toBeNull();
      expect(
        await wait({
          'retry-after': 'soon',
          'x-business-use-case-usage': 'not json',
          'x-ad-account-usage': '{}',
        }),
      ).toBeNull();
      expect(await wait({ 'retry-after': '-5' })).toBeNull();
      expect(await wait({ 'retry-after': '45' }, 500)).toEqual(at(45_000));
    });
    it('metaRetryAt by itself, with the clock it is given', () => {
      expect(metaRetryAt(new Headers({ 'retry-after': '10' }), now())).toEqual(at(10_000));
      expect(metaRetryAt(new Headers(), now())).toBeNull();
    });
  });
});

describe('5. an answer that does not say it was received is not known', () => {
  it('a 2xx without events_received = 1 (none, 0, 2, not JSON, empty): no_answer, never accepted, never refused', async () => {
    await scenarios.twoXxWithoutEventsReceivedIsNotAccepted(rig());
  });

  it('a 5xx or code 1 or 2 is busy with taken maybe, never refused', async () => {
    await scenarios.serverErrorIsNotRefused(rig());
  });

  it('a 2xx that also carries an error object, and a 2xx with events_received as text, are not accepted', async () => {
    const r = rig();
    for (const body of [
      { events_received: '1' },
      { events_received: 1.5 },
      { events_received: true },
      [],
      null,
    ]) {
      r.fake.will({ kind: 'reply', status: 200, body });
      expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    }
  });

  it('a body larger than 64 KB: a 2xx is no_answer even with events_received = 1; an error is classified by its status', async () => {
    const r = rig();
    const pad = 'x'.repeat(70 * 1024);
    r.fake.will({ kind: 'reply', status: 200, body: { events_received: 1, pad } });
    expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    r.fake.will({ kind: 'reply', status: 429, body: { error: { code: 4, message: pad } } });
    expect(await r.send(r.message('metaLeadId'))).toMatchObject({ kind: 'busy', taken: 'no' });
    r.fake.will({ kind: 'reply', status: 500, body: pad });
    expect(await r.send(r.message('metaLeadId'))).toMatchObject({ kind: 'busy', taken: 'maybe' });
    r.fake.will({ kind: 'reply', status: 400, body: pad });
    expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'refused', code: 'http_400' });
  });

  it('a network error, a dropped connection and a lost answer: no_answer, never a refusal', async () => {
    const r = rig();
    r.fake.will({ kind: 'drop' }, { kind: 'lose' });
    expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
  });

  it('a redirect is not followed and the token goes nowhere else', async () => {
    await scenarios.redirectIsNotFollowed(rig());
  });
});

describe('6. nothing of ours or of Meta leaks into an error, an answer or a log', () => {
  const planted = () => [
    TOKEN,
    ID.lead17,
    ID.lead22,
    ID.fbc,
    ID.ctwa,
    HASH_P,
    HASH_E,
    META_TEXT,
    META_TRACE,
    ...Object.values(PLANTED),
  ];

  it('every error the adapter throws is its code alone', async () => {
    const r = rig();
    const bad = async (p: Promise<unknown>, code: string) => {
      const e = await thrown(p);
      expect(e).toBeInstanceOf(AdResultsError);
      expect((e as AdResultsError).code).toBe(code);
      const text = errorText(e);
      for (const v of planted()) expect(text, code).not.toContain(v);
    };
    await bad(
      r.send(r.message('metaLeadId', { name: PLANTED.name, metaLeadId: ID.lead22 })),
      'invalid_message',
    );
    await bad(r.send(r.message('metaLeadId', { metaLeadId: `0${ID.lead17}` })), 'invalid_message');
    await bad(
      r.send({
        ...r.message('metaLeadId'),
        metaLeadId: undefined,
        gclid: 'synthetic-gclid-letters',
      } as never),
      'not_supported',
    );
    await bad(r.send(r.message('metaLeadId'), { connection: null }), 'unusable');
    r.accounts.set(CONN.results, { datasetId: DATASETS.results, purpose: 'results', secretRef: BAD_REF });
    await bad(
      r.send(r.message('metaLeadId'), { connection: { id: CONN.results, secretRef: BAD_REF } }),
      'unusable',
    );
    await bad(
      r.send(r.message('metaLeadId'), { connection: { id: CONN.whatsapp, secretRef: REF } }),
      'unusable',
    );
    r.accounts.set(CONN.results, undefined);
    await bad(r.send(r.message('metaLeadId', { phoneSha256: HASH_P })), 'unusable');
    expect(r.fake.requests()).toBe(0);
  });

  it('every answer to a Meta error holds numbers and our own words only; nothing is logged', async () => {
    const watch = watchOutput();
    try {
      const r = rig();
      const replies = [
        errorReply(400, 190),
        errorReply(400, 10),
        errorReply(400, 368),
        errorReply(400, 4, undefined, { 'retry-after': '5' }),
        errorReply(500, 1),
        errorReply(400, 100, 77),
        errorReply(418),
      ];
      for (const reply of replies) {
        r.fake.will(reply);
        const text = JSON.stringify(await r.send(r.message('metaLeadId', { phoneSha256: HASH_P })));
        for (const v of planted()) expect(text).not.toContain(v);
      }
      r.fake.will({ kind: 'drop', message: `socket closed ${TOKEN} ${ID.lead17} ${FAKE_BASE}` });
      const lost = JSON.stringify(await r.send(r.message('metaLeadId')));
      for (const v of planted()) expect(lost).not.toContain(v);
      // the secret store fails with the token in its own message: the adapter's error does not carry it
      r.accounts.set(CONN.results, { datasetId: DATASETS.results, purpose: 'results', secretRef: BAD_REF });
      const e = await thrown(
        r.send(r.message('metaLeadId'), { connection: { id: CONN.results, secretRef: BAD_REF } }),
      );
      for (const v of planted()) expect(errorText(e)).not.toContain(v);
    } finally {
      watch.stop();
    }
    expect(watch.text(), 'nothing is logged').toBe('');
  });

  it('the token check keeps and logs nothing either', async () => {
    const watch = watchOutput();
    try {
      const r = rig();
      for (const reply of [errorReply(400, 190), errorReply(500, 1)]) {
        r.fake.will(reply);
        const a = await checkMetaToken({
          datasetId: DATASETS.results,
          token: TOKEN,
          clock: r.clock,
          testSeams: { fetch: r.fake.fetch, baseUrl: FAKE_BASE },
        });
        for (const v of planted()) expect(String(a)).not.toContain(v);
      }
      r.fake.will({ kind: 'drop', message: `closed ${TOKEN}` });
      expect(
        await checkMetaToken({
          datasetId: DATASETS.results,
          token: TOKEN,
          clock: r.clock,
          testSeams: { fetch: r.fake.fetch, baseUrl: FAKE_BASE },
        }),
      ).toBe('unavailable');
    } finally {
      watch.stop();
    }
    expect(watch.text()).toBe('');
  });
});

describe('7. unusable: no request when the connection does not fit', () => {
  it.each([
    ['no connection for this turn', (r: MetaRig) => r.send(r.message('metaLeadId'), { connection: null })],
    [
      'the account of the connection is unknown',
      async (r: MetaRig) => {
        r.accounts.set(CONN.results, undefined);
        return r.send(r.message('metaLeadId'));
      },
    ],
    [
      'a live result over the test connection',
      (r: MetaRig) => r.send(r.message('metaLeadId'), { connection: { id: CONN.test, secretRef: REF } }),
    ],
    [
      'a test result over the live connection',
      (r: MetaRig) =>
        r.send(r.message('metaLeadId'), { mode: 'test', connection: { id: CONN.results, secretRef: REF } }),
    ],
    [
      'a lead form over the WhatsApp connection',
      (r: MetaRig) => r.send(r.message('metaLeadId'), { connection: { id: CONN.whatsapp, secretRef: REF } }),
    ],
    [
      'a website lead over the WhatsApp connection',
      (r: MetaRig) => r.send(r.message('fbc'), { connection: { id: CONN.whatsapp, secretRef: REF } }),
    ],
    [
      'a WhatsApp ad lead over the live connection',
      (r: MetaRig) => r.send(r.message('ctwaClid'), { connection: { id: CONN.results, secretRef: REF } }),
    ],
    [
      'a WhatsApp ad lead over a connection with no WhatsApp account',
      async (r: MetaRig) => {
        r.accounts.set(CONN.whatsapp, { datasetId: DATASETS.whatsapp, purpose: 'whatsapp' });
        return r.send(r.message('ctwaClid'));
      },
    ],
    [
      'the stored token cannot be read',
      async (r: MetaRig) => {
        r.accounts.set(CONN.results, { datasetId: DATASETS.results, purpose: 'results', secretRef: BAD_REF });
        return r.send(r.message('metaLeadId'), { connection: { id: CONN.results, secretRef: BAD_REF } });
      },
    ],
    [
      'the stored token is empty',
      async (r: MetaRig) => {
        r.tokens.set(REF, '');
        return r.send(r.message('metaLeadId'));
      },
    ],
  ])('%s', async (_name, run) => {
    const r = rig();
    expect(await codeOf(run(r))).toBe('unusable');
    expect(r.fake.requests()).toBe(0);
  });

  it('a token of another connection never meets this dataset: refused before the secret is read', async () => {
    const r = rig();
    const other = 'ref-meta-other-connection' as typeof REF;
    r.tokens.set(other, 'SyntheticOtherConnectionToken');
    const e = r.send(r.message('metaLeadId'), { connection: { id: CONN.results, secretRef: other } });
    expect(await codeOf(e)).toBe('unusable');
    expect(r.reveals).toEqual([]);
    expect(r.fake.requests()).toBe(0);
  });

  it('a WhatsApp ad lead in test mode never reaches the live WhatsApp dataset (there is no test dataset for it)', async () => {
    const r = rig();
    const e = await thrown(r.send(r.message('ctwaClid'), { mode: 'test' }));
    expect(e).toBeInstanceOf(AdResultsError);
    expect(r.fake.requests()).toBe(0);
  });

  it('the test address is refused unless NODE_ENV is development or test: for the sender and for the token check', async () => {
    const clock = new TestClock(START);
    const fake = metaFake(clock);
    try {
      vi.stubEnv('NODE_ENV', 'production');
      const sendOutcome = await thrown(
        (async () => {
          const sender = createMetaSender({
            clock,
            leadEventSource: LEAD_SOURCE,
            account: async () => ({ datasetId: DATASETS.results, purpose: 'results', secretRef: REF }),
            secrets: { reveal: async () => TOKEN },
            testSeams: { fetch: fake.fetch, baseUrl: FAKE_BASE },
          });
          await sender.send(
            {
              eventId: 'ev_production_seam_0001',
              target: 'QualifiedLead',
              eventTime: new Date(clock.now().getTime() - HOUR),
              metaLeadId: ID.lead17,
            },
            {
              mode: 'live',
              signal: new AbortController().signal,
              connection: { id: CONN.results, secretRef: REF },
            },
          );
        })(),
      );
      expect(sendOutcome).toBeInstanceOf(AdResultsError);
      expect((sendOutcome as AdResultsError).code).toBe('refused_in_production');
      const checkOutcome = await thrown(
        checkMetaToken({
          datasetId: DATASETS.results,
          token: TOKEN,
          clock,
          testSeams: { fetch: fake.fetch, baseUrl: FAKE_BASE },
        }),
      );
      expect(checkOutcome).toBeInstanceOf(AdResultsError);
      expect((checkOutcome as AdResultsError).code).toBe('refused_in_production');
      expect(fake.calls, 'nothing was called').toHaveLength(0);
      fake.assertClean();
    } finally {
      fake.uninstall();
    }
  });
});

describe('8. age, future, abort, timeout', () => {
  it('older than 7 days: refused event_too_old and nothing leaves; just inside: sent', async () => {
    const r = rig();
    const old = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() - 7 * DAY - MIN) });
    expect(await r.send(old)).toEqual({ kind: 'refused', code: 'event_too_old' });
    expect(r.fake.requests()).toBe(0);
    const fresh = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() - 7 * DAY + HOUR) });
    expect(await r.send(fresh)).toEqual({ kind: 'accepted' });
  });

  it('more than 5 minutes in the future: refused event_in_future and nothing leaves; 4 minutes ahead is sent', async () => {
    const r = rig();
    const ahead = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() + 6 * MIN) });
    expect(await r.send(ahead)).toEqual({ kind: 'refused', code: 'event_in_future' });
    expect(r.fake.requests()).toBe(0);
    const near = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() + 4 * MIN) });
    expect(await r.send(near)).toEqual({ kind: 'accepted' });
  });

  it('the age is read from the clock it was given, not from the machine', async () => {
    const r = rig();
    const m = r.message('metaLeadId', { eventTime: new Date(r.clock.now().getTime() - 6 * DAY) });
    expect(await r.send(m)).toEqual({ kind: 'accepted' });
    r.clock.advance(2 * DAY);
    expect(await r.send(m)).toEqual({ kind: 'refused', code: 'event_too_old' });
  });

  it('an aborted signal: no request at all; an abort after the request left: no_answer', async () => {
    const r = rig();
    const ac = new AbortController();
    ac.abort();
    expect(await r.send(r.message('metaLeadId'), { signal: ac.signal })).toEqual({ kind: 'no_answer' });
    expect(r.fake.requests()).toBe(0);
    r.fake.will({ kind: 'hang' });
    const live = new AbortController();
    const pending = r.send(r.message('metaLeadId'), { signal: live.signal });
    await vi.waitFor(() => expect(r.fake.hanging()).toBe(1));
    live.abort();
    expect(await pending).toEqual({ kind: 'no_answer' });
    expect(r.fake.requests()).toBe(1);
  });

  it("our own deadline: a request that hangs ends no_answer when the sender's timeout passes, with no signal at all", async () => {
    const r = rig({ timeoutMs: 40 });
    r.fake.will({ kind: 'hang' });
    expect(await r.send(r.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    expect(r.fake.hanging()).toBe(0);
  });
});

describe('9. the port contract over the fake', () => {
  const harnessOf = (r: MetaRig): AdResultsHarness => {
    const sender: AdResultSender = {
      platform: 'meta',
      limits: r.sender.limits,
      ...(r.sender.matchKeys ? { matchKeys: r.sender.matchKeys } : {}),
      send: (m, o) => r.send(m, { mode: o.mode, signal: o.signal }),
    };
    return {
      sender,
      clock: r.clock,
      target: 'QualifiedLead',
      will: (...b) => r.fake.will(...b.map((x) => replyOf(x, r.clock.now()))),
      expireAccess: r.fake.expireAccess,
      reconnect: r.fake.reconnect,
      block: r.fake.block,
      release: r.fake.release,
      hanging: r.fake.hanging,
      settleTaken: () => undefined,
      checkWill: () => undefined,
      lastId: r.fake.lastId,
      counted: r.fake.counted,
      requests: r.fake.requests,
      unreadableRefusal: 'http_400',
      noTestMode: ['ctwaClid' as PlatformIdKind],
    };
  };
  // `later` is Google's answer to a click that is too new (a check after a taken request); Meta answers at once and never says it.
  // `daily_limit`: Meta has no daily limit (its limits answer busy), so the adapter never says it (the error table, group 4)
  const notForMeta = (name: string) =>
    name.startsWith('too new when sending') || name.startsWith('daily_limit, scope');
  for (const c of adResultsContract.filter((x) => !notForMeta(x.name)))
    it(c.name, async () => c.run(harnessOf(rig())));

  it('the adapter carries the id kinds of the plan and no other', () => {
    expect(Object.keys(rig().sender.limits).sort()).toEqual(['ctwaClid', 'fbc', 'metaLeadId']);
  });
});

describe('10. the token check', () => {
  const check = async (
    reply: Parameters<MetaRig['fake']['will']>[0] | undefined,
    o: { timeoutMs?: number; datasetId?: string } = {},
  ) => {
    const r = rig();
    if (reply) r.fake.will(reply);
    const answer = await checkMetaToken({
      datasetId: o.datasetId ?? DATASETS.results,
      token: TOKEN,
      clock: r.clock,
      ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
      testSeams: { fetch: r.fake.fetch, baseUrl: FAKE_BASE },
    });
    return { answer, r };
  };
  const reply = (status: number, body: unknown) => ({ kind: 'reply', status, body }) as const;

  it('200 with this dataset: connected', async () => {
    expect((await check(undefined)).answer).toBe('connected');
  });
  it('200 with another dataset: unchecked, not connected', async () => {
    expect((await check(reply(200, { id: '999999999999999', name: 'x' }))).answer).toBe('unchecked');
    expect((await check(reply(200, {}))).answer).toBe('unchecked');
  });
  it.each([
    ['190', errorReply(400, 190)],
    ['102', errorReply(400, 102)],
  ])('%s: the token is refused', async (_n, r) => {
    expect((await check(r)).answer).toBe('token_refused');
  });
  it.each([
    ['10', errorReply(400, 10)],
    ['100/33', errorReply(400, 100, 33)],
    ['an Events Manager token that may only send: HTTP 403', errorReply(403)],
    ['HTTP 404', errorReply(404)],
    ['100 other', errorReply(400, 100)],
    ['an unknown code', errorReply(400, 9999)],
  ])('%s: Meta did not let us check it: unchecked, never "wrong"', async (_n, r) => {
    expect((await check(r)).answer).toBe('unchecked');
  });
  it.each([
    ['HTTP 500', errorReply(500)],
    ['HTTP 502', errorReply(502)],
    ['HTTP 503', errorReply(503)],
    ['a dropped connection', { kind: 'drop' } as const],
  ])('%s: unavailable', async (_n, r) => {
    expect((await check(r)).answer).toBe('unavailable');
  });
  it('a request that hangs past its deadline: unavailable', async () => {
    expect((await check({ kind: 'hang' }, { timeoutMs: 40 })).answer).toBe('unavailable');
  });
  it('a check of one dataset asks for that dataset only and sends no event', async () => {
    const { r } = await check(undefined, { datasetId: DATASETS.test });
    expect(r.fake.calls).toHaveLength(1);
    expect(r.fake.calls[0]?.url).toBe(`${FAKE_BASE}/v27.0/${DATASETS.test}?fields=id,name`);
    expect(r.fake.requests(), 'no event was sent').toBe(0);
  });
});

describe('the one-sender rig itself', () => {
  it('the limits of the adapter are the ones of the simulator, so the engine behaves the same on both', () => {
    const sender: AdResultSender = rig().sender;
    expect(sender.platform).toBe('meta');
    expect(sender.limits).toEqual(SIMULATED_LIMITS.meta);
    expect(sender.check, 'Meta answers at once: no later question').toBeUndefined();
  });
});
