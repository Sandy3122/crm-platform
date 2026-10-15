#!/usr/bin/env node
// Stop hook: Claude cannot end a turn while files it changed fail the type check or the repository rules.
// Fast checks only (seconds); the full gates run with `npm run ci`. Exit code 2 sends the errors back so Claude
// keeps working; if this hook already blocked once in a row (stop_hook_active), it lets the turn end to avoid
// a loop and the errors stay visible.
import { spawnSync } from 'node:child_process';

const input = JSON.parse(await new Response(process.stdin).text() || '{}');
if (input.stop_hook_active === true) process.exit(0);
const cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const shell = process.platform === 'win32';

const status = spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
const changed = (status.stdout ?? '').split('\n').some((l) => /^.. (src|test|tools|migrations)\//.test(l));
if (!changed) process.exit(0);

const problems = [];
const tsc = spawnSync('npx', ['tsc', '-p', 'tsconfig.json', '--noEmit'], { cwd, encoding: 'utf8', shell });
if (tsc.status !== 0) problems.push(`Type check failed:\n${(tsc.stdout + tsc.stderr).split('\n').slice(0, 30).join('\n')}`);
const rules = spawnSync('node', ['tools/checks/repo-rules.ts'], { cwd, encoding: 'utf8', shell });
if (rules.status !== 0) problems.push(`Repository rules failed:\n${rules.stdout.split('\n').slice(0, 30).join('\n')}`);

if (problems.length) {
  console.error(`${problems.join('\n\n')}\n\nFix these before finishing (full gates: npm run ci).`);
  process.exit(2);
}
process.exit(0);
