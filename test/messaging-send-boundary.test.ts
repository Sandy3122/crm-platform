// M4-07 repo rules (PADR-081 item 6), as a test with its own mutation checks (like secrets-boundary.test.ts):
//   1. nothing but src/platform/messaging/send.ts calls a MessagingChannel's `send`. The provider has no idempotency
//      key, so every send must go through the one send path that writes the attempt first. The adapters (simulator,
//      gallabox, types) DEFINE `send` but never call it.
//   2. nothing outside src/platform/messaging/, src/app/send-ports.ts and src/app/template-ports.ts builds a Gallabox
//      channel (`createGallaboxChannel`, `gallaboxChannelFromSecret`).
//
// What rule 1 sees (a text scan, so it names the shapes it knows, each with a mutation case below):
//   * a call `.send(` whose receiver is named `channel`, `ch`, `chan`, `messagingChannel`, `provider`, ends in
//     `Channel` or `Provider`, or is `.channel`;
//   * `channelFor(...).send(` with any nesting of parentheses inside the call;
//   * a variable assigned from `channelFor(...)` and then called with `.send(` or `['send'](`, or destructured;
//   * `x['send'](` with any receiver (bracket access);
//   * a destructuring `const { send } = <channel-like>`.
// A value typed MessagingChannel under another name and passed through a function boundary is not seen: a reviewer keeps
// that convention. An unrelated `.send(` (an HTTP response, a socket) is not matched.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
const sources = () =>
  Object.fromEntries(
    walk(path.join(ROOT, 'src')).map((f) => [path.relative(ROOT, f), readFileSync(f, 'utf8')]),
  );

// ---- rule 1 ---------------------------------------------------------------------------------------------------------
const SEND_PATH_FILE = 'src/platform/messaging/send.ts';
const NAMED = String.raw`(?:channel|ch|chan|messagingChannel|provider|\w+Channel|\w+Provider)`;
const CALL_BY_NAME = new RegExp(String.raw`(?:\b${NAMED}|\.channel|\.provider)\s*\??\.\s*send\s*\(`);
const BRACKET_CALL = /\[\s*['"`]send['"`]\s*\]\s*\??\.?\s*\(/;
const CHANNEL_FOR = /\bchannelFor\s*\(/g;

/** index just after the parenthesis that closes the one opened at `open` (text[open] === '('), or -1 */
function closeOf(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/** calls `channelFor(<anything, nested>)` followed by `.send(` or `['send'](` */
function channelForCallsSend(text: string): boolean {
  for (const m of text.matchAll(CHANNEL_FOR)) {
    const end = closeOf(text, (m.index ?? 0) + m[0].length - 1);
    if (end < 0) continue;
    const rest = text.slice(end);
    if (/^\s*\??\.\s*send\s*\(/.test(rest) || /^\s*\??\.?\s*\[\s*['"`]send['"`]\s*\]\s*\(/.test(rest))
      return true;
  }
  return false;
}

/** names of variables assigned from `channelFor(...)` (also `await`, `deps.`, `this.`) */
function channelVariables(text: string): string[] {
  return [
    ...text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?=\s*(?:await\s+)?[\w.?]*\bchannelFor\s*\(/g),
  ].map((m) => m[1] as string);
}

function sendsViaVariable(text: string): boolean {
  for (const v of channelVariables(text)) {
    if (new RegExp(String.raw`\b${v}\s*\??\.\s*send\s*\(`).test(text)) return true;
    if (new RegExp(String.raw`\b${v}\s*\??\.?\s*\[\s*['"\`]send['"\`]\s*\]`).test(text)) return true;
    if (new RegExp(String.raw`\{[^}]*\bsend\b[^}]*\}\s*=\s*(?:await\s+)?${v}\b`).test(text)) return true;
  }
  return false;
}

/** `const { send } = channel` / `= await deps.channelFor(id)` / `= provider` */
function destructuresSend(text: string): boolean {
  for (const m of text.matchAll(/\{[^}]*\bsend\b[^}]*\}\s*=\s*(?:await\s+)?([\w.?]+)/g)) {
    const rhs = m[1] as string;
    if (/channelFor$/.test(rhs) || new RegExp(`^(?:[\\w.?]*\\.)?${NAMED}$`).test(rhs)) return true;
  }
  return false;
}

const callsSend = (text: string): boolean =>
  CALL_BY_NAME.test(text) ||
  BRACKET_CALL.test(text) ||
  channelForCallsSend(text) ||
  sendsViaVariable(text) ||
  destructuresSend(text);

const MAY_CALL_SEND = (rel: string) => rel === SEND_PATH_FILE;
function strayCallers(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([rel, text]) => !MAY_CALL_SEND(rel) && callsSend(text))
    .map(([rel]) => rel);
}

// ---- rule 2 ---------------------------------------------------------------------------------------------------------
const MAY_BUILD_GALLABOX = (rel: string) =>
  rel.startsWith('src/platform/messaging/') ||
  rel === 'src/app/send-ports.ts' ||
  rel === 'src/app/template-ports.ts';
const GALLABOX_FACTORY = /\b(?:createGallaboxChannel|gallaboxChannelFromSecret)\b/;
function strayGallaboxBuilders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([rel, text]) => !MAY_BUILD_GALLABOX(rel) && GALLABOX_FACTORY.test(text))
    .map(([rel]) => rel);
}

describe('who may call MessagingChannel.send', () => {
  it('nothing under src/ except src/platform/messaging/send.ts calls it', () => {
    const files = sources();
    expect(Object.keys(files).length).toBeGreaterThan(100);
    expect(files[SEND_PATH_FILE]).toBeDefined(); // the one allowed caller exists: the scan is looking at the right tree
    expect(strayCallers(files)).toEqual([]);
  });

  it('the adapters define `send` and the scan does not flag the definitions', () => {
    const files = sources();
    for (const f of ['simulator.ts', 'gallabox.ts', 'types.ts']) {
      const rel = `src/platform/messaging/${f}`;
      expect(files[rel], rel).toBeDefined();
      expect(callsSend(files[rel] as string), rel).toBe(false);
    }
    expect(files['src/platform/messaging/types.ts']).toMatch(/\bsend\(request: SendRequest\)/);
    expect(callsSend('async send(request: SendRequest): Promise<SendReceipt> { return x; }')).toBe(false);
    expect(callsSend('send(request: SendRequest): Promise<SendReceipt>;')).toBe(false);
    expect(callsSend('const channel = { send: async (request) => receipt };')).toBe(false);
  });

  it('the scan catches every known way to call it (mutation checks)', () => {
    const stray = (code: string) => strayCallers({ 'src/modules/booking/remind.ts': code });
    const hit = ['src/modules/booking/remind.ts'];
    // by receiver name
    expect(stray('await channel.send(req);')).toEqual(hit);
    expect(stray('await gallaboxChannel.send(req)')).toEqual(hit);
    expect(stray('await provider.send(req)')).toEqual(hit);
    expect(stray('await this.provider.send(req)')).toEqual(hit);
    expect(stray('await ctx.channel\n  .send (req)')).toEqual(hit);
    // through channelFor, directly, with nested parentheses, and through a variable
    expect(stray('await deps.channelFor(id).send(req)')).toEqual(hit);
    expect(stray('await channelFor(f(x)).send(req)')).toEqual(hit);
    expect(stray('await channelFor(f(g(x), (y)), tx).send(req)')).toEqual(hit);
    expect(stray('await channelFor(id)\n  .send(req)')).toEqual(hit);
    expect(stray('const c = await deps.channelFor(id, tx);\nawait c.send(req);')).toEqual(hit);
    expect(stray('const c = deps.channelFor(id, tx);\nconst r = c?.send(req);')).toEqual(hit);
    // bracket access, with any receiver
    expect(stray("await x['send'](req)")).toEqual(hit);
    expect(stray('await x["send"](req)')).toEqual(hit);
    expect(stray("const c = await deps.channelFor(id);\nawait c['send'](req)")).toEqual(hit);
    // destructuring
    expect(stray('const { send } = channel;\nawait send(req);')).toEqual(hit);
    expect(stray('const { send, health } = await deps.channelFor(id, tx);')).toEqual(hit);
    expect(stray('const c = await deps.channelFor(id);\nconst { send } = c;')).toEqual(hit);
    // the one allowed caller, and things that are not a channel send
    expect(
      strayCallers({ [SEND_PATH_FILE]: 'await channel.send(req); await channelFor(f(x)).send(r)' }),
    ).toEqual([]);
    expect(stray('res.send(body); socket.send(x); reply.send(y)')).toEqual([]);
    expect(stray('const c = await deps.channelFor(id);\nawait c.health();')).toEqual([]);
    expect(stray('const { health } = channel;')).toEqual([]);
    // the rest of src/platform/messaging/ is NOT allowed to call it either
    expect(strayCallers({ 'src/platform/messaging/gallabox.ts': 'await channel.send(req)' })).toEqual([
      'src/platform/messaging/gallabox.ts',
    ]);
    expect(strayCallers({ 'src/platform/messaging/simulator.ts': 'await ch.send(req)' })).toEqual([
      'src/platform/messaging/simulator.ts',
    ]);
  });
});

describe('who may build a Gallabox channel', () => {
  it('nothing outside src/platform/messaging/, src/app/send-ports.ts and src/app/template-ports.ts mentions the factories', () => {
    const files = sources();
    expect(files['src/app/send-ports.ts']).toBeDefined();
    expect(strayGallaboxBuilders(files)).toEqual([]);
  });

  it('the scan catches a stray importer and a stray call, and lets the allowed files through (mutation checks)', () => {
    const imp = "import { createGallaboxChannel } from '../platform/messaging/gallabox.ts';";
    expect(strayGallaboxBuilders({ 'src/modules/booking/remind.ts': imp })).toEqual([
      'src/modules/booking/remind.ts',
    ]);
    expect(
      strayGallaboxBuilders({ 'src/app/compose.ts': 'const c = gallaboxChannelFromSecret(s, ref, ids);' }),
    ).toEqual(['src/app/compose.ts']);
    expect(strayGallaboxBuilders({ 'src/platform/inbound/x.ts': imp })).toEqual([
      'src/platform/inbound/x.ts',
    ]);
    expect(strayGallaboxBuilders({ 'src/app/send-ports.ts': imp })).toEqual([]);
    expect(strayGallaboxBuilders({ 'src/app/template-ports.ts': imp })).toEqual([]);
    expect(strayGallaboxBuilders({ 'src/platform/messaging/index.ts': imp })).toEqual([]);
    expect(strayGallaboxBuilders({ 'src/app/other.ts': 'const x = createGallaboxChannelLike();' })).toEqual(
      [],
    );
  });
});
