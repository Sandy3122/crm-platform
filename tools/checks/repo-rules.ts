// Repository rules that a type checker or linter cannot express (PADR-003, PADR-025; release gate).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface Rule {
  id: string;
  appliesTo: RegExp; // path relative to the repository root
  allowIn?: RegExp;
  pattern: RegExp;
  message: string;
}

export const RULES: Rule[] = [
  {
    id: 'no-plain-set-tenant',
    appliesTo: /\.(ts|sql)$/,
    pattern: /\bset\s+(session\s+|local\s+)?"?app\.tenant_id"?\s*(=|\bto\b)/i,
    message: 'the tenant setting is set only by the tenant-transaction helper (set_config(..., true))',
  },
  {
    id: 'no-session-level-set-config',
    appliesTo: /\.(ts|sql)$/,
    pattern: /set_config\(\s*'app\.tenant_id'[^)]*,\s*false\s*\)/i,
    message: 'set_config with is_local = false would leave the tenant on a pooled connection',
  },
  {
    id: 'tenant-context-only-in-helper',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/db\/index\.ts$/,
    pattern: /set_config\(\s*'app\.tenant_id'/i,
    message: 'only src/platform/db/index.ts sets the tenant context',
  },
  {
    id: 'env-only-in-config',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/config\//,
    pattern: /process\.env\b/,
    message: 'read configuration through src/platform/config',
  },
  {
    id: 'no-process-env-in-client',
    appliesTo: /^apps\/(web|ops)\/src\/.*\.tsx?$/,
    pattern: /process\.env\b/,
    message:
      'client code reads build-time settings through import.meta.env (Vite); process.env is not available',
  },
  {
    // PADR-102 point 8: nothing personal in the operator console's browser storage. Its only stored values are the two
    // display choices (theme in the shared lib/theme.ts, language in lib/i18n.ts); session storage is never used.
    // The staff UI's shared kit (components/ui, components/patterns, lib) is in the console's bundle too, so it is
    // scanned as well; the CRM's own lib/i18n.ts is replaced in the console (Vite alias) and tests do not ship.
    id: 'ops-storage-only-display-choices',
    appliesTo: /^apps\/(ops\/src|web\/src\/(components\/(ui|patterns)|lib))\/.*\.tsx?$/,
    allowIn: /^apps\/(ops\/src\/lib\/i18n\.ts|web\/src\/lib\/(theme|i18n)\.ts|web\/src\/.*\.test\.tsx?)$/,
    pattern: /\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.open|serviceWorker)\b/,
    message: 'the operator console stores only its display choices (lib/i18n.ts); no other browser storage',
  },
  {
    id: 'no-console',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/log\//,
    pattern: /\bconsole\s*\./,
    message: 'log through src/platform/log (event codes and allow-listed fields); console.* is not allowed',
  },
  {
    id: 'pino-only-in-log',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/log\//,
    pattern: /(from\s+['"]pino['"]|require\(\s*['"]pino['"]\s*\))/,
    message: 'pino is private to src/platform/log',
  },
  {
    // A8, PADR-061, 05f §7.1 #19: the deadlock-free lock order holds only if every occupancy write takes the
    // ordered resource lock first, so the one locking writer is the only code allowed to write the table.
    id: 'occupancy-only-through-writer',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/booking\/occupancy\.ts$/,
    pattern:
      /((insert\s+into|update(\s+only)?|delete\s+from(\s+only)?|merge\s+into)\s+"?platform"?\."?resource_occupancy\b|(insertInto|updateTable|deleteFrom|mergeInto)\(\s*['"`]platform\.resource_occupancy\b)/i,
    message:
      'resource_occupancy is written only through src/platform/booking/occupancy.ts (it takes the resource lock)',
  },
  {
    // PADR-029, M1-09 (owner-approved 2026-11-06): the erasure role deletes what crm_app may never delete, so only
    // a module's erasure file (and the helper itself) may open its transaction.
    id: 'eraser-only-in-erasure',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/(platform\/db\/index|modules\/[a-z_]+\/erasure)\.ts$/,
    pattern: /\bwithEraser\s*\(/,
    message: 'only a module erasure file (src/modules/<module>/erasure.ts) opens a crm_eraser transaction',
  },
  {
    // PADR-081, 05f 514 (owner-approved 2026-11-21): the connection-setup role is the only writer of the routing table,
    // so only the connect-WhatsApp command (and the helper itself) may open its transaction.
    id: 'connector-only-in-connection-setup',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/(db\/index|messaging\/connection|leadads\/connection)\.ts$/,
    pattern: /\bwithConnector\s*\(/,
    message:
      'only src/platform/messaging/connection.ts and src/platform/leadads/connection.ts open a crm_connector transaction',
  },
  {
    // M17-11 review round 3; PADR-103, accepted by the owner 2026-12-27: the provisioning write with a check on the app pool
    // is the one nested transaction, so only the bundle write (and the helper itself) may open it.
    id: 'provisioner-checked-only-in-billing',
    appliesTo: /^src\/.*\.ts$/,
    allowIn: /^src\/platform\/(db\/index|tenancy\/billing)\.ts$/,
    pattern: /\bwithProvisionerChecked\s*\(/,
    message:
      'only src/platform/tenancy/billing.ts opens a checked provisioning write (the one nested transaction)',
  },
  {
    id: 'migrations-never-weaken-rls',
    appliesTo: /^migrations\/.*\.sql$/,
    pattern: /(disable\s+row\s+level\s+security|no\s+force\s+row\s+level\s+security|\bbypassrls\b)/i,
    message: 'migrations never disable RLS, remove FORCE or grant BYPASSRLS',
  },
  {
    id: 'migrations-no-roles',
    appliesTo: /^migrations\/.*\.sql$/,
    pattern: /\b(create|alter|drop)\s+role\b/i,
    message: 'roles are created by the bootstrap, not by migrations',
  },
  {
    id: 'no-security-definer',
    appliesTo: /^migrations\/.*\.sql$/,
    pattern: /\bsecurity\s+definer\b/i,
    message: "SECURITY DEFINER functions run with the owner's rights and bypass RLS",
  },
];

function walk(dir: string, root: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, root, out);
    else out.push(relative(root, p));
  }
}

export function checkFiles(files: { path: string; text: string }[], rules: Rule[] = RULES): string[] {
  const problems: string[] = [];
  for (const f of files) {
    for (const r of rules) {
      if (!r.appliesTo.test(f.path) || r.allowIn?.test(f.path)) continue;
      const lines = f.text.split('\n');
      lines.forEach((line, i) => {
        const code = f.path.endsWith('.sql') ? line.replace(/--.*$/, '') : line.replace(/\/\/.*$/, '');
        if (r.pattern.test(code)) problems.push(`${f.path}:${i + 1} [${r.id}] ${r.message}`);
      });
    }
  }
  return problems;
}

export function checkRepository(root: string): string[] {
  const files: string[] = [];
  for (const d of ['src', 'migrations', 'apps/web/src', 'apps/ops/src']) walk(join(root, d), root, files);
  return checkFiles(files.map((p) => ({ path: p, text: readFileSync(join(root, p), 'utf8') })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = checkRepository(process.cwd());
  for (const p of problems) console.log(`FAIL  ${p}`);
  console.log(problems.length ? `repo-rules: ${problems.length} problem(s)` : 'repo-rules: OK');
  process.exitCode = problems.length ? 1 : 0;
}
