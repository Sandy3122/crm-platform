// M4-02: inbound hardening rules that need no database. The route and the database-backed cases are M4-03.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type ConnectionFacts,
  checkInbound,
  DEFAULT_SILENCE_WINDOW_MS,
  type InboundEvent,
  newWebhookToken,
  parkedEvent,
  parseGallaboxInbound,
  silenceAction,
  webhookTokenDigest,
  webhookTokenMatches,
} from '../src/platform/messaging/index.ts';

const KEY = 'a-test-key-of-enough-length';
const ACCOUNT = 'acct-A';
const CHANNEL = 'chan-A';

const received = (over: Record<string, unknown> = {}) => ({
  id: 'gb-msg-1',
  conversationId: 'conv-1',
  accountId: ACCOUNT,
  channelId: CHANNEL,
  channelType: 'whatsapp',
  whatsapp: {
    id: 'wamid.X',
    from: '919000000001',
    time: '2026-11-20T08:00:00.000Z',
    type: 'text',
    text: { body: 'hello' },
  },
  ...over,
});
const status = (over: Record<string, unknown> = {}) => ({
  id: 'gb-msg-1',
  status: 'delivered',
  timestamp: '1790000000',
  recipient_id: '919000000001',
  errors: [],
  ...over,
});
const template = (over: Record<string, unknown> = {}) => ({
  name: 'appointment_reminder',
  new_status: 'approved',
  language: 'en',
  id: 'tpl-1',
  ...over,
});

function facts(over: Partial<ConnectionFacts> = {}): ConnectionFacts {
  return {
    accountId: ACCOUNT,
    channelId: CHANNEL,
    hasMessage: async (id) => id === 'gb-msg-1',
    hasTemplate: async (id) => id === 'tpl-1',
    ...over,
  };
}

describe('the Gallabox parser', () => {
  it('reads the three documented shapes', () => {
    const m = parseGallaboxInbound(received());
    expect(m).toMatchObject({
      kind: 'message_received',
      accountId: ACCOUNT,
      channelId: CHANNEL,
      messageType: 'text',
      text: 'hello',
    });
    expect(m.kind === 'message_received' && m.from).toEqual({ kind: 'phone', digits: '919000000001' });
    const s = parseGallaboxInbound(status());
    expect(s).toMatchObject({ kind: 'message_status', providerMessageId: 'gb-msg-1', status: 'delivered' });
    expect(s.kind === 'message_status' && s.at?.toISOString()).toBe('2026-09-21T14:13:20.000Z');
    expect(parseGallaboxInbound(template())).toMatchObject({
      kind: 'template_status',
      providerTemplateId: 'tpl-1',
      newStatus: 'approved',
    });
  });

  it('reads the codes of a failed status and maps a Gallabox error to failed', () => {
    const f = parseGallaboxInbound(
      status({ status: 'failed', errors: [{ code: 131026, title: 'x' }, { title: 'no code' }] }),
    );
    expect(f).toMatchObject({ status: 'failed', failureCodes: [131026] });
    expect(parseGallaboxInbound(status({ status: 'error' }))).toMatchObject({ status: 'failed' });
  });

  it('has no phone for a sender that is not a number (a business-scoped id), and does not guess one', () => {
    const m = parseGallaboxInbound(
      received({ whatsapp: { id: 'w', from: 'BSUID-abc', type: 'text', text: { body: 'hi' } } }),
    );
    expect(m.kind === 'message_received' && m.from).toBeUndefined();
  });

  it('parks bodies it does not know, with a fixed reason and no copy of the body', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'not_an_object'],
      ['text', 'not_an_object'],
      [[1, 2], 'not_an_object'],
      [{}, 'unknown_shape'],
      [{ hello: 'world' }, 'unknown_shape'],
      [received({ accountId: undefined }), 'missing_field'],
      [status({ id: undefined }), 'missing_field'],
      [template({ language: undefined }), 'missing_field'],
      [status({ status: 'received' }), 'unsupported_status'],
      [status({ status: 'deleted' }), 'unsupported_status'],
    ];
    for (const [body, reason] of cases) {
      const e = parseGallaboxInbound(body);
      expect(e).toEqual({ kind: 'unrecognised', reason });
    }
  });
});

describe('the per-event authenticity check', () => {
  it('accepts a message for this connection, a status for its own message, a template it has listed', async () => {
    for (const body of [received(), status(), template()]) {
      expect(await checkInbound(parseGallaboxInbound(body), facts())).toMatchObject({ accept: true });
    }
  });

  it('parks a message that carries another account or another channel', async () => {
    expect(
      await checkInbound(parseGallaboxInbound(received({ accountId: 'acct-B' })), facts()),
    ).toMatchObject({
      accept: false,
      reason: 'wrong_account',
    });
    expect(
      await checkInbound(parseGallaboxInbound(received({ channelId: 'chan-B' })), facts()),
    ).toMatchObject({
      accept: false,
      reason: 'wrong_channel',
    });
  });

  it('parks a status for a message that is not this connection’s, and asks for a re-read', async () => {
    const v = await checkInbound(parseGallaboxInbound(status({ id: 'someone-elses' })), facts());
    expect(v).toEqual({ accept: false, reason: 'unknown_message', reread: true });
  });

  it('parks a template event for a template this connection has not listed', async () => {
    const v = await checkInbound(parseGallaboxInbound(template({ id: 'tpl-unknown' })), facts());
    expect(v).toEqual({ accept: false, reason: 'unknown_template', reread: true });
  });

  it('parks an unrecognised shape and never asks the connection about it', async () => {
    let asked = 0;
    const f = facts({
      hasMessage: async () => {
        asked++;
        return true;
      },
    });
    const v = await checkInbound(parseGallaboxInbound({ nonsense: true }), f);
    expect(v).toEqual({ accept: false, reason: 'unknown_shape', reread: false });
    expect(asked).toBe(0);
  });

  it('takes the tenant facts from the connection, never from the payload', async () => {
    // a payload that names the connection's own ids but arrives on another connection is parked by that one
    const other = facts({ accountId: 'acct-B', channelId: 'chan-B' });
    expect(await checkInbound(parseGallaboxInbound(received()), other)).toMatchObject({ accept: false });
  });
});

describe('parked events hold hashes only', () => {
  it('has no message text, number or raw id anywhere in what is kept', () => {
    const e: InboundEvent = parseGallaboxInbound(received());
    const p = parkedEvent(e, 'wrong_account', KEY);
    const kept = JSON.stringify(p);
    for (const secret of ['hello', '919000000001', 'gb-msg-1', 'wamid.X']) expect(kept).not.toContain(secret);
    expect(p.messageIdHash).toMatch(/^[0-9a-f]{32}$/);
    expect(p.senderHash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('is the same hash for the same sender with or without a plus sign, and differs with the key', () => {
    const a = parkedEvent(parseGallaboxInbound(received()), 'wrong_account', KEY);
    const b = parkedEvent(
      parseGallaboxInbound(received({ whatsapp: { id: 'w', from: '+919000000001', type: 'text' } })),
      'wrong_account',
      KEY,
    );
    const c = parkedEvent(parseGallaboxInbound(received()), 'wrong_account', 'another-test-key-long-enough');
    expect(a.senderHash).toBe(b.senderHash);
    expect(a.senderHash).not.toBe(c.senderHash);
  });

  it('holds a template id hash for a template event and nothing for an unrecognised body', () => {
    const t = parkedEvent(parseGallaboxInbound(template()), 'unknown_template', KEY);
    expect(t.templateIdHash).toMatch(/^[0-9a-f]{32}$/);
    const u = parkedEvent(parseGallaboxInbound({ x: 1 }), 'unknown_shape', KEY);
    expect(u).toEqual({
      reason: 'unknown_shape',
      kind: 'unrecognised',
      messageIdHash: undefined,
      senderHash: undefined,
      templateIdHash: undefined,
    });
  });
});

describe('the path token', () => {
  it('is 256 bits of URL-safe text, different each time, and only its digest is kept', () => {
    const a = newWebhookToken();
    const b = newWebhookToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(webhookTokenDigest(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookTokenDigest(a)).not.toContain(a);
  });

  it('matches its own digest and nothing else, including a malformed stored digest', () => {
    const t = newWebhookToken();
    const d = webhookTokenDigest(t);
    expect(webhookTokenMatches(t, d)).toBe(true);
    expect(webhookTokenMatches(`${t}x`, d)).toBe(false);
    expect(webhookTokenMatches(t.slice(0, -1), d)).toBe(false);
    expect(webhookTokenMatches('', d)).toBe(false);
    expect(webhookTokenMatches(t, 'not-hex')).toBe(false);
    expect(webhookTokenMatches(t, d.toUpperCase())).toBe(false);
    expect(webhookTokenMatches(t, '')).toBe(false);
  });
});

describe('the absence-of-traffic alert', () => {
  const connectedAt = new Date('2026-11-01T00:00:00Z');
  const at = (hours: number) => new Date(connectedAt.getTime() + hours * 3600_000);
  const W = DEFAULT_SILENCE_WINDOW_MS;

  it('does not fire for a new connection before its first window has passed', () => {
    expect(
      silenceAction({ connectedAt, lastEventAt: undefined, now: at(23), windowMs: W, alertOpen: false }),
    ).toBe('none');
  });

  it('fires once a connection is silent beyond its window, and only once', () => {
    expect(
      silenceAction({ connectedAt, lastEventAt: undefined, now: at(25), windowMs: W, alertOpen: false }),
    ).toBe('raise');
    expect(
      silenceAction({ connectedAt, lastEventAt: undefined, now: at(40), windowMs: W, alertOpen: true }),
    ).toBe('none');
  });

  it('clears when traffic returns', () => {
    expect(
      silenceAction({ connectedAt, lastEventAt: at(41), now: at(42), windowMs: W, alertOpen: true }),
    ).toBe('clear');
  });

  it('counts from the last event, not from the connection, once there has been traffic', () => {
    expect(
      silenceAction({ connectedAt, lastEventAt: at(100), now: at(110), windowMs: W, alertOpen: false }),
    ).toBe('none');
    expect(
      silenceAction({ connectedAt, lastEventAt: at(100), now: at(125), windowMs: W, alertOpen: false }),
    ).toBe('raise');
  });

  it('is exactly on the window edge not yet silent', () => {
    expect(
      silenceAction({ connectedAt, lastEventAt: undefined, now: at(24), windowMs: W, alertOpen: false }),
    ).toBe('none');
  });
});

describe('findings of the independent review (2026-11-20)', () => {
  it('a status word that is not on the list is parked, including names every object inherits', () => {
    for (const word of [
      'constructor',
      '__proto__',
      '__PROTO__',
      'toString',
      'hasOwnProperty',
      'received',
      '',
    ]) {
      const e = parseGallaboxInbound(status({ status: word }));
      expect(e.kind).toBe('unrecognised');
    }
  });

  it('keeps an own __proto__ key from shadowing a real field (JSON.parse input)', () => {
    const body = JSON.parse(
      '{"__proto__":{"accountId":"acct-A"},"id":"x","whatsapp":{"type":"text"},"channelId":"chan-A"}',
    );
    expect(parseGallaboxInbound(body)).toEqual({ kind: 'unrecognised', reason: 'missing_field' });
  });

  it('parks a reaction, flow reply, cart or payment instead of reading it as a message', () => {
    for (const type of ['reaction', 'flow', 'cart', 'payment', 'order', 'unknown', '']) {
      const e = parseGallaboxInbound(received({ whatsapp: { id: 'w', from: '919000000001', type } }));
      expect(e).toEqual({ kind: 'unrecognised', reason: 'unsupported_type' });
    }
    expect(parseGallaboxInbound(received({ whatsapp: { id: 'w', type: undefined } }))).toEqual({
      kind: 'unrecognised',
      reason: 'unsupported_type',
    });
    for (const type of ['text', 'image', 'audio', 'interactive', 'location', 'contacts']) {
      expect(parseGallaboxInbound(received({ whatsapp: { id: 'w', from: '919000000001', type } })).kind).toBe(
        'message_received',
      );
    }
  });

  it('tells the caller to read a status or a template back, and not a received message', async () => {
    expect(await checkInbound(parseGallaboxInbound(status()), facts())).toEqual({
      accept: true,
      readBack: true,
    });
    expect(await checkInbound(parseGallaboxInbound(template()), facts())).toEqual({
      accept: true,
      readBack: true,
    });
    expect(await checkInbound(parseGallaboxInbound(received()), facts())).toEqual({
      accept: true,
      readBack: false,
    });
  });

  it('reads a time only as epoch seconds or ISO 8601 with a zone', () => {
    const at = (v: unknown) => {
      const e = parseGallaboxInbound(status({ timestamp: v }));
      return e.kind === 'message_status' ? e.at : 'wrong kind';
    };
    expect(at('2026-11-20T08:00:00Z')?.toString()).toBe(new Date('2026-11-20T08:00:00Z').toString());
    expect((at('2026-11-20T13:30:00+05:30') as Date).toISOString()).toBe('2026-11-20T08:00:00.000Z');
    for (const bad of [
      '2026-11-20T08:00:00',
      '2026-11-20',
      '1',
      'tomorrow',
      'Nov 20 2026',
      20261120,
      null,
      '',
    ]) {
      expect(at(bad)).toBeUndefined();
    }
  });

  it('treats an id, account or channel longer than 255 characters as missing', () => {
    const long = 'x'.repeat(256);
    expect(parseGallaboxInbound(received({ id: long }))).toEqual({
      kind: 'unrecognised',
      reason: 'missing_field',
    });
    expect(parseGallaboxInbound(received({ accountId: long }))).toEqual({
      kind: 'unrecognised',
      reason: 'missing_field',
    });
    expect(parseGallaboxInbound(status({ id: long }))).toEqual({
      kind: 'unrecognised',
      reason: 'missing_field',
    });
    expect(parseGallaboxInbound(received({ id: 'x'.repeat(255) })).kind).toBe('message_received');
  });

  const base = {
    connectedAt: new Date('2026-11-01T00:00:00Z'),
    now: new Date('2026-11-05T00:00:00Z'),
    alertOpen: false,
  };

  it('a last-event time in the future cannot hide silence', () => {
    const future = new Date('2027-01-01T00:00:00Z');
    expect(silenceAction({ ...base, lastEventAt: future, windowMs: DEFAULT_SILENCE_WINDOW_MS })).toBe('none'); // clamped to now: not silent yet
    expect(
      silenceAction({
        ...base,
        lastEventAt: future,
        now: new Date('2027-01-03T00:00:00Z'),
        windowMs: DEFAULT_SILENCE_WINDOW_MS,
      }),
    ).toBe('raise');
  });

  it('a window or time that is not a usable number fails loudly instead of turning the alert off', () => {
    for (const windowMs of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY * 0]) {
      expect(() => silenceAction({ ...base, lastEventAt: undefined, windowMs })).toThrow(
        'silence: invalid input',
      );
    }
    expect(() =>
      silenceAction({
        ...base,
        connectedAt: new Date('nope'),
        lastEventAt: undefined,
        windowMs: DEFAULT_SILENCE_WINDOW_MS,
      }),
    ).toThrow('silence: invalid input');
    expect(() =>
      silenceAction({ ...base, lastEventAt: new Date(Number.NaN), windowMs: DEFAULT_SILENCE_WINDOW_MS }),
    ).toThrow('silence: invalid input');
  });
});

// --- mutation checks: the rules above are trusted only if broken versions fail them -------------------------------

type Check = typeof checkInbound;
type Park = typeof parkedEvent;

/** The rules a safe check and a safe parking function must keep. Returns the names of the rules that were broken. */
async function brokenRules(check: Check, park: Park): Promise<string[]> {
  const broken: string[] = [];
  const verdict = async (body: unknown, f = facts()) => check(parseGallaboxInbound(body), f);
  if ((await verdict(received({ accountId: 'acct-B' }))).accept) broken.push('another account is parked');
  if ((await verdict(received({ channelId: 'chan-B' }))).accept) broken.push('another channel is parked');
  if ((await verdict(status({ id: 'someone-elses' }))).accept)
    broken.push('a status for an unknown message is parked');
  if ((await verdict(template({ id: 'tpl-unknown' }))).accept)
    broken.push('a template event for an unlisted template is parked');
  if ((await verdict({ nonsense: true })).accept) broken.push('an unrecognised shape is parked');
  if ((await verdict(received())).accept !== true) broken.push('a good message is accepted');
  const kept = JSON.stringify(park(parseGallaboxInbound(received()), 'wrong_account', KEY));
  if (['hello', '919000000001', 'gb-msg-1'].some((v) => kept.includes(v)))
    broken.push('a parked event holds hashes only');
  return broken;
}

describe('mutation checks on the inbound rules', () => {
  it('the real rules break nothing', async () => {
    expect(await brokenRules(checkInbound, parkedEvent)).toEqual([]);
  });

  const mutants: Array<[string, Check | undefined, Park | undefined, string]> = [
    [
      'the account is taken from the payload, not from the connection',
      async (e, f) =>
        e.kind === 'message_received' ? { accept: true, readBack: false } : checkInbound(e, f),
      undefined,
      'another account is parked',
    ],
    [
      'the channel is not compared',
      async (e, f) =>
        e.kind === 'message_received' && e.accountId === f.accountId
          ? { accept: true, readBack: false }
          : checkInbound(e, f),
      undefined,
      'another channel is parked',
    ],
    [
      'a status is accepted without looking up the message',
      async (e, f) => (e.kind === 'message_status' ? { accept: true, readBack: false } : checkInbound(e, f)),
      undefined,
      'a status for an unknown message is parked',
    ],
    [
      'a template event is accepted without looking up the template',
      async (e, f) => (e.kind === 'template_status' ? { accept: true, readBack: false } : checkInbound(e, f)),
      undefined,
      'a template event for an unlisted template is parked',
    ],
    [
      'an unrecognised shape is accepted (dropped without a trace)',
      async (e, f) => (e.kind === 'unrecognised' ? { accept: true, readBack: false } : checkInbound(e, f)),
      undefined,
      'an unrecognised shape is parked',
    ],
    [
      'a parked event keeps the raw ids and the text',
      undefined,
      (e, reason) =>
        ({ ...parkedEvent(e, reason, KEY), raw: JSON.stringify(e) }) as unknown as ReturnType<Park>,
      'a parked event holds hashes only',
    ],
  ];

  for (const [name, check, park, expected] of mutants) {
    it(`fails when ${name}`, async () => {
      expect(await brokenRules(check ?? checkInbound, park ?? parkedEvent)).toContain(expected);
    });
  }
});

describe('the token check source', () => {
  const source = readFileSync(new URL('../src/platform/messaging/inbound.ts', import.meta.url), 'utf8');
  /** The body of webhookTokenMatches must call timingSafeEqual and compare nothing else with ==, === or Buffer.compare. */
  const rule = (src: string): boolean => {
    const m = /export function webhookTokenMatches[\s\S]*?\n\}\n/.exec(src);
    if (!m) return false;
    const body = m[0].replace('a.length === b.length', '');
    return (
      /timingSafeEqual\(/.test(body) &&
      !/(===|!==|==|\.equals\(|Buffer\.compare)/.test(body.replace(/\/\/.*$/gm, ''))
    );
  };

  it('compares in constant time and never with a plain equality on the digests', () => {
    expect(rule(source)).toBe(true);
  });

  it('the rule fails for the plain-equality versions', () => {
    const swap = (to: string) => source.replace('timingSafeEqual(a, b)', to);
    expect(rule(swap('webhookTokenDigest(presented) === storedDigestHex'))).toBe(false);
    expect(rule(swap('storedDigestHex === webhookTokenDigest(presented)'))).toBe(false);
    expect(rule(swap('Buffer.compare(a, b) === 0'))).toBe(false);
    expect(rule(swap('a.equals(b)'))).toBe(false);
  });
});
