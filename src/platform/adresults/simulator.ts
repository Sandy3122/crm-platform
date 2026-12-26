// The ad results simulator (M16-12a; plan section 5.2): an in-memory Meta or Google that receives lead results. Used by
// tests and by local development until the real adapters exist (M16-13a, M16-14b); it obeys the same contract as they
// will (test/support/adresults-contract.ts). Development and test only: refused in production. Synthetic data only.
//
// It counts events as the platform would, by target and event id, and obeys the repeat window and the age limits. It
// can accept, take and answer later, refuse, expire access, block, be busy, hang until released, and accept but lose
// the answer. It keeps each whole message it received, so a test can compare the exact fields.
import type { Clock } from '../clock/index.ts';
import { AdResultsError, safeRefusalCode } from './errors.ts';
import { isTooOld } from './pace.ts';
import {
  type AccessProblem,
  type AdPlatform,
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  checkAdResultMessage,
  type DailyLimitScope,
  MATCH_KEY_KINDS,
  type MatchKeyKind,
  type PlatformIdKind,
  platformIdOrNull,
  type SenderLimits,
  type SendMode,
  type SendOptions,
} from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The simulated platforms' limits, from the rules read on 2026-12-23 (TASKS-M16 "Outside rules"). The real adapters
 * own their values and read the rules again (M16-13a, M16-14b).
 */
export const SIMULATED_LIMITS: Record<AdPlatform, Readonly<Partial<Record<PlatformIdKind, SenderLimits>>>> = {
  meta: {
    metaLeadId: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
    fbc: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
    // a WhatsApp ad lead: Meta removes no repeats here
    ctwaClid: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'never' } },
  },
  google: {
    gclid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
    wbraid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
    gbraid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
  },
};

/**
 * M16-12a part 2b: the limits of a result matched by its hashes alone. Meta keeps the event id 48 hours as for its ids; Google
 * takes a result matched by the hashed phone or e-mail for 63 days (TASKS-M16, the Google rules), and has no click age for it.
 */
export const SIMULATED_MATCH_KEYS: Record<
  AdPlatform,
  Readonly<Partial<Record<MatchKeyKind, SenderLimits>>>
> = {
  meta: {
    phoneSha256: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
    emailSha256: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
  },
  google: {
    phoneSha256: { eventMaxAgeMs: 63 * DAY, clickMaxAgeMs: null, repeat: { kind: 'always' } },
    emailSha256: { eventMaxAgeMs: 63 * DAY, clickMaxAgeMs: null, repeat: { kind: 'always' } },
  },
};

/** How the simulated platform answers one request that reached it with valid access. */
export type SimBehaviour =
  | { readonly kind: 'accept' }
  /** taken: `check` answers `taken` until `settleTaken`, then `accepted` */
  | { readonly kind: 'take' }
  | { readonly kind: 'refuse'; readonly code: string }
  /** `taken` (default `no`): `maybe` is a 5xx after which the platform counted the event after all */
  | { readonly kind: 'busy'; readonly retryAt?: Date | null; readonly taken?: 'no' | 'maybe' }
  /** too new (a conversion action just made): not counted; send again at `retryAt` with the same event id */
  | { readonly kind: 'later'; readonly retryAt: Date }
  /** received and counted, but the answer is lost on the way back: `no_answer` */
  | { readonly kind: 'lose' }
  /** received and counted; the answer waits for `release` (then `accepted`) or for the signal (then `no_answer`) */
  | { readonly kind: 'hang' }
  /** M16-12a part 2b: a daily limit is used up (`scope` default `app`, as Google's is); certainly not counted */
  | { readonly kind: 'daily_limit'; readonly scope?: DailyLimitScope };

/** How the simulated platform answers the next `check` of a taken request (instead of `taken` or `accepted`). */
export type SimCheckBehaviour =
  /** the click is too new: the event was not kept (no longer counted); send again at `retryAt`, same event id */
  | { readonly kind: 'later'; readonly retryAt: Date }
  /** the event was refused after all (an expired or unknown click): no longer counted */
  | { readonly kind: 'refuse'; readonly code: string }
  /** M16-14b: the platform cannot say what became of it (a duplicate id): it stays counted as it was */
  | { readonly kind: 'not_known' }
  /** M16-14b: too many questions now (nothing changes; asked again later) */
  | { readonly kind: 'busy' };

export interface ReceivedMessage {
  readonly message: AdResultMessage;
  readonly mode: SendMode;
  readonly at: Date;
}

export interface AdResultsSimulatorOptions {
  readonly platform: AdPlatform;
  readonly clock: Clock;
  /** Passed in by the composition root, never read from the process here. Only `development` and `test` may run it. */
  readonly env: { readonly NODE_ENV?: string | undefined };
  /** Other limits than SIMULATED_LIMITS, for a test of one rule. */
  readonly limits?: Readonly<Partial<Record<PlatformIdKind, SenderLimits>>>;
  /** Other match keys than SIMULATED_MATCH_KEYS (an empty object: a sender that matches by no hash). */
  readonly matchKeys?: Readonly<Partial<Record<MatchKeyKind, SenderLimits>>>;
}

export interface AdResultsSimulatorControls {
  /** The next requests are answered this way, one behaviour each, in order. */
  will(...behaviours: SimBehaviour[]): void;
  /** Every request without a queued behaviour is answered this way (null: accept). */
  willAlways(behaviour: SimBehaviour | null): void;
  /** The token or access ends: every request answers `access_expired` with this code until `reconnect`. */
  expireAccess(code?: AccessProblem): void;
  reconnect(): void;
  /** The platform blocks the account or dataset: every request answers `blocked` until called with false. */
  block(on: boolean): void;
  /** When the click behind this id happened (for the click age limit). */
  clickAt(idValue: string, at: Date): void;
  /** Answers every hanging request with `accepted`. */
  release(): void;
  /** How many requests hang right now. */
  hanging(): number;
  /** Every `taken` request is done: `check` answers `accepted`. */
  settleTaken(): void;
  /** The next checks of taken requests are answered this way, one each, in order. */
  checkWill(...behaviours: SimCheckBehaviour[]): void;
  /** How many times the platform counts this event (live by default; test events are counted apart). */
  counted(target: string, eventId: string, mode?: SendMode): number;
  /** How many requests reached the simulator (send and check). */
  requests(): number;
  /** Every whole message that reached the simulator, in order (copies). */
  received(): readonly ReceivedMessage[];
}

interface Count {
  n: number;
  lastAt: number;
}

const copyMessage = (m: AdResultMessage): AdResultMessage =>
  ({ ...m, eventTime: new Date(m.eventTime.getTime()) }) as AdResultMessage;

export function createSimulatedAdResults(opts: AdResultsSimulatorOptions): {
  sender: AdResultSender;
  controls: AdResultsSimulatorControls;
} {
  if (opts.env.NODE_ENV !== 'development' && opts.env.NODE_ENV !== 'test')
    throw new AdResultsError('refused_in_production');

  const limits = opts.limits ?? SIMULATED_LIMITS[opts.platform];
  const matchKeys = opts.matchKeys ?? SIMULATED_MATCH_KEYS[opts.platform];
  /** the rule of a hash-only message: the strictest of its hashes this sender matches by (none: not supported) */
  const keyRule = (m: AdResultMessage): SenderLimits | undefined => {
    const rules = MATCH_KEY_KINDS.filter((k) => (m as Partial<Record<MatchKeyKind, string>>)[k] !== undefined)
      .map((k) => matchKeys[k])
      .filter((r): r is SenderLimits => r !== undefined);
    return rules.sort((a, b) => a.eventMaxAgeMs - b.eventMaxAgeMs)[0];
  };
  const queue: SimBehaviour[] = [];
  let always: SimBehaviour | null = null;
  let expired: AccessProblem | null = null;
  let blocked = false;
  const clicks = new Map<string, Date>();
  const counts = new Map<string, Count>();
  const received: ReceivedMessage[] = [];
  const hangers = new Set<(a: AdResultAnswer) => void>();
  /** `first`: this taken request was the first arrival of its event (an earlier lost try had not counted it already) */
  const taken = new Map<string, { state: 'pending' | 'done'; key: string; first: boolean }>();
  const checkQueue: SimCheckBehaviour[] = [];
  let requestCount = 0;
  let takenSeq = 0;

  const key = (mode: SendMode, target: string, eventId: string) => `${mode}\u0000${target}\u0000${eventId}`;

  /** Counts an arrival; answers whether it was the first of its event. */
  function arrive(m: AdResultMessage, mode: SendMode, rule: SenderLimits): boolean {
    const now = opts.clock.now().getTime();
    const k = key(mode, m.target, m.eventId);
    const c = counts.get(k);
    if (!c) {
      counts.set(k, { n: 1, lastAt: now });
      return true;
    }
    const r = rule.repeat;
    if (r.kind === 'never' || (r.kind === 'within' && now - c.lastAt >= r.ms)) {
      c.n += 1;
      c.lastAt = now;
    }
    return false;
  }

  function hang(signal: AbortSignal): Promise<AdResultAnswer> {
    return new Promise((resolve) => {
      const done = (a: AdResultAnswer): void => {
        hangers.delete(done);
        signal.removeEventListener('abort', onAbort);
        resolve(a);
      };
      const onAbort = (): void => done({ kind: 'no_answer' });
      hangers.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  const sender: AdResultSender = {
    platform: opts.platform,
    limits,
    matchKeys,
    async send(input, o) {
      const m = checkAdResultMessage(input);
      const id = platformIdOrNull(m);
      const rule = id ? limits[id.kind] : keyRule(m);
      if (!rule) throw new AdResultsError('not_supported');
      if (o.signal.aborted) return { kind: 'no_answer' }; // never left us
      requestCount += 1;
      const now = opts.clock.now();
      received.push({ message: copyMessage(m), mode: o.mode, at: now });
      if (expired) return { kind: 'access_expired', code: expired };
      if (blocked) return { kind: 'blocked' };
      if (isTooOld({ limits: rule, eventTime: m.eventTime, now }))
        return { kind: 'refused', code: 'event_too_old' };
      if (id && isTooOld({ limits: rule, eventTime: now, clickTime: clicks.get(id.value) ?? null, now }))
        return { kind: 'refused', code: 'click_too_old' };

      const b = queue.shift() ?? always ?? { kind: 'accept' };
      switch (b.kind) {
        case 'refuse':
          return { kind: 'refused', code: safeRefusalCode(b.code) };
        case 'busy': {
          const taken = b.taken ?? 'no';
          if (taken === 'maybe') arrive(m, o.mode, rule);
          return { kind: 'busy', retryAt: b.retryAt ?? null, taken };
        }
        case 'later':
          return { kind: 'later', retryAt: new Date(b.retryAt.getTime()) };
        case 'daily_limit':
          return { kind: 'daily_limit', scope: b.scope ?? 'app' };
        case 'accept':
          arrive(m, o.mode, rule);
          return { kind: 'accepted' };
        case 'take': {
          const first = arrive(m, o.mode, rule);
          takenSeq += 1;
          const requestId = `sim-request-${takenSeq}`;
          taken.set(requestId, { state: 'pending', key: key(o.mode, m.target, m.eventId), first });
          return { kind: 'taken', requestId };
        }
        case 'lose':
          arrive(m, o.mode, rule);
          return { kind: 'no_answer' };
        case 'hang':
          arrive(m, o.mode, rule);
          return hang(o.signal);
      }
    },
    async check(requestId: string, o: SendOptions) {
      if (o.signal.aborted) return { kind: 'no_answer' };
      requestCount += 1;
      if (expired) return { kind: 'access_expired', code: expired };
      const t = taken.get(requestId);
      if (!t) return { kind: 'refused', code: 'unknown_request' };
      if (t.state === 'done') return { kind: 'accepted' };
      const b = checkQueue.shift();
      if (!b) return { kind: 'taken', requestId }; // still working: ask later
      if (b.kind === 'busy') return { kind: 'busy', retryAt: null, taken: 'no' };
      if (b.kind === 'not_known') {
        taken.delete(requestId);
        return { kind: 'not_known' };
      }
      // the platform did not keep this request after all; a copy an earlier lost try brought stays counted
      taken.delete(requestId);
      const c = counts.get(t.key);
      if (t.first && c) {
        if (c.n > 1) c.n -= 1;
        else counts.delete(t.key);
      }
      return b.kind === 'later'
        ? { kind: 'later', retryAt: new Date(b.retryAt.getTime()) }
        : { kind: 'refused', code: safeRefusalCode(b.code) };
    },
  };

  const controls: AdResultsSimulatorControls = {
    will: (...behaviours) => {
      queue.push(...behaviours);
    },
    willAlways: (behaviour) => {
      always = behaviour;
    },
    expireAccess: (code = 'expired') => {
      expired = code;
    },
    reconnect: () => {
      expired = null;
    },
    block: (on) => {
      blocked = on;
    },
    clickAt: (idValue, at) => {
      clicks.set(idValue, new Date(at.getTime()));
    },
    release: () => {
      for (const done of [...hangers]) done({ kind: 'accepted' });
    },
    hanging: () => hangers.size,
    settleTaken: () => {
      for (const t of taken.values()) t.state = 'done';
    },
    checkWill: (...behaviours) => {
      checkQueue.push(...behaviours);
    },
    counted: (target, eventId, mode = 'live') => counts.get(key(mode, target, eventId))?.n ?? 0,
    requests: () => requestCount,
    received: () =>
      received.map((r) => ({ message: copyMessage(r.message), mode: r.mode, at: new Date(r.at) })),
  };
  return { sender, controls };
}
