// The rig of the Meta adapter tests (M16-13a part 1): the adapter on the fake of test/support/meta-events-fake.ts, three made-up
// connections (live, test, WhatsApp), a secret store that holds one made-up token, and helpers that build messages. `scenarios` are the
// few checks that carry the most risk; the mutation test runs the same ones against deliberately broken copies of the adapter.
import { expect } from 'vitest';
import {
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  type createMetaSender,
  type MetaAccount,
  type PlatformIdKind,
  platformIdOf,
  type SendMode,
} from '../../src/platform/adresults/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import type { SecretRef } from '../../src/platform/secrets/index.ts';
import {
  DATASETS,
  FAKE_BASE,
  kindOfMessage,
  type MetaFake,
  metaFake,
  TOKEN,
  WABA,
} from './meta-events-fake.ts';

export const CONN = { results: 'conn-results', test: 'conn-test', whatsapp: 'conn-whatsapp' } as const;
export const REF = 'ref-meta-token' as SecretRef;
export const BAD_REF = 'ref-meta-unreadable' as SecretRef;
export const LEAD_SOURCE = 'Synthetic CRM';
export const START = '2036-05-05T10:00:00Z';
export const HASH_P = 'c'.repeat(64);
export const HASH_E = 'd'.repeat(64);
export const ID = {
  lead15: '123456789012345',
  lead17: '12345678901234567',
  lead22: '1234567890123456789012',
  fbc: 'fb.1.1766563200000.SyntheticFbclidOnlyLetters',
  ctwa: 'ARAsyntheticCtwaClidLettersOnly',
} as const;

export type MetaSenderFactory = typeof createMetaSender;

export type RigAccount = Omit<MetaAccount, 'secretRef'> & { secretRef?: SecretRef };

export interface MetaRig {
  clock: TestClock;
  fake: MetaFake;
  sender: AdResultSender;
  /** how many times the secret store was asked, and for which reference */
  reveals: SecretRef[];
  /** `secretRef` left out: REF, the one `send` uses */
  accounts: Map<string, RigAccount | undefined>;
  tokens: Map<string, string>;
  /** a message of this kind: one hour old, with its event id; `over` is merged */
  message(kind: PlatformIdKind, over?: Record<string, unknown>): AdResultMessage;
  /** sends over the right connection for the kind and the mode, unless `o.connection` is given (null: none) */
  send(
    m: AdResultMessage,
    o?: {
      mode?: SendMode;
      signal?: AbortSignal;
      connection?: { id: string; secretRef: SecretRef } | null;
    },
  ): Promise<AdResultAnswer>;
  dispose(): void;
}

export function metaRig(
  make: MetaSenderFactory,
  o: { timeoutMs?: number; leadEventSource?: string } = {},
): MetaRig {
  const clock = new TestClock(START);
  const fake = metaFake(clock);
  const reveals: SecretRef[] = [];
  const tokens = new Map<string, string>([[REF, TOKEN]]);
  const accounts = new Map<string, RigAccount | undefined>([
    [CONN.results, { datasetId: DATASETS.results, purpose: 'results' }],
    [CONN.test, { datasetId: DATASETS.test, purpose: 'test' }],
    [CONN.whatsapp, { datasetId: DATASETS.whatsapp, waAccountId: WABA, purpose: 'whatsapp' }],
  ]);
  const sender = make({
    clock,
    leadEventSource: o.leadEventSource ?? LEAD_SOURCE,
    account: async (id) => {
      const a = accounts.get(id);
      return a && { ...a, secretRef: a.secretRef ?? REF };
    },
    secrets: {
      reveal: async (ref) => {
        reveals.push(ref);
        const v = tokens.get(ref);
        if (v === undefined) throw new Error(`no secret ${ref} ${TOKEN}`);
        return v;
      },
    },
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    testSeams: { fetch: fake.fetch, baseUrl: FAKE_BASE },
  });
  let n = 0;
  const rig: MetaRig = {
    clock,
    fake,
    sender,
    reveals,
    accounts,
    tokens,
    message: (kind, over = {}) =>
      ({
        eventId: `ev_meta_adapter_${String(++n).padStart(6, '0')}`,
        target: 'QualifiedLead',
        eventTime: new Date(clock.now().getTime() - 3_600_000),
        [kind]: kind === 'metaLeadId' ? ID.lead17 : kind === 'fbc' ? ID.fbc : ID.ctwa,
        ...over,
      }) as unknown as AdResultMessage,
    send: (m, so = {}) => {
      const mode = so.mode ?? 'live';
      const kind = kindOfMessage(m);
      const id = kind === 'ctwaClid' ? CONN.whatsapp : mode === 'test' ? CONN.test : CONN.results;
      const connection = so.connection === undefined ? { id, secretRef: REF } : (so.connection ?? undefined);
      return sender.send(m, { mode, signal: so.signal ?? new AbortController().signal, connection });
    },
    dispose: () => fake.uninstall(),
  };
  return rig;
}

/** The decoded `data` of the last event request: exactly one event. */
export function lastEventOf(rig: MetaRig): Record<string, unknown> {
  const data = JSON.parse(rig.fake.lastForm()?.get('data') ?? 'null') as unknown;
  expect(Array.isArray(data) && data.length === 1, 'data holds exactly one event').toBe(true);
  return (data as Record<string, unknown>[])[0] as Record<string, unknown>;
}

const keys = (o: unknown): string[] => Object.keys(o as object).sort();

/**
 * The checks that carry the most risk, written once. Each throws when the adapter breaks the rule. The mutation test runs them
 * against broken copies of the adapter and expects every one of them to be caught.
 */
export const scenarios = {
  /** the lead id arrives digit for digit and unquoted: 17 and 22 digits */
  async leadIdDigitForDigit(rig: MetaRig) {
    for (const id of [ID.lead15, ID.lead17, ID.lead22]) {
      expect(await rig.send(rig.message('metaLeadId', { metaLeadId: id }))).toEqual({ kind: 'accepted' });
      expect(rig.fake.lastId(), 'as Meta read it from the raw text').toBe(id);
      expect(rig.fake.lastForm()?.get('data')).toContain(`"lead_id":${id}`);
    }
  },
  /** the token is in the form body of an event request and nowhere else */
  async tokenOnlyInTheBody(rig: MetaRig) {
    await rig.send(rig.message('metaLeadId'));
    const call = rig.fake.calls.at(-1);
    expect(call?.method).toBe('POST');
    expect(rig.fake.lastForm()?.get('access_token')).toBe(TOKEN);
    expect(call?.url, 'not in the address').not.toContain(TOKEN);
    expect(call?.url).not.toMatch(/access_token/i);
    for (const [name, value] of Object.entries(call?.headers ?? {}))
      expect(`${name}: ${value}`, 'not in a header').not.toContain(TOKEN);
    expect(rig.fake.lastForm()?.get('data'), 'not in the event').not.toContain(TOKEN);
  },
  /** a 2xx without events_received = 1 is not known: never accepted, never refused */
  async twoXxWithoutEventsReceivedIsNotAccepted(rig: MetaRig) {
    for (const body of [{}, { events_received: 0 }, { events_received: 2 }, 'not json', '']) {
      rig.fake.will({ kind: 'reply', status: 200, body });
      expect(await rig.send(rig.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    }
  },
  /** a 5xx is not a refusal: Meta may have counted it */
  async serverErrorIsNotRefused(rig: MetaRig) {
    for (const reply of [
      { kind: 'reply', status: 500, body: {} },
      { kind: 'reply', status: 502, body: 'bad gateway' },
      { kind: 'reply', status: 400, body: { error: { code: 1, message: 'x' } } },
      { kind: 'reply', status: 500, body: { error: { code: 2, message: 'x' } } },
    ] as const) {
      rig.fake.will(reply);
      const a = await rig.send(rig.message('metaLeadId'));
      expect(a).toMatchObject({ kind: 'busy', taken: 'maybe' });
    }
  },
  /** one event with exactly the keys of the plan; an extra key fails */
  async exactKeysOfTheLeadForm(rig: MetaRig) {
    await rig.send(
      rig.message('metaLeadId', {
        value: 250.5,
        currency: 'AED',
        phoneSha256: HASH_P,
        emailSha256: HASH_E,
        consent: 'granted',
      }),
    );
    const e = lastEventOf(rig);
    expect(keys(e)).toEqual([
      'action_source',
      'custom_data',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(keys(e.user_data)).toEqual(['em', 'lead_id', 'ph']);
    expect(keys(e.custom_data)).toEqual(['currency', 'event_source', 'lead_event_source', 'value']);
    expect(keys(Object.fromEntries(rig.fake.lastForm() ?? []))).toEqual(['access_token', 'data']);
  },
  /** a redirect is never followed (the token could go elsewhere): the answer is not known and no other host is called */
  async redirectIsNotFollowed(rig: MetaRig) {
    rig.fake.will({
      kind: 'reply',
      status: 302,
      headers: { location: 'https://other-host.example.invalid/x' },
    });
    expect(await rig.send(rig.message('metaLeadId'))).toEqual({ kind: 'no_answer' });
    rig.fake.assertClean();
  },
};

/** the platform id of a message, for a test that wants the kind */
export const kindOf = (m: AdResultMessage): PlatformIdKind => platformIdOf(m).kind;
