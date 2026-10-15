#!/usr/bin/env node
// PreToolUse (Edit|Write|MultiEdit): block edits that would break a guarantee.
// Exit code 2 blocks the tool call; the message on stderr goes back to Claude.
const input = JSON.parse(await new Response(process.stdin).text() || '{}');
const raw = String(input.tool_input?.file_path ?? input.tool_input?.path ?? '');
const file = raw.replaceAll('\\', '/');
const base = file.split('/').pop() ?? '';

const rules = [
  [/\/migrations\/committed\//, 'committed migrations are hash-protected and never edited; write a new migration in migrations/current.sql'],
  [/\/\.git\//, 'never edit .git internals'],
  [/(^|\/)package-lock\.json$/, 'change dependencies with npm install, not by editing the lock file'],
];
for (const [pattern, why] of rules) {
  if (pattern.test(file)) {
    console.error(`Blocked: ${raw} — ${why}.`);
    process.exit(2);
  }
}
// environment files may hold secrets; only the committed examples are editable
if (/^\.env(\..+)?$/.test(base) && !/\.example$/.test(base)) {
  console.error(`Blocked: ${raw} — environment files may hold secrets; edit the .example file instead.`);
  process.exit(2);
}
process.exit(0);
