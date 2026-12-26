// The AdResultSender contract (M16-12a). The same cases run on the simulator now and on the Meta and Google adapters
// over a local fake later (M16-13a, M16-14b). Synthetic data only: every id, hash and value here is made up.
import { expect } from 'vitest';
import {
  ACCESS_PROBLEMS,
  type AccessProblem,
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  AdResultsError,
  type AdResultsErrorCode,
  PLATFORM_ID_KINDS,
  type PlatformIdKind,
  type SenderLimits,
  type SendMode,
  type SimBehaviour,
  type SimCheckBehaviour,
} from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';

export interface AdResultsHarness {
  sender: AdResultSender;
  clock: TestClock;
  /** a target the platform knows: a Meta event name or a Google conversion action */
  target: string;
  /** the next requests are answered this way, one each */
  will(...behaviours: SimBehaviour[]): void;
  /** access ends with this code (the fake answers the platform's matching error) until reconnect */
  expireAccess(code?: AccessProblem): void;
  reconnect(): void;
  block(on: boolean): void;
  /** answers every hanging request */
  release(): void;
  hanging(): number;
  /** every taken request is done (only for a sender with `check`) */
  settleTaken(): void;
  /** the next checks of taken requests answer this way (only for a sender with `check`) */
  checkWill(...behaviours: SimCheckBehaviour[]): void;
  /** the platform id of the last request exactly as the platform received it, as text; null before any */
  lastId(): string | null;
  counted(target: string, eventId: string, mode?: SendMode): number;
  requests(): number;
  /** the code a refusal with free text becomes (default `unreadable`; an adapter that reads numbers only says `http_<status>`) */
  unreadableRefusal?: string;
  /** id kinds that have no test way at all: the case "test mode is never counted live" skips them (the sender must refuse them) */
  noTestMode?: readonly PlatformIdKind[];
  /**
   * M16-14b: a live send is never `accepted` at once, only `taken`, and `check` gives the result (Google). Where the contract
   * expects an accepted send, `final` settles the platform and asks once.
   */
  answersLater?: boolean;
}

export interface AdResultsCase {
  name: string;
  run(h: AdResultsHarness): Promise<void>;
}

/** Made-up ids, one per kind, each in the form its platform uses. */
export const SAMPLE_IDS: Record<PlatformIdKind, string> = {
  metaLeadId: '9990001000000001',
  gclid: 'Cj0KCQiA-synthetic_gclid_0001',
  wbraid: 'synthetic-wbraid_0001',
  gbraid: 'synthetic-gbraid_0001',
  ctwaClid: 'ARAsyntheticCtwaClid_0001-x',
  fbc: 'fb.1.1766563200000.SyntheticFbclid0001',
};
export const EVENT_ID = 'ev_0123456789abcdef0123456789abcdef';
export const OTHER_EVENT_ID = 'ev_fedcba9876543210fedcba9876543210';
/** SHA-256 of a made-up value; never computed from a person here */
export const SAMPLE_HASH = 'a'.repeat(64);

/** Values a test plants to prove they never leave: names, a plain phone and e-mail, a note, a doctor, a page. */
export const PLANTED = {
  name: 'Asha Rao',
  phone: '+971 50 000 0199',
  email: 'asha.rao@clinic-test.invalid',
  note: 'Please confirm my root canal appointment for Tuesday',
  doctor: 'Dr Rohan Fakename',
  treatment: 'crown replacement',
  page: '/offers/implants?utm_source=synthetic',
  location: 'Jumeirah branch',
  contactId: '0190c3c4-0000-7000-8000-000000000001',
} as const;

export function kindsOf(sender: AdResultSender): PlatformIdKind[] {
  return PLATFORM_ID_KINDS.filter((k) => sender.limits[k] !== undefined);
}

function limitsOf(sender: AdResultSender, kind: PlatformIdKind): SenderLimits {
  const l = sender.limits[kind];
  if (!l) throw new Error(`no limits for ${kind}`);
  return l;
}

export function message(
  h: AdResultsHarness,
  kind: PlatformIdKind,
  over: Partial<Record<string, unknown>> = {},
): AdResultMessage {
  return {
    eventId: EVENT_ID,
    target: h.target,
    eventTime: new Date(h.clock.now().getTime() - 3_600_000),
    [kind]: SAMPLE_IDS[kind],
    ...over,
  } as unknown as AdResultMessage;
}

export const live = (): { mode: SendMode; signal: AbortSignal } => ({
  mode: 'live',
  signal: new AbortController().signal,
});

/** Runs a call that must throw AdResultsError; returns its code and checks that its text is the code alone. */
export async function errorCode(p: Promise<unknown>): Promise<AdResultsErrorCode | 'no error'> {
  try {
    await p;
    return 'no error';
  } catch (e) {
    if (!(e instanceof AdResultsError)) throw e;
    expect(e.message).toBe(`adresults: ${e.code}`);
    expect(e.cause).toBeUndefined();
    return e.code;
  }
}

const expectedAfterTwo = (l: SenderLimits): number => (l.repeat.kind === 'never' ? 2 : 1);

/**
 * The end result of a live send: as it is, or, for a sender whose live sends are answered later (`answersLater`), the answer of
 * one question after the platform has finished.
 */
export async function final(h: AdResultsHarness, p: Promise<AdResultAnswer>): Promise<AdResultAnswer> {
  const a = await p;
  const check = h.sender.check?.bind(h.sender);
  if (!h.answersLater || a.kind !== 'taken' || !check) return a;
  h.settleTaken();
  return check(a.requestId, live());
}

export const adResultsContract: AdResultsCase[] = [
  {
    name: 'an accepted result is counted once, for every id kind the sender carries',
    async run(h) {
      expect(kindsOf(h.sender).length).toBeGreaterThan(0);
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_accepted_${kind}_000000`;
        expect(await final(h, h.sender.send(message(h, kind, { eventId }), live()))).toEqual({
          kind: 'accepted',
        });
        expect(h.counted(h.target, eventId)).toBe(1);
      }
    },
  },
  {
    name: 'the same event sent twice is counted by the repeat rule: once (always, within) or twice (never)',
    async run(h) {
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_twice_${kind}_00000000`;
        await h.sender.send(message(h, kind, { eventId }), live());
        await h.sender.send(message(h, kind, { eventId }), live());
        expect(h.counted(h.target, eventId)).toBe(expectedAfterTwo(limitsOf(h.sender, kind)));
      }
    },
  },
  {
    name: 'a repeat after the window counts again (within); `always` keeps one for ever',
    async run(h) {
      const kinds = kindsOf(h.sender).filter((k) => limitsOf(h.sender, k).repeat.kind !== 'never');
      for (const kind of kinds)
        await h.sender.send(message(h, kind, { eventId: `ev_window_${kind}_0000` }), live());
      h.clock.advance(49 * 3_600_000);
      for (const kind of kinds) {
        const eventId = `ev_window_${kind}_0000`;
        await h.sender.send(message(h, kind, { eventId }), live());
        const rule = limitsOf(h.sender, kind).repeat;
        const expected = rule.kind === 'within' && rule.ms <= 49 * 3_600_000 ? 2 : 1;
        expect(h.counted(h.target, eventId)).toBe(expected);
      }
    },
  },
  {
    name: 'another event id or another target counts apart',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      await h.sender.send(message(h, kind), live());
      await h.sender.send(message(h, kind, { eventId: OTHER_EVENT_ID }), live());
      await h.sender.send(message(h, kind, { target: `${h.target}2` }), live());
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
      expect(h.counted(h.target, OTHER_EVENT_ID)).toBe(1);
      expect(h.counted(`${h.target}2`, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'test mode is never counted live',
    async run(h) {
      for (const kind of kindsOf(h.sender).filter((k) => !h.noTestMode?.includes(k))) {
        const eventId = `ev_test_${kind}_000000000`;
        const answer = await h.sender.send(message(h, kind, { eventId }), {
          mode: 'test',
          signal: new AbortController().signal,
        });
        expect(answer).toEqual({ kind: 'accepted' });
        expect(h.counted(h.target, eventId, 'live')).toBe(0);
        expect(h.counted(h.target, eventId, 'test')).toBe(1);
      }
      for (const kind of h.noTestMode ?? []) {
        const before = h.requests();
        const code = await h.sender
          .send(message(h, kind, { eventId: `ev_notest_${kind}_00000000` }), {
            mode: 'test',
            signal: new AbortController().signal,
          })
          .then(
            () => 'answered',
            (e: unknown) => (e instanceof AdResultsError ? e.code : 'other_error'),
          );
        expect(['not_supported', 'unusable']).toContain(code);
        expect(h.requests()).toBe(before);
      }
    },
  },
  {
    name: 'an event older than the age limit is refused and not counted',
    async run(h) {
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_old_${kind}_0000000000`;
        const eventTime = new Date(h.clock.now().getTime() - limitsOf(h.sender, kind).eventMaxAgeMs - 60_000);
        const answer = await h.sender.send(message(h, kind, { eventId, eventTime }), live());
        expect(answer.kind).toBe('refused');
        expect(h.counted(h.target, eventId)).toBe(0);
      }
    },
  },
  {
    name: 'the platform takes the event but the answer is lost: no_answer, and a repeat with the same id is counted by the rule',
    async run(h) {
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_lost_${kind}_000000000`;
        h.will({ kind: 'lose' });
        expect(await h.sender.send(message(h, kind, { eventId }), live())).toEqual({ kind: 'no_answer' });
        expect(h.counted(h.target, eventId)).toBe(1);
        expect(await final(h, h.sender.send(message(h, kind, { eventId }), live()))).toEqual({
          kind: 'accepted',
        });
        expect(h.counted(h.target, eventId)).toBe(expectedAfterTwo(limitsOf(h.sender, kind)));
      }
    },
  },
  {
    name: 'a hanging request ends no_answer when the signal aborts, never an error; released, it is accepted',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'hang' }, { kind: 'hang' });
      const ac = new AbortController();
      const first = h.sender.send(message(h, kind), { mode: 'live', signal: ac.signal });
      const second = h.sender.send(message(h, kind, { eventId: OTHER_EVENT_ID }), live());
      await new Promise((r) => setTimeout(r, 0));
      expect(h.hanging()).toBe(2);
      ac.abort();
      expect(await first).toEqual({ kind: 'no_answer' });
      h.release();
      expect(await final(h, second)).toEqual({ kind: 'accepted' });
      expect(h.hanging()).toBe(0);
    },
  },
  {
    name: 'an aborted signal before the send: no request at all',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const ac = new AbortController();
      ac.abort();
      const before = h.requests();
      expect(await h.sender.send(message(h, kind), { mode: 'live', signal: ac.signal })).toEqual({
        kind: 'no_answer',
      });
      expect(h.requests()).toBe(before);
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
    },
  },
  {
    name: 'expired access answers access_expired with its closed code and counts nothing until reconnect',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      for (const code of ACCESS_PROBLEMS) {
        h.expireAccess(code);
        expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'access_expired', code });
        expect(h.counted(h.target, EVENT_ID)).toBe(0);
      }
      h.reconnect();
      expect(await final(h, h.sender.send(message(h, kind), live()))).toEqual({ kind: 'accepted' });
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'a blocked account answers blocked and counts nothing',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.block(true);
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'blocked' });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
    },
  },
  {
    name: 'busy carries the time to try again when the platform gave one, and counts nothing',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const retryAt = new Date(h.clock.now().getTime() + 120_000);
      h.will({ kind: 'busy', retryAt }, { kind: 'busy' });
      // M16-12a: a busy answer says whether the platform may have counted the request; unsure or not said: it was certainly not
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'busy', retryAt, taken: 'no' });
      expect(await h.sender.send(message(h, kind), live())).toEqual({
        kind: 'busy',
        retryAt: null,
        taken: 'no',
      });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
    },
  },
  {
    name: 'a 5xx that may have been taken says so (taken: maybe): the platform has counted the event and the sender must not count it again',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'busy', retryAt: null, taken: 'maybe' });
      expect(await h.sender.send(message(h, kind), live())).toEqual({
        kind: 'busy',
        retryAt: null,
        taken: 'maybe',
      });
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'a refusal is final, carries a safe code and counts nothing; free text from the platform is not kept',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'refuse', code: '100' }, { kind: 'refuse', code: `Invalid phone ${PLANTED.phone}` });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'refused', code: '100' });
      expect(await h.sender.send(message(h, kind), live())).toEqual({
        kind: 'refused',
        code: h.unreadableRefusal ?? 'unreadable',
      });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
    },
  },
  {
    name: 'a message outside the closed type never leaves; the error says nothing of it',
    async run(h) {
      const [kind, other] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const before = h.requests();
      const bad: Partial<Record<string, unknown>>[] = [
        { name: PLANTED.name },
        { phone: PLANTED.phone },
        { email: PLANTED.email },
        { note: PLANTED.note },
        { doctor: PLANTED.doctor },
        { treatment: PLANTED.treatment },
        { page: PLANTED.page },
        { location: PLANTED.location },
        { contactId: PLANTED.contactId },
        { phoneSha256: PLANTED.phone }, // a plain phone where a hash belongs
        { emailSha256: PLANTED.email },
        { [kind]: PLANTED.email }, // an e-mail where the platform id belongs
        { [kind]: undefined }, // no platform id
        { target: '' },
        { eventId: PLANTED.contactId.replaceAll('-', ' ') },
        { value: 120 }, // a value without its currency
        { value: -1, currency: 'AED' },
        { currency: 'aed', value: 1 },
        { consent: 'denied' },
        { eventTime: new Date(Number.NaN) },
        ...(other ? [{ [other]: SAMPLE_IDS[other] }] : [{ gclid: SAMPLE_IDS.gclid, fbc: SAMPLE_IDS.fbc }]),
      ];
      for (const over of bad) {
        let text = '';
        try {
          await h.sender.send(message(h, kind, over), live());
          text = 'no error';
        } catch (e) {
          text = e instanceof Error ? `${e.name} ${e.message} ${String(e.stack)}` : String(e);
        }
        expect(text).toContain('adresults: invalid_message');
        for (const planted of Object.values(PLANTED)) expect(text).not.toContain(planted);
      }
      expect(h.requests()).toBe(before);
    },
  },
  {
    name: 'an id kind the sender does not carry is not_supported and never leaves',
    async run(h) {
      const missing = PLATFORM_ID_KINDS.find((k) => h.sender.limits[k] === undefined);
      if (!missing) return;
      const before = h.requests();
      const m = {
        eventId: EVENT_ID,
        target: h.target,
        eventTime: new Date(h.clock.now().getTime() - 60_000),
        [missing]: SAMPLE_IDS[missing],
      } as unknown as AdResultMessage;
      expect(await errorCode(h.sender.send(m, live()))).toBe('not_supported');
      expect(h.requests()).toBe(before);
    },
  },
  {
    name: 'value, currency, hashes and consent are accepted when present',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const m = message(h, kind, {
        value: 250.5,
        currency: 'AED',
        phoneSha256: SAMPLE_HASH,
        emailSha256: 'b'.repeat(64),
        consent: 'granted',
      });
      expect(await final(h, h.sender.send(m, live()))).toEqual({ kind: 'accepted' });
    },
  },
  {
    name: 'taken: the result is asked for later with the request id (a sender with `check` only)',
    async run(h) {
      const check = h.sender.check?.bind(h.sender);
      if (!check) return;
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'take' });
      const answer: AdResultAnswer = await h.sender.send(message(h, kind), live());
      if (answer.kind !== 'taken') throw new Error(`expected taken, got ${answer.kind}`);
      expect(await check(answer.requestId, live())).toEqual(answer);
      h.settleTaken();
      expect(await check(answer.requestId, live())).toEqual({ kind: 'accepted' });
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'a check that answers taken again means ask later; too new means later with the same event id',
    async run(h) {
      const check = h.sender.check?.bind(h.sender);
      if (!check) return;
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const retryAt = new Date(h.clock.now().getTime() + 6 * 3_600_000);
      h.will({ kind: 'take' }, { kind: 'take' });
      h.checkWill({ kind: 'later', retryAt });
      const first = await h.sender.send(message(h, kind), live());
      if (first.kind !== 'taken') throw new Error(`expected taken, got ${first.kind}`);
      // the platform did not keep it: nothing counted, and the same event id is sent again later
      expect(await check(first.requestId, live())).toEqual({ kind: 'later', retryAt });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
      const again = await h.sender.send(message(h, kind), live());
      if (again.kind !== 'taken') throw new Error(`expected taken, got ${again.kind}`);
      expect(await check(again.requestId, live())).toEqual(again);
      h.expireAccess('no_permission');
      expect(await check(again.requestId, live())).toEqual({ kind: 'access_expired', code: 'no_permission' });
      h.reconnect();
      h.settleTaken();
      expect(await check(again.requestId, live())).toEqual({ kind: 'accepted' });
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'too new when sending: later with the time to send again, nothing counted; the same id is accepted after',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const retryAt = new Date(h.clock.now().getTime() + 6 * 3_600_000);
      h.will({ kind: 'later', retryAt });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'later', retryAt });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
      h.clock.set(retryAt);
      expect(await final(h, h.sender.send(message(h, kind), live()))).toEqual({ kind: 'accepted' });
      expect(h.counted(h.target, EVENT_ID)).toBe(1);
    },
  },
  {
    name: 'a Meta lead id of 17 digits and more stays text, digit for digit (a sender that carries metaLeadId only)',
    async run(h) {
      if (!h.sender.limits.metaLeadId) return;
      const longIds = ['12345678901234567', '9007199254740993', '1234567890123456789012'];
      for (const [i, id] of longIds.entries()) {
        const eventId = `ev_long_lead_id_${i}_0000`;
        expect(await h.sender.send(message(h, 'metaLeadId', { eventId, metaLeadId: id }), live())).toEqual({
          kind: 'accepted',
        });
        expect(h.lastId()).toBe(id);
        expect(h.counted(h.target, eventId)).toBe(1);
      }
      // a number in its place is refused: it would already have lost digits
      const before = h.requests();
      const asNumber = message(h, 'metaLeadId', { metaLeadId: Number('12345678901234567') });
      expect(await errorCode(h.sender.send(asNumber, live()))).toBe('invalid_message');
      expect(h.requests()).toBe(before);
    },
  },
  // M16-12a part 2b: results matched by the person's hashed phone or e-mail
  {
    name: "a hash-only message (no platform id, at least one hash) is counted by the sender's matchKeys repeat rule, or refused as not_supported when the sender has none; it never leaves then",
    async run(h) {
      const keys = (h.sender as { matchKeys?: Partial<Record<string, SenderLimits>> }).matchKeys;
      const before = h.requests();
      const only = (eventId: string, field: 'phoneSha256' | 'emailSha256') =>
        ({
          eventId,
          target: h.target,
          eventTime: new Date(h.clock.now().getTime() - 3_600_000),
          [field]: SAMPLE_HASH,
        }) as unknown as AdResultMessage;
      if (!keys || Object.keys(keys).length === 0) {
        expect(await errorCode(h.sender.send(only('ev_hash_only_none_0000', 'phoneSha256'), live()))).toBe(
          'not_supported',
        );
        expect(h.requests()).toBe(before);
        return;
      }
      for (const field of ['phoneSha256', 'emailSha256'] as const) {
        const rule = keys[field];
        if (!rule) {
          expect(await errorCode(h.sender.send(only(`ev_hash_only_${field}_0`, field), live()))).toBe(
            'not_supported',
          );
          continue;
        }
        const eventId = `ev_hash_only_${field}_1`;
        expect(await final(h, h.sender.send(only(eventId, field), live()))).toEqual({ kind: 'accepted' });
        await h.sender.send(only(eventId, field), live());
        expect(h.counted(h.target, eventId), `the repeat rule of ${field}`).toBe(expectedAfterTwo(rule));
        // the platform has no click age rule for a hash: nothing but the event's own age refuses it
        expect(rule.clickMaxAgeMs).toBeNull();
      }
    },
  },
  {
    name: 'a message with no platform id and no hash is refused (invalid_message) and never leaves; so is one with two ids',
    async run(h) {
      const before = h.requests();
      const none = {
        eventId: 'ev_nothing_to_match_0000',
        target: h.target,
        eventTime: new Date(h.clock.now().getTime() - 60_000),
      } as unknown as AdResultMessage;
      expect(await errorCode(h.sender.send(none, live()))).toBe('invalid_message');
      const [kind] = kindsOf(h.sender);
      if (kind) {
        const other = PLATFORM_ID_KINDS.find((k) => k !== kind && h.sender.limits[k] !== undefined);
        if (other) {
          const two = message(h, kind, { eventId: 'ev_two_ids_0000', [other]: SAMPLE_IDS[other] });
          expect(await errorCode(h.sender.send(two, live()))).toBe('invalid_message');
        }
      }
      expect(h.requests()).toBe(before);
    },
  },
  {
    name: 'a hash that is not 64 lower-case hex characters is refused and the error holds no part of it',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      const before = h.requests();
      for (const bad of ['plain.person@example.invalid', 'A'.repeat(64), 'a'.repeat(63)])
        expect(await errorCode(h.sender.send(message(h, kind, { phoneSha256: bad }), live()))).toBe(
          'invalid_message',
        );
      expect(h.requests()).toBe(before);
    },
  },
  // M16-14b: the platform cannot say what became of a taken request
  {
    name: 'a check that answers not_known: the result is not known (never accepted, never refused), and nothing more is asked of the request',
    async run(h) {
      const check = h.sender.check?.bind(h.sender);
      if (!check) return;
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'take' });
      h.checkWill({ kind: 'not_known' });
      const first = await h.sender.send(message(h, kind), live());
      if (first.kind !== 'taken') throw new Error(`expected taken, got ${first.kind}`);
      expect(await check(first.requestId, live())).toEqual({ kind: 'not_known' });
    },
  },
  ...(['app', 'account'] as const).map(
    (scope): AdResultsCase => ({
      name: `daily_limit, scope ${scope}: the platform certainly did not count it; the answer names the scope, nothing is counted, and the same event id is accepted after`,
      async run(h) {
        const [kind] = kindsOf(h.sender);
        if (!kind) throw new Error('no kind');
        const eventId = `ev_daily_limit_${scope}_0000`;
        h.will({ kind: 'daily_limit', scope } as unknown as SimBehaviour);
        expect(await h.sender.send(message(h, kind, { eventId }), live())).toEqual({
          kind: 'daily_limit',
          scope,
        });
        expect(h.counted(h.target, eventId)).toBe(0);
        expect(await final(h, h.sender.send(message(h, kind, { eventId }), live()))).toEqual({
          kind: 'accepted',
        });
        expect(h.counted(h.target, eventId)).toBe(1);
      },
    }),
  ),
];
