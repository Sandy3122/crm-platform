// M4-07 repo rule (PADR-081 item 6): nothing outside src/platform/messaging/ calls a MessagingChannel's `.send(`. The
// provider has no idempotency key, so every send must go through the one send path that writes the attempt first.
// A test, not a tools/checks rule (that needs the owner's approval), with its own mutation check, like
// secrets-boundary.test.ts.
//
// Pattern (pragmatic): a call `.send(` whose receiver is a value named `channel`, `ch`, `messagingChannel`, `chan`,
// or ends in `Channel` (`gallaboxChannel.send(`), or `channelFor(...).send(` / `.channel.send(`. An unrelated `.send(`
// (an HTTP response, a socket) is not matched. A value typed MessagingChannel under another name is not seen: the
// pattern names the convention, and a reviewer keeps the convention.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });

const CALL =
  /(?:\b(?:channel|ch|chan|messagingChannel|\w+Channel)|\bchannelFor\s*\([^)]*\)|\.channel)\s*\??\.\s*send\s*\(/;
const ALLOWED = (rel: string) =>
  rel.startsWith('src/platform/messaging/') || /\.test\.ts$/.test(rel) || rel.startsWith('test/');

function strayCallers(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([rel, text]) => !ALLOWED(rel) && CALL.test(text))
    .map(([rel]) => rel);
}

describe('who may call MessagingChannel.send', () => {
  it('nothing under src/ outside src/platform/messaging/ calls it', () => {
    const files = Object.fromEntries(
      walk(path.join(ROOT, 'src')).map((f) => [path.relative(ROOT, f), readFileSync(f, 'utf8')]),
    );
    expect(Object.keys(files).length).toBeGreaterThan(100);
    expect(strayCallers(files)).toEqual([]);
  });

  it('the scan does catch a stray caller (mutation check)', () => {
    expect(strayCallers({ 'src/modules/booking/remind.ts': 'await channel.send(req);' })).toEqual([
      'src/modules/booking/remind.ts',
    ]);
    expect(strayCallers({ 'src/app/x.ts': 'await gallaboxChannel.send(req)' })).toEqual(['src/app/x.ts']);
    expect(strayCallers({ 'src/app/y.ts': 'await deps.channelFor(id).send(req)' })).toEqual(['src/app/y.ts']);
    expect(strayCallers({ 'src/app/z.ts': 'await ctx.channel\n  .send (req)' })).toEqual(['src/app/z.ts']);
    expect(strayCallers({ 'src/platform/messaging/send.ts': 'await channel.send(req)' })).toEqual([]);
    expect(strayCallers({ 'src/app/ok.ts': 'res.send(body); socket.send(x)' })).toEqual([]);
  });
});
