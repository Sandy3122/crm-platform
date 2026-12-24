// M16-12a part 1: the AdResultSender contract on the simulator (Meta and Google), the closed message type, the
// simulator's own promises (whole messages kept, production refused, click age), the pace of sending, and mutation
// checks: the contract is trusted only after it fails on a deliberately broken sender. No database, no network.
import { describe, expect, it } from 'vitest';
import {
  AD_RESULT_MESSAGE_KEYS,
  type AdPlatform,
  type AdResultMessage,
  type AdResultSender,
  afterNoAnswer,
  BUSY_MAX_MS,
  busySlowdown,
  CHECK_END_MS,
  CHECK_MAX_QUESTIONS,
  channelOf,
  checkAdResultMessage,
  createSimulatedAdResults,
  isTooOld,
  NO_ANSWER_LAST_WAIT_MS,
  nextCheckAt,
  nextSendAt,
  noAnswerWaitMs,
  PLATFORM_ID_KINDS,
  platformIdOf,
  SIMULATED_LIMITS,
} from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  type AdResultsHarness,
  adResultsContract,
  EVENT_ID,
  errorCode,
  live,
  message,
  PLANTED,
  SAMPLE_HASH,
  SAMPLE_IDS,
} from './support/adresults-contract.ts';

const HOUR = 3_600_000;
const TARGET: Record<AdPlatform, string> = {
  meta: 'QualifiedLead',
  google: 'customers/1234567890/conversionActions/111',
};

function simHarness(platform: AdPlatform, wrap?: (s: AdResultSender) => AdResultSender) {
  const clock = new TestClock('2026-12-24T09:00:00Z');
  const sim = createSimulatedAdResults({ platform, clock, env: { NODE_ENV: 'test' } });
  const h: AdResultsHarness = {
    sender: wrap ? wrap(sim.sender) : sim.sender,
    clock,
    target: TARGET[platform],
    will: sim.controls.will,
    expireAccess: sim.controls.expireAccess,
    reconnect: sim.controls.reconnect,
    block: sim.controls.block,
    release: sim.controls.release,
    hanging: sim.controls.hanging,
    settleTaken: sim.controls.settleTaken,
    checkWill: sim.controls.checkWill,
    lastId: () => {
      const last = sim.controls.received().at(-1);
      return last ? platformIdOf(last.message).value : null;
    },
    counted: sim.controls.counted,
    requests: sim.controls.requests,
  };
  return { h, sim };
}

for (const platform of ['meta', 'google'] as const) {
  describe(`AdResultSender contract: simulator (${platform})`, () => {
    for (const c of adResultsContract) it(c.name, () => c.run(simHarness(platform).h));
  });
}

describe('the contract fails on a broken sender (mutation checks)', () => {
  const run = (name: string, wrap: (s: AdResultSender) => AdResultSender) => {
    const c = adResultsContract.find((x) => x.name.startsWith(name));
    if (!c) throw new Error(`no case ${name}`);
    return c.run(simHarness('google', wrap).h);
  };

  it('a sender that makes a new event id at every try is caught', async () => {
    let n = 0;
    const freshId = (s: AdResultSender): AdResultSender => ({
      ...s,
      send: (m, o) => {
        n += 1;
        return s.send({ ...m, eventId: `${m.eventId}_${n}` } as AdResultMessage, o);
      },
    });
    await expect(run('the same event sent twice', freshId)).rejects.toThrow();
  });

  it('a sender that calls a lost answer "accepted" is caught', async () => {
    const optimistic = (s: AdResultSender): AdResultSender => ({
      ...s,
      send: async (m, o) => {
        const a = await s.send(m, o);
        return a.kind === 'no_answer' ? { kind: 'accepted' } : a;
      },
    });
    await expect(run('the platform takes the event but the answer is lost', optimistic)).rejects.toThrow();
  });

  it('a sender that lets a planted key through is caught', async () => {
    const leaky = (s: AdResultSender): AdResultSender => ({
      ...s,
      send: async (m, o) => {
        const { name: _n, ...rest } = m as AdResultMessage & { name?: string };
        return s.send(rest as AdResultMessage, o);
      },
    });
    await expect(run('a message outside the closed type', leaky)).rejects.toThrow();
  });
});

describe('the closed message type', () => {
  const at = new Date('2026-12-24T08:00:00Z');

  it('the type checker refuses an unknown key and a second platform id', () => {
    const ok: AdResultMessage = { eventId: EVENT_ID, target: 'Lead', eventTime: at, metaLeadId: '1234' };
    // @ts-expect-error a name has no place in the message
    const withName: AdResultMessage = { ...ok, name: PLANTED.name };
    // @ts-expect-error exactly one platform id
    const twoIds: AdResultMessage = {
      eventId: EVENT_ID,
      target: 'Lead',
      eventTime: at,
      metaLeadId: '1',
      gclid: 'x',
    };
    expect([ok, withName, twoIds]).toHaveLength(3);
  });

  it('the run-time check keeps only the allowed keys, in a copy the caller cannot change', () => {
    const input = {
      eventId: EVENT_ID,
      target: 'Lead',
      eventTime: new Date(at),
      gclid: SAMPLE_IDS.gclid,
      value: 10,
      currency: 'INR',
      phoneSha256: SAMPLE_HASH,
      consent: 'granted' as const,
      emailSha256: undefined,
    };
    const out = checkAdResultMessage(input);
    expect(Object.keys(out).sort()).toEqual(
      ['consent', 'currency', 'eventId', 'eventTime', 'gclid', 'phoneSha256', 'target', 'value'].sort(),
    );
    input.eventTime.setTime(0);
    expect(out.eventTime.toISOString()).toBe(at.toISOString());
    expect(Object.isFrozen(out)).toBe(true);
  });

  it('refuses a prototype other than a plain object and a symbol key, with the code alone', async () => {
    class Sneaky {
      eventId = EVENT_ID;
      target = 'Lead';
      eventTime = at;
      gclid = SAMPLE_IDS.gclid;
    }
    const withSymbol = { eventId: EVENT_ID, target: 'Lead', eventTime: at, gclid: SAMPLE_IDS.gclid };
    Object.defineProperty(withSymbol, Symbol('note'), { value: PLANTED.note, enumerable: true });
    for (const bad of [new Sneaky(), withSymbol, null, 'text', [EVENT_ID]]) {
      expect(await errorCode(Promise.resolve().then(() => checkAdResultMessage(bad)))).toBe(
        'invalid_message',
      );
    }
  });
});

describe('the channel of a message', () => {
  it('is derived from the id kind: a WhatsApp click id is whatsapp, every other id main', () => {
    expect(PLATFORM_ID_KINDS.map((k) => [k, channelOf(k)])).toEqual([
      ['metaLeadId', 'main'],
      ['gclid', 'main'],
      ['wbraid', 'main'],
      ['gbraid', 'main'],
      ['ctwaClid', 'whatsapp'],
      ['fbc', 'main'],
    ]);
    // never a field of the message
    expect(AD_RESULT_MESSAGE_KEYS).not.toContain('channel');
  });
});

describe('the simulator', () => {
  it('keeps each whole message, with only allowed keys and none of the planted values', async () => {
    const { h, sim } = simHarness('meta');
    const m = message(h, 'metaLeadId', { value: 99, currency: 'AED', emailSha256: SAMPLE_HASH });
    await h.sender.send(m, live());
    await h.sender.send(message(h, 'ctwaClid'), { mode: 'test', signal: new AbortController().signal });
    const got = sim.controls.received();
    expect(got.map((r) => r.mode)).toEqual(['live', 'test']);
    expect(got[0]?.message).toEqual(m);
    for (const r of got) {
      for (const key of Object.keys(r.message)) expect(AD_RESULT_MESSAGE_KEYS).toContain(key);
      const text = JSON.stringify(r.message);
      for (const planted of Object.values(PLANTED)) expect(text).not.toContain(planted);
    }
  });

  it('a WhatsApp ad lead (ctwaClid) is never repeated by Meta, a lead form lead is (within 48 hours)', () => {
    expect(SIMULATED_LIMITS.meta.ctwaClid?.repeat).toEqual({ kind: 'never' });
    expect(SIMULATED_LIMITS.meta.metaLeadId?.repeat).toEqual({ kind: 'within', ms: 48 * HOUR });
    expect(SIMULATED_LIMITS.google.gclid?.repeat).toEqual({ kind: 'always' });
  });

  it('refuses a click older than the click age limit (Google)', async () => {
    const { h, sim } = simHarness('google');
    sim.controls.clickAt(SAMPLE_IDS.gclid, new Date(h.clock.now().getTime() - 91 * 24 * HOUR));
    expect(await h.sender.send(message(h, 'gclid'), live())).toEqual({
      kind: 'refused',
      code: 'click_too_old',
    });
    expect(h.counted(h.target, EVENT_ID)).toBe(0);
  });

  it.each([['production'], ['staging'], [undefined]])('is refused when NODE_ENV is %s', (env) => {
    expect(() =>
      createSimulatedAdResults({ platform: 'meta', clock: new TestClock(), env: { NODE_ENV: env } }),
    ).toThrow('adresults: refused_in_production');
  });

  it('runs in development and test', () => {
    for (const env of ['development', 'test'])
      expect(
        createSimulatedAdResults({ platform: 'google', clock: new TestClock(), env: { NODE_ENV: env } })
          .sender.platform,
      ).toBe('google');
  });
});

describe('the pace of sending', () => {
  const t0 = new Date('2026-12-24T09:00:00Z');
  const plus = (ms: number) => new Date(t0.getTime() + ms);

  it('waits after no answer: 1 min, 5 min, 30 min, 2 h, 5 h, 10 h, then every 12 h, each 20 % earlier or later', () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 5, 6, 7, 30].map((a) => noAnswerWaitMs(a, mid))).toEqual([
      60_000,
      300_000,
      1_800_000,
      2 * HOUR,
      5 * HOUR,
      10 * HOUR,
      NO_ANSWER_LAST_WAIT_MS,
      NO_ANSWER_LAST_WAIT_MS,
    ]);
    expect(noAnswerWaitMs(1, () => 0)).toBe(48_000);
    expect(noAnswerWaitMs(1, () => 0.999_999)).toBeLessThanOrEqual(72_000);
    expect(noAnswerWaitMs(1, () => 0.999_999)).toBeGreaterThan(71_000);
  });

  it('a repeat after no answer: always again; within 48 h only before 47 h; never not at all', () => {
    const within = { kind: 'within', ms: 48 * HOUR } as const;
    expect(afterNoAnswer({ repeat: { kind: 'always' }, firstAttemptAt: t0, now: plus(80 * 24 * HOUR) })).toBe(
      'again',
    );
    expect(afterNoAnswer({ repeat: within, firstAttemptAt: t0, now: plus(47 * HOUR - 1) })).toBe('again');
    expect(afterNoAnswer({ repeat: within, firstAttemptAt: t0, now: plus(47 * HOUR) })).toBe('unknown');
    expect(afterNoAnswer({ repeat: { kind: 'never' }, firstAttemptAt: t0, now: t0 })).toBe('unknown');
  });

  it('busy: Retry-After wins; without it 1 minute, doubling, at most 1 hour', () => {
    expect(busySlowdown({ now: t0, retryAt: plus(90_000), lastSlowMs: 600_000 })).toEqual({
      slowUntil: plus(90_000),
      slowMs: 90_000,
    });
    let last: number | null = null;
    const seen: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      last = busySlowdown({ now: t0, retryAt: i === 0 ? plus(-5_000) : null, lastSlowMs: last }).slowMs;
      seen.push(last);
    }
    expect(seen).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, BUSY_MAX_MS, BUSY_MAX_MS]);
  });

  it('asks for a taken result after 30 min, then 1, 2, 4, 8, 16 and 24 h; at most 7 questions, never past 24 h', () => {
    const offsets = (r: number) =>
      Array.from({ length: CHECK_MAX_QUESTIONS + 1 }, (_, asked) => {
        const at = nextCheckAt({ takenAt: t0, asked }, () => r);
        return at === null ? null : at.getTime() - t0.getTime();
      });
    expect(offsets(0.5)).toEqual([...[0.5, 1, 2, 4, 8, 16, 24].map((h) => h * HOUR), null]);
    expect(CHECK_MAX_QUESTIONS).toBe(7);
    // each moved a little, in order, and the last never after the end
    for (const r of [0, 0.999_999]) {
      const o = offsets(r);
      expect(o.at(-1)).toBeNull();
      const times = o.slice(0, -1) as number[];
      for (let i = 1; i < times.length; i += 1) expect(times[i]).toBeGreaterThan(times[i - 1] ?? 0);
      expect(Math.max(...times)).toBeLessThanOrEqual(CHECK_END_MS);
    }
    expect(offsets(0)[0]).toBe(27 * 60_000);
  });

  it('20 requests a minute per business: the next one 3 seconds later', () => {
    expect(nextSendAt(t0)).toEqual(plus(3_000));
  });

  it('too old by the event age or the click age', () => {
    const limits = {
      eventMaxAgeMs: 7 * 24 * HOUR,
      clickMaxAgeMs: 90 * 24 * HOUR,
      repeat: { kind: 'always' },
    } as const;
    const now = plus(100 * 24 * HOUR);
    expect(isTooOld({ limits, eventTime: plus(93 * 24 * HOUR), now })).toBe(false);
    expect(isTooOld({ limits, eventTime: plus(92 * 24 * HOUR), now })).toBe(true);
    expect(isTooOld({ limits, eventTime: now, clickTime: plus(9 * 24 * HOUR), now })).toBe(true);
    expect(isTooOld({ limits, eventTime: now, clickTime: plus(11 * 24 * HOUR), now })).toBe(false);
    expect(isTooOld({ limits: { ...limits, clickMaxAgeMs: null }, eventTime: now, clickTime: t0, now })).toBe(
      false,
    );
  });
});
