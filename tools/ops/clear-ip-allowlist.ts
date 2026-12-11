// Operator command: clear ONE tenant's IP allow-list when the tenant has locked itself out (runbook:
// docs/runbooks/ip-allowlist-lockout.md). Not an HTTP route; run on an operations host with the API's database settings.
//
//   npm run ops:clear-ip-allowlist -- --tenant <tenant uuid> --operator <your handle> --ticket <ticket ref>
//       shows the tenant's name and state and how many entries it has; changes nothing
//   npm run ops:clear-ip-allowlist -- --tenant <tenant uuid> --operator <your handle> --ticket <ticket ref> --yes
//       deletes them all in the tenant's own transaction and writes one audit row (operator, ticket, count)
//
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/clear-ip-allowlist.ts ...
// Exactly one tenant per run; there is no "every tenant" form. Handle and ticket are short codes (letters, digits,
// . _ : -), never a name or an e-mail address: they are stored in the tenant's audit log.
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid, uuidv7 } from '../../src/platform/ids.ts';
import { ClearIpAllowlistInputError, clearIpAllowlistAsOperator } from '../../src/platform/security/index.ts';

const USAGE =
  'usage: npm run ops:clear-ip-allowlist -- --tenant <tenant uuid> --operator <handle> --ticket <ticket ref> [--yes]';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { tenant?: string; operator?: string; ticket?: string; yes?: boolean };
try {
  args = parseArgs({
    options: {
      tenant: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      yes: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant must be one tenant id (a uuid)');
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');

// the database settings come only from the environment it is given (the API's), never from a local file: an
// operations command must not quietly pick up a developer's .env.local
const db = new Database(loadConfig().db);
const correlationId = uuidv7();
try {
  const result = await clearIpAllowlistAsOperator(db, {
    tenantId: args.tenant,
    operator: args.operator,
    ticket: args.ticket,
    correlationId,
    dryRun: !args.yes,
  });
  if (!result.tenantFound) {
    console.error(`No tenant ${args.tenant}. Nothing changed.`);
    process.exitCode = 1;
  } else if (!args.yes) {
    // the name is for this console only (check it is the clinic on the ticket); it is not in the audit row
    console.log(
      `Tenant ${args.tenant} (${JSON.stringify(result.name)}, ${result.state}) has ${result.entries} IP allow-list entr${result.entries === 1 ? 'y' : 'ies'}. Nothing changed.`,
    );
    console.log('Check the name is the clinic on the ticket, then run the same command again with --yes.');
  } else {
    console.log(
      `Removed ${result.removed} IP allow-list entr${result.removed === 1 ? 'y' : 'ies'} from tenant ${args.tenant} (${JSON.stringify(result.name)}, ${result.state}). The tenant is unrestricted now.`,
    );
    console.log(
      `Audit row: action security.ip_allowlist.cleared_by_operator, correlation id ${correlationId}`,
    );
  }
} catch (e) {
  if (e instanceof ClearIpAllowlistInputError) fail(e.message);
  throw e;
} finally {
  await db.close();
}
