// Adds the ids that have no code yet to the END of build/message-codes.json (M16-18). Run it after adding a message:
//   node apps/web/build/update-message-codes.ts
// It never changes or removes a line: a code is the place of its line, and an id keeps its code for good (see
// build/messages.ts). It stops, writing nothing, on a code file that was edited by hand and on a message the build cannot see.
import { writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCodeTable, CODES_FILE, codeOf, planIds, readCodeTable, scanApp } from './messages.ts';

const web = posix.resolve(posix.dirname(fileURLToPath(import.meta.url).replaceAll('\\', '/')), '..');
const src = posix.join(web, 'src');
const table = readCodeTable(src);
const broken = checkCodeTable(table);
if (broken.length > 0) {
  console.error(broken.join('\n'));
  process.exit(1);
}
const scan = scanApp(src);
const plan = planIds(scan.sites, scan.strings, undefined, undefined, table);
const others = plan.problems.filter((p) => p.file !== CODES_FILE);
if (others.length > 0) {
  console.error(others.map((p) => `${p.file}:${p.line} ${p.text}`).join('\n'));
  process.exit(1);
}
for (const id of plan.missing) table[id] = codeOf(Object.keys(table).length);
if (plan.missing.length > 0) writeFileSync(posix.join(web, CODES_FILE), `${JSON.stringify(table, null, 2)}\n`);
console.log(`${plan.missing.length} ids added, ${Object.keys(table).length} codes in all (${CODES_FILE})`);
