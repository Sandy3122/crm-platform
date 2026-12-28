// The CRM's built bundle holds no operator-console code (PADR-102 point 1; M17-05 criterion). Run after the web build:
//   node apps/ops/build/check-web-bundle.ts apps/web/dist
// It reads every served file of the build (scripts, styles, the page, the service worker; not the hidden source maps)
// and fails on any mark only the console has: its API path, its CSRF header and its own words. dependency-cruiser
// already refuses an import of apps/ops from apps/web; this catches what an import rule cannot (a copied file, a
// shared module that grew console code).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const OPS_MARKS = [
  '/ops/v1',
  'X-Ops-CSRF',
  'crm-ops-locale',
  'crm-ops-activity',
  'ops.signIn.',
  'ops.menu.',
];
const SERVED = /\.(js|mjs|css|html|webmanifest|json)$/;

export function findOpsCode(files: { path: string; text: string }[]): string[] {
  const found: string[] = [];
  for (const f of files)
    for (const mark of OPS_MARKS) if (f.text.includes(mark)) found.push(`${f.path}: ${mark}`);
  return found;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (SERVED.test(name)) out.push(p);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dist = process.argv[2];
  if (!dist) throw new Error('usage: check-web-bundle.ts <apps/web/dist>');
  const paths: string[] = [];
  walk(dist, paths);
  if (paths.length === 0) throw new Error(`no built file in ${dist}: build apps/web first`);
  const found = findOpsCode(paths.map((p) => ({ path: relative(dist, p), text: readFileSync(p, 'utf8') })));
  for (const f of found) console.log(`FAIL  ${f}`);
  console.log(
    found.length
      ? `web bundle: ${found.length} mark(s) of operator-console code`
      : `web bundle: ${paths.length} files, no operator-console code`,
  );
  process.exitCode = found.length ? 1 : 0;
}
