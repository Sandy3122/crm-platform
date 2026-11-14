// M3-18: no staff route, workflow or other module can reach a Unite write. `requestExternalWrite` is named only inside
// src/platform/unite (its own file and the index that exports it), and the live-write switch is off in the composition
// root unless it is turned on explicitly. A write is the one thing that can change the EMR (a create can make a
// duplicate patient), and no write has ever been sent to the sandbox: this scan keeps the machinery unreachable until
// the owner has agreed a live write test with Unite. Mutation check: add the name to any other src file and this fails.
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

describe('no way into a Unite write from product code', () => {
  it('requestExternalWrite is named only inside src/platform/unite', () => {
    const offenders = walk(join(ROOT, 'src'))
      .filter((f) => !relative(ROOT, f).startsWith(join('src', 'platform', 'unite')))
      .filter((f) => readFileSync(f, 'utf8').includes('requestExternalWrite'))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('nothing in the staff app or the API routes names the write work kind', () => {
    const offenders = [...walk(join(ROOT, 'src', 'modules')), ...walk(join(ROOT, 'apps', 'web', 'src'))]
      .filter((f) => /UNITE_WRITE_KIND|'unite\.write'/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('the composition root leaves the live-write switch off unless it is asked for', () => {
    const src = readFileSync(join(ROOT, 'src', 'modules', 'integration', 'unite-kinds.ts'), 'utf8');
    expect(src).toContain('writesEnabled: o.writesEnabled === true');
    // no caller in src turns it on
    const turnedOn = walk(join(ROOT, 'src'))
      .filter((f) => /writesEnabled:\s*true/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(turnedOn).toEqual([]);
  });
});
