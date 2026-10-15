#!/usr/bin/env node
// PostToolUse (Edit|Write|MultiEdit): format the edited file and apply the repository rules to it at once,
// so a banned pattern (plain SET of the tenant setting, env access outside config, RLS-weakening SQL) is
// reported to Claude in the same turn. Exit code 2 sends the message back to Claude.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

const input = JSON.parse(await new Response(process.stdin).text() || '{}');
const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const abs = String(input.tool_input?.file_path ?? '');
if (!abs) process.exit(0);
const rel = relative(root, abs).replaceAll('\\', '/');
if (rel.startsWith('..')) process.exit(0);

if (/^(src|test|tools)\/.*\.(ts|mjs|json)$/.test(rel) || /^[^/]+\.(ts|json)$/.test(rel)) {
  spawnSync('npx', ['biome', 'check', '--write', '--no-errors-on-unmatched', abs], {
    cwd: root, stdio: 'ignore', shell: process.platform === 'win32',
  });
}

if (/^(src|migrations)\/.*\.(ts|sql)$/.test(rel)) {
  const { checkFiles } = await import(new URL('../../tools/checks/repo-rules.ts', import.meta.url).href);
  const problems = checkFiles([{ path: rel, text: readFileSync(abs, 'utf8') }]);
  if (problems.length) {
    console.error(`Repository rules failed for ${rel}:\n${problems.join('\n')}`);
    process.exit(2);
  }
}
process.exit(0);
