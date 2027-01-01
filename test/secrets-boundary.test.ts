// M3-03: a secret is revealed in exactly one place outside the store itself: the Unite HTTP client (PADR-079
// decision 10). The method has a unique name so this scan can see every caller. This is a test, not a repository
// rule, because changes to tools/checks need the owner's approval; the scan has its own mutation check below.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });

const ALLOWED = (rel: string) =>
  rel.startsWith('src/platform/secrets/') ||
  /^src\/platform\/unite\/http[^/]*\.ts$/.test(rel) ||
  rel === 'src/platform/messaging/gallabox.ts' ||
  rel === 'src/platform/leadads/graph.ts' ||
  rel === 'src/platform/adresults/google-oauth.ts' ||
  rel === 'src/platform/adresults/meta.ts' ||
  rel === 'src/platform/webhooks/signing.ts' ||
  rel === 'src/platform/billing/provider-keys.ts' ||
  // M15-IX-11 (PADR-110 point 1): a business's AI key, read by the one AI gateway only
  rel === 'src/platform/ai/keys.ts';

function revealCallers(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([rel, text]) => !ALLOWED(rel) && /\.\s*reveal\s*\(/.test(text))
    .map(([rel]) => rel);
}

describe('M12-06c: who may remove everything of a tenant', () => {
  it('only the deletion of a tenant calls `removeAllOf(`', () => {
    const callers = walk(path.join(ROOT, 'src'))
      .filter((f) => /\.\s*removeAllOf\s*\(/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    expect(callers).toEqual(['src/platform/tenancy/offboarding.ts']);
  });
});

describe('who may reveal a secret', () => {
  it('only src/platform/secrets, the Unite HTTP client, the Gallabox client, the Meta Graph client, the Google sign-in client, the Meta Conversions API adapter, the webhook signer, the payment provider key reader and the AI key reader call `.reveal(`', () => {
    const files = Object.fromEntries(
      walk(path.join(ROOT, 'src')).map((f) => [path.relative(ROOT, f), readFileSync(f, 'utf8')]),
    );
    expect(Object.keys(files).length).toBeGreaterThan(100);
    expect(revealCallers(files)).toEqual([]);
  });

  it('the scan does catch a stray caller (mutation check)', () => {
    expect(revealCallers({ 'src/modules/contact/routes.ts': 'const v = await store.reveal(ref);' })).toEqual([
      'src/modules/contact/routes.ts',
    ]);
    expect(revealCallers({ 'src/platform/unite/http.ts': 'await secrets.reveal(ref)' })).toEqual([]);
    // the Gallabox client is the third place; no other messaging file may reveal a secret
    expect(revealCallers({ 'src/platform/messaging/gallabox.ts': 'await secrets.reveal(ref)' })).toEqual([]);
    // M17-12: the payment providers' keys are read in one billing file; no other billing file may reveal a secret
    expect(revealCallers({ 'src/platform/billing/provider-keys.ts': 'await secrets.reveal(ref)' })).toEqual(
      [],
    );
    expect(revealCallers({ 'src/platform/billing/online.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/billing/online.ts',
    ]);
    // the AI gateway reads a business's key in one file (M15-IX-11); no other AI file may reveal a secret
    expect(revealCallers({ 'src/platform/ai/keys.ts': 'await secrets.reveal(ref, tenantId)' })).toEqual([]);
    expect(revealCallers({ 'src/platform/ai/gateway.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/ai/gateway.ts',
    ]);
    // the Meta Graph client is the fourth place (M5-02); no other lead ads file may reveal a secret
    expect(revealCallers({ 'src/platform/leadads/graph.ts': 'await secrets.reveal(ref)' })).toEqual([]);
    // the Google sign-in client reads the refresh token (M16-14a); no other ad results file may reveal a secret
    expect(revealCallers({ 'src/platform/adresults/google-oauth.ts': 'await secrets.reveal(ref)' })).toEqual(
      [],
    );
    expect(revealCallers({ 'src/platform/adresults/google.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/adresults/google.ts',
    ]);
    // webhook signing is the fifth (M12-13); no other webhook file may reveal a secret
    expect(revealCallers({ 'src/platform/webhooks/signing.ts': 'await secrets.reveal(ref)' })).toEqual([]);
    // the proof of an incoming lead webhook is NOT a place (M16-05, review Q7): the secret cache offers checks and never
    // hands out a value, so a file that calls `.reveal(` there is caught like any other
    expect(revealCallers({ 'src/platform/inbound/lead-source-proof.ts': 'await cache.reveal(ref)' })).toEqual(
      ['src/platform/inbound/lead-source-proof.ts'],
    );
    expect(revealCallers({ 'src/platform/webhooks/deliver.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/webhooks/deliver.ts',
    ]);
    expect(revealCallers({ 'src/platform/leadads/simulator.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/leadads/simulator.ts',
    ]);
    expect(revealCallers({ 'src/platform/messaging/connection.ts': 'await secrets.reveal(ref)' })).toEqual([
      'src/platform/messaging/connection.ts',
    ]);
    expect(revealCallers({ 'src/platform/messaging/simulator.ts': 'x.reveal(ref)' })).toEqual([
      'src/platform/messaging/simulator.ts',
    ]);
    expect(revealCallers({ 'src/platform/unite/simulator.ts': 'x.reveal (ref)' })).toEqual([
      'src/platform/unite/simulator.ts',
    ]);
  });
});
