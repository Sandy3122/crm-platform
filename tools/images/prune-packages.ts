// Keeps in <root>/node_modules only the packages that the "dependencies" of <root>/package.json reach, found the way
// node finds them, and removes every other package (M15-B1, the `app` image).
//
//   node tools/images/prune-packages.ts <root> [--with-dev]
//
// --with-dev (the `ops` image): the root's "devDependencies" count as well (graphile-migrate is one).
// Why: `npm ci --omit=dev --omit=peer --workspaces=false` still leaves packages of the web workspace and of the
// development tools in the tree (npm 11.21, seen 2026-12-26: typescript, lightningcss, @babel/*), and `npm prune` stops
// with an error in a workspace project. A required package that cannot be found stops the build; an optional one that is
// not installed (another platform's binary, pg-native) is skipped.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const manifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

function wanted(m: Manifest, withDev: boolean): { name: string; optional: boolean }[] {
  const required = [
    ...Object.keys(m.dependencies ?? {}),
    ...Object.keys(withDev ? (m.devDependencies ?? {}) : {}),
  ];
  const peers = Object.keys(m.peerDependencies ?? {});
  return [
    ...required.map((name) => ({ name, optional: false })),
    ...Object.keys(m.optionalDependencies ?? {}).map((name) => ({
      name,
      optional: true,
    })),
    ...peers.map((name) => ({ name, optional: m.peerDependenciesMeta?.[name]?.optional === true })),
  ];
}

/** node's lookup: <from>/node_modules/<name>, then each parent folder, never above the root. */
function find(root: string, from: string, name: string): string | undefined {
  let dir = from;
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dir === root) return undefined;
    dir = dirname(dir);
    // the "node_modules" folder a package sits in is not a place to look in itself: step over it
    if (dir.endsWith('/node_modules')) dir = dirname(dir);
  }
}

export function reachable(root: string, withDev = false): Set<string> {
  const keep = new Set<string>();
  const queue: string[] = [root];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    for (const dep of wanted(manifest(dir), withDev && dir === root)) {
      const found = find(root, dir, dep.name);
      if (!found) {
        if (dep.optional) continue;
        throw new Error(`${dep.name} (needed by ${relative(root, dir) || 'the root'}) is not installed`);
      }
      if (keep.has(found)) continue;
      keep.add(found);
      queue.push(found);
    }
  }
  return keep;
}

/** Every package folder under <dir>/node_modules, nested ones included. */
function packageFolders(dir: string, out: string[] = []): string[] {
  const nm = join(dir, 'node_modules');
  if (!existsSync(nm)) return out;
  for (const entry of readdirSync(nm)) {
    if (entry.startsWith('.')) continue;
    const names = entry.startsWith('@') ? readdirSync(join(nm, entry)).map((s) => join(entry, s)) : [entry];
    for (const name of names) {
      const folder = join(nm, name);
      if (!existsSync(join(folder, 'package.json'))) continue;
      out.push(folder);
      packageFolders(folder, out);
    }
  }
  return out;
}

if (import.meta.main) {
  const [root, flag] = process.argv.slice(2);
  if (!root || (flag !== undefined && flag !== '--with-dev')) {
    console.error('usage: node tools/images/prune-packages.ts <root> [--with-dev]');
    process.exit(2);
  }
  const keep = reachable(root, flag === '--with-dev');
  const all = packageFolders(root);
  // nothing that is kept lies inside a folder that is not (it could only be reached from inside that folder)
  const gone = all.filter((f) => !keep.has(f));
  for (const f of gone) rmSync(f, { recursive: true, force: true });
  const nm = join(root, 'node_modules');
  for (const scope of readdirSync(nm).filter((e) => e.startsWith('@')))
    if (readdirSync(join(nm, scope)).length === 0) rmSync(join(nm, scope), { recursive: true });
  // the commands of kept packages stay with --with-dev (node node_modules/.bin/graphile-migrate); a link to a removed one goes
  const bin = join(nm, '.bin');
  if (flag !== '--with-dev') rmSync(bin, { recursive: true, force: true });
  else if (existsSync(bin))
    for (const link of readdirSync(bin))
      if (!existsSync(join(bin, link))) rmSync(join(bin, link), { force: true });
  rmSync(join(root, 'node_modules', '.package-lock.json'), { force: true });
  console.log(`prune-packages: kept ${keep.size}, removed ${gone.length}`);
}
