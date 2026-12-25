// Record words in messages (M1-18b review): a tenant can rename Contact, Lead, Deal, Company and Activity, so no
// message of a record screen may write one of those words by hand. They come in through entityLabel() and
// lower(entityLabel()) as {placeholders}. This reads the source of screens/ and records/ and checks every
// t('id', 'message') for a hand-written record word. Plain node (reads files, no DOM).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const WORDS =
  /\b(leads?|deals?|contacts?|compan(?:y|ies)|activit(?:y|ies)|enquir\w*|inquir\w*|patients?|appointments?|bookings?|tasks?)\b/i;

// Messages that name a general idea, not a record type of the tenant. Each needs its reason.
const ALLOWED = new Map<string, string>([
  [
    'leads.detail.lastActivity',
    '"Last activity" is the time of the latest touch, not the Activity record type',
  ],
  [
    'leadForms.map.sharing.help',
    "an example of the words on a customer's own tick box on a form, not the name of a record type",
  ],
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

const CALL = /\bt\(\s*'([^']+)',\s*'((?:[^'\\]|\\.)*)'/g;

describe('no hand-written record words in record screen messages', () => {
  const files = [...sources(join(ROOT, 'screens')), ...sources(join(ROOT, 'records'))];
  it('finds the screens to check', () => {
    expect(files.length).toBeGreaterThan(20);
  });
  it('every message takes its record words from placeholders', () => {
    const found: string[] = [];
    for (const file of files) {
      const code = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
        .join('\n');
      for (const m of code.matchAll(CALL)) {
        const [, id, message = ''] = m;
        if (!id || ALLOWED.has(id)) continue;
        const bare = message.replace(/\{[^}]*\}/g, '');
        if (WORDS.test(bare)) found.push(`${id}: ${message}`);
      }
    }
    expect(found).toEqual([]);
  });
});
