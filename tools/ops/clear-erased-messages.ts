// Operator command (M12-21): the one-time run for people erased before the erasure cleared their raw and queued WhatsApp
// messages. Not an HTTP route; run on an operations host with the API's database settings and its fingerprint key.
//
//   node tools/ops/clear-erased-messages.ts --operator <your handle> --ticket <ticket ref>
//       a dry run: per tenant, how many raw and queued messages would be cleared; changes nothing
//   node tools/ops/clear-erased-messages.ts --operator <your handle> --ticket <ticket ref> --yes
//       clears them in small transactions and writes audit rows with counts in each tenant that had any
//
// An erased person is recognised by the erasure fingerprint of their phone, so someone erased while no fingerprint key was
// configured is not found; the 30-day clearing removes those messages. Tenants are the active and suspended ones.
// Prints tenant ids and counts only. Safe to repeat: a second run finds nothing.
// Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (some tenants failed: run the same command again).
import { parseArgs } from 'node:util';
import { clearEarlierErased } from '../../src/app/message-erasure.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import { runnableTenantIds } from '../../src/platform/tenancy/index.ts';

const USAGE =
  'usage: node tools/ops/clear-erased-messages.ts --operator <handle> --ticket <ticket ref> [--yes]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { operator?: string; ticket?: string; yes?: boolean };
try {
  args = parseArgs({
    options: {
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
const { operator, ticket } = args;
if (!operator || !CODE.test(operator)) fail('--operator is required: a short code, not your name');
if (!ticket || !CODE.test(ticket)) fail('--ticket is required: a short code');

const config = loadConfig();
if (!config.retention.fingerprintRootKey)
  fail('no erasure fingerprint key is configured: erased people cannot be recognised');

const db = new Database(config.db);
const correlationId = uuidv7();
try {
  const results = await clearEarlierErased(db, systemClock, {
    tenantIds: await runnableTenantIds(db),
    keys: fingerprintKeys(config.retention.fingerprintRootKey),
    dryRun: !args.yes,
    operator,
    ticket,
    correlationId,
  });
  const verb = args.yes ? 'cleared' : 'would clear';
  for (const r of results)
    if (!r.error)
      console.log(
        `tenant ${r.tenantId}: ${verb} ${r.rawMessages} raw message(s), ${r.queuedMessages} queued message(s)`,
      );
  const failed = results.filter((r) => r.error);
  for (const r of failed) console.error(`NOT DONE: tenant ${r.tenantId} (${r.error})`);
  if (args.yes) {
    console.log(`Done over ${results.length - failed.length} of ${results.length} tenant(s).`);
    console.log(`Audit rows: action retention.earlier_erasures_cleared, correlation id ${correlationId}`);
  } else
    console.log(`Dry run over ${results.length} tenant(s). Nothing changed. Run again with --yes to clear.`);
  if (failed.length > 0) {
    console.error('INCOMPLETE for the tenants above. Run the same command again; it is safe to repeat.');
    process.exitCode = 3;
  }
} finally {
  await db.close();
}
