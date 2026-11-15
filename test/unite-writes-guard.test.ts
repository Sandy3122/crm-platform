// M3-18: no staff route, workflow or other module can reach a Unite write. `requestExternalWrite` and the write work
// kind are named only inside src/platform/unite (and the one composition file that registers the kinds), and the
// live-write switch is off unless something sets it explicitly. A write is the one thing that can change the EMR (a
// create can make a duplicate patient), and no write has ever been sent to the sandbox: these scans keep the machinery
// unreachable until the owner has agreed a live write test with Unite.
//
// The scans match NAMES in source text, so each rule is a small function that is also run on planted text (the
// "mutation" cases at the end: a scan that cannot fail proves nothing).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') || p.endsWith('.tsx')) out.push(p);
  }
  return out;
}
const rel = (f: string) => relative(ROOT, f);
const insideUnite = (f: string) => rel(f).startsWith(join('src', 'platform', 'unite'));

/** Names that request or run a write: only the Unite platform folder may use them. */
const namesAWrite = (text: string): boolean =>
  /requestExternalWrite|UNITE_WRITE_KIND|['"`]unite\.write['"`]/.test(text);

/** The switch is named only where it is defined and where it is wired. */
const namesTheSwitch = (text: string): boolean => /\bwritesEnabled\b/.test(text);

const SWITCH_FILES = new Set([
  join('src', 'platform', 'unite', 'write.ts'),
  join('src', 'modules', 'integration', 'unite-kinds.ts'),
]);

describe('no way into a Unite write from product code', () => {
  it('the write request and the write work kind are named only inside src/platform/unite', () => {
    const offenders = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'apps', 'web', 'src'))]
      .filter((f) => !insideUnite(f))
      .filter((f) => namesAWrite(readFileSync(f, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('the live-write switch is named only in its definition and in the composition of the kinds', () => {
    const offenders = walk(join(ROOT, 'src'))
      .filter((f) => !SWITCH_FILES.has(rel(f)))
      .filter((f) => namesTheSwitch(readFileSync(f, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('the composition root turns the switch on only for an explicit true, and nothing in src sets it from config', () => {
    const src = readFileSync(join(ROOT, 'src', 'modules', 'integration', 'unite-kinds.ts'), 'utf8');
    expect(src).toContain('writesEnabled: o.writesEnabled === true');
    expect(/writesEnabled:\s*true/.test(src)).toBe(false);
  });

  it('mutation cases: the scans fail on planted text', () => {
    expect(namesAWrite("import { requestExternalWrite } from '../platform/unite/index.ts';")).toBe(true);
    expect(namesAWrite("enqueue(tx, registry, clock, { kind: 'unite.write' })")).toBe(true);
    expect(namesAWrite('kind: UNITE_WRITE_KIND')).toBe(true);
    expect(namesAWrite('// nothing about writing here')).toBe(false);
    expect(namesTheSwitch('writesEnabled: config.unite.writes')).toBe(true);
    expect(namesTheSwitch('const switchOff = true')).toBe(false);
  });
});
