// CI only: the long test run is split into parts that run side by side. This gate fails unless the parts together ran every
// test file of vitest.config.ts. Usage: node tools/ci/every-test-file-ran.ts <directory with test-results-<n>/> <number of parts>
import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, count] = [process.argv[2] ?? '', Number(process.argv[3])];
if (!dir || !Number.isInteger(count) || count < 1)
  throw new Error('usage: every-test-file-ran.ts <directory> <parts>');

// the same patterns as vitest.config.ts; reading them there keeps the two from drifting apart
const patterns = /include: \[([^\]]+)\]/.exec(readFileSync('vitest.config.ts', 'utf8'))?.[1];
const include = [...(patterns ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
// a pattern written in another way must stop the gate, not be left out in silence
if ((patterns ?? '').replace(/'[^']+'/g, '').replace(/[\s,]/g, '') !== '')
  throw new Error('vitest.config.ts: write every include pattern in single quotes');
const expected = globSync(include).filter((f) => !f.includes('node_modules'));
if (expected.length === 0)
  throw new Error('no test file found: the patterns of vitest.config.ts were not read');

const ran = new Set<string>();
const problems: string[] = [];
for (let part = 1; part <= count; part++) {
  const file = join(dir, `test-results-${part}`, 'test-results.xml');
  if (!existsSync(file)) {
    problems.push(`part ${part} left no result`);
    continue;
  }
  const names = [...readFileSync(file, 'utf8').matchAll(/<testsuite name="([^"]+)"/g)].map(
    (m) => m[1] as string,
  );
  if (names.length === 0) problems.push(`part ${part} ran no test file`);
  for (const name of names) ran.add(name);
}
for (const file of expected) if (!ran.has(file)) problems.push(`did not run: ${file}`);
for (const p of problems) console.log(`FAIL  ${p}`);
console.log(
  `every-test-file-ran: ${expected.length} test files expected, ${ran.size} ran, ${problems.length} problem(s)`,
);
process.exitCode = problems.length ? 1 : 0;
