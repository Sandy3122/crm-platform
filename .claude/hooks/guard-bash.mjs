#!/usr/bin/env node
// PreToolUse (Bash): refuse commands that could touch production, real patient data, the consume-once Unite
// Finance endpoint, or weaken isolation. Best effort by pattern; the real protections are credentials that never
// reach a development machine and the database roles. Exit code 2 blocks the call.
const input = JSON.parse(await new Response(process.stdin).text() || '{}');
const cmd = String(input.tool_input?.command ?? '');
// The one public file under rds.amazonaws.com that is no database: the certificate bundle the images check the database with
// (Dockerfile, stage rds-ca). Only this exact address is taken out before the checks; any other RDS address in the same command
// is still refused (owner, 2026-12-30).
const RDS_CA_BUNDLE = 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem';
const checked = cmd.split(RDS_CA_BUNDLE).join('');

const blocked = [
  [/rds\.amazonaws\.com|crm-prod|\bprod(uction)?[-_.]?db\b/i, 'no connection to a production database from a development session (PADR-055 B)'],
  [/unite.*finance|finance.*unite/i, 'the Unite Finance API is consume-once: only the future production consumer may call it (claude/05e §13)'],
  [/\bbypassrls\b(?!.*\bno)/i, 'no role gets BYPASSRLS (PADR-003)'],
  [/\bset\s+(session\s+)?"?app\.tenant_id"?\s*(=|\bto\b)/i, 'the tenant setting is set only by the tenant-transaction helper'],
  [/git\s+push\s+.*(--force|-f\b)/, 'never force-push'],
  [/--no-verify\b/, 'never skip hooks or checks'],
  [/api_key=(?!\$)[A-Za-z0-9_-]{8,}/i, 'pass API keys from the environment ($API_KEY_21ST), never typed into a command'],
  [/npx\s+shadcn@\S+\s+eject\b/, 'shadcn eject cannot be undone; it needs an owner decision'],
  [/\bdrop\s+database\b(?!.*\bcrm_(t_|mut|test|upgrade|shadow|dev))/i, 'only throwaway test, shadow and dev databases may be dropped'],
];
for (const [pattern, why] of blocked) {
  if (pattern.test(checked)) {
    console.error(`Blocked: ${why}.`);
    process.exit(2);
  }
}
process.exit(0);
