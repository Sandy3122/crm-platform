// Operator command (M12-10): give the change feed of one tenant, or of all, a new id, so that every client reads in full
// once instead of going on from a position that no longer fits. Run it after the whole database was put back to an earlier
// point, before the API is opened again (docs/runbooks/restore-tenant.md, section 6). Not an HTTP route.
//
//   node tools/ops/renew-feed.ts (--tenant <id> | --all) --operator <your handle> --ticket <ticket ref> [--confirm]
//
// Without --confirm it only says how many feeds it would renew. Prints tenant ids only. Running it twice is harmless: the
// clients read in full once more. Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (run the same command again).
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { renewFeeds } from '../../src/platform/feed/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { existingTenantIds } from '../../src/platform/tenancy/index.ts';

const USAGE =
  'usage: node tools/ops/renew-feed.ts (--tenant <id> | --all) --operator <handle> --ticket <ticket ref> [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { tenant?: string; all?: boolean; operator?: string; ticket?: string; confirm?: boolean };
try {
  args = parseArgs({
    options: {
      tenant: { type: 'string' },
      all: { type: 'boolean', default: false },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const { tenant, all, operator, ticket } = args;
if ((tenant === undefined) === !all) fail('give either --tenant or --all');
if (!operator || !CODE.test(operator)) fail('--operator is required: a short code, not your name');
if (!ticket || !CODE.test(ticket)) fail('--ticket is required: a short code');

const db = new Database(loadConfig().db);
const correlationId = uuidv7();
try {
  const existing = await existingTenantIds(db);
  const tenantIds = all ? existing : existing.filter((id) => id === tenant);
  if (tenantIds.length === 0) {
    console.error('Refused: no such tenant. Nothing changed.');
    process.exitCode = 2;
  } else if (!args.confirm) {
    console.log(`Dry run: ${tenantIds.length} feed(s) would get a new id. Nothing changed. Add --confirm.`);
  } else {
    const results = await renewFeeds(db, { tenantIds, operator, ticket, correlationId });
    const failed = results.filter((r) => r.error);
    for (const r of results) if (!r.error) console.log(`tenant ${r.tenantId}: new feed id`);
    for (const r of failed) console.error(`NOT DONE: tenant ${r.tenantId} (${r.error})`);
    console.log(`Done for ${results.length - failed.length} of ${results.length} tenant(s).`);
    console.log(`Audit rows: action feed.renewed, correlation id ${correlationId}`);
    if (failed.length > 0) {
      console.error('INCOMPLETE for the tenants above. Run the same command again.');
      process.exitCode = 3;
    }
  }
} finally {
  await db.close();
}
