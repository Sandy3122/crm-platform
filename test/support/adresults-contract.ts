// The AdResultSender contract (M16-12a). The same cases run on the simulator now and on the Meta and Google adapters
// over a local fake later (M16-13a, M16-14b). Synthetic data only: every id, hash and value here is made up.
import { expect } from 'vitest';
import {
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
} from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';

export interface AdResultsHarness {
  sender: AdResultSender;
  clock: TestClock;
  /** a target the platform knows: a Meta event name or a Google conversion action */
  target: string;
  /** the next requests are answered this way, one each */
  will(...behaviours: SimBehaviour[]): void;
  expireAccess(): void;
  reconnect(): void;
  block(on: boolean): void;
  /** answers every hanging request */
  release(): void;
  hanging(): number;
  /** every taken request is done (only for a sender with `check`) */
  settleTaken(): void;
  counted(target: string, eventId: string, mode?: SendMode): number;
  requests(): number;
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

export const adResultsContract: AdResultsCase[] = [
  {
    name: 'an accepted result is counted once, for every id kind the sender carries',
    async run(h) {
      expect(kindsOf(h.sender).length).toBeGreaterThan(0);
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_accepted_${kind}_000000`;
        expect(await h.sender.send(message(h, kind, { eventId }), live())).toEqual({ kind: 'accepted' });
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
      for (const kind of kindsOf(h.sender)) {
        const eventId = `ev_test_${kind}_000000000`;
        const answer = await h.sender.send(message(h, kind, { eventId }), {
          mode: 'test',
          signal: new AbortController().signal,
        });
        expect(answer).toEqual({ kind: 'accepted' });
        expect(h.counted(h.target, eventId, 'live')).toBe(0);
        expect(h.counted(h.target, eventId, 'test')).toBe(1);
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
        expect(await h.sender.send(message(h, kind, { eventId }), live())).toEqual({ kind: 'accepted' });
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
      expect(await second).toEqual({ kind: 'accepted' });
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
    name: 'expired access answers access_expired and counts nothing until reconnect',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.expireAccess();
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'access_expired' });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'access_expired' });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
      h.reconnect();
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'accepted' });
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
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'busy', retryAt });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'busy', retryAt: null });
      expect(h.counted(h.target, EVENT_ID)).toBe(0);
    },
  },
  {
    name: 'a refusal is final, carries a safe code and counts nothing; free text from the platform is not kept',
    async run(h) {
      const [kind] = kindsOf(h.sender);
      if (!kind) throw new Error('no kind');
      h.will({ kind: 'refuse', code: '100' }, { kind: 'refuse', code: `Invalid phone ${PLANTED.phone}` });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'refused', code: '100' });
      expect(await h.sender.send(message(h, kind), live())).toEqual({ kind: 'refused', code: 'unreadable' });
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
      expect(await h.sender.send(m, live())).toEqual({ kind: 'accepted' });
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
];
