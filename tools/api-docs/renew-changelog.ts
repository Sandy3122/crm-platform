// npm run api:changelog: renews `api/published-surface.json` after a change of the contract (the rule: changelog.ts).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { missingFromChangelog, type Snapshot, snapshotOf } from './changelog.ts';
import { readContract } from './surface.ts';

const FILE = 'api/published-surface.json';
const contract = readContract();
const changelog = readFileSync('docs/api/CHANGELOG.md', 'utf8');
const first = process.argv.includes('--first');
if (existsSync(FILE) === first) {
  console.error(
    first
      ? `${FILE} is there: --first is only for the very first time.`
      : `${FILE} is missing. Get it back from git (git checkout origin/main -- ${FILE}): without it nobody can tell what changed.`,
  );
  process.exit(1);
}
const missing = first
  ? []
  : missingFromChangelog(contract, changelog, JSON.parse(readFileSync(FILE, 'utf8')) as Snapshot);
if (missing.length) {
  console.error(
    `docs/api/CHANGELOG.md has no new point for:\n${missing.map((m) => `  ${m}`).join('\n')}\n` +
      'Add a point that names each one in backticks (or an operation that uses the schema), then run this again.',
  );
  process.exit(1);
}
writeFileSync(FILE, `${JSON.stringify(snapshotOf(contract, changelog), null, 2)}\n`);
console.log(`${FILE} renewed`);
