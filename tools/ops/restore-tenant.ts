// Operator command (M11-12, M11-13; PADR-021, PADR-030): load a tenant export back, every entity type a restore loads.
// A person's decision with a ticket, never automatic and never a tenant route. Not an HTTP route; run on an operations
// host with the API's database and files settings. A thin command line over src/platform/restore.
//
//   npm run ops:restore-tenant -- restore --tenant <uuid> --export <uuid> --operator <handle> --ticket <ref> [--confirm]
//       loads the tenant's OWN export back into it; the tenant must be in maintenance first
//       (npm run ops:tenant-lifecycle -- start-maintenance ...)
//   npm run ops:restore-tenant -- move --from <uuid> --export <uuid> --to <uuid> --operator <handle> --ticket <ref>
//       [--confirm]
//       loads tenant S's export into tenant N: N is a NEW tenant made with `npm run ops:create-tenant` and put in
//       maintenance; never S itself. S must be in maintenance or suspended (refused source_live otherwise)
//
// Without --confirm it is a dry run: it checks the tenants, the export's manifest and every file's row count and SHA-256,
// and prints per entity type how many rows it would load and how many erased people it skips. Nothing is written.
// With --confirm it loads in batches of 500 rows (insert by stable id: a live row is never changed or deleted, so running
// it again is safe and changes nothing), writes change-feed entries with origin `restore`, sets the restore marker on
// the target and writes one audit row `tenant.restored`. It never sends a message or starts an automation. M11-13: it
// then rebuilds the derived data (service relationships at once; search rows, the custom-field index and reporting
// queued, run by the worker once maintenance ends) and lists what it never restores (people are invited again,
// connections connected again). Role assignments it did not give back (the member was removed, has roles now or had an
// access change since the export) are listed by assignment id for an administrator to review.
// M11-18 (PADR-058 D 4, the call list only): it sets up no reminder again. It prints a call list instead: EVERY booking of
// the clinic still to come, by booking id and start time, the ones this run put back marked; the rest may have working
// reminders, the tool cannot tell. Give it to the clinic before you end the maintenance. If the list is lost, run the
// same command again while the tenant is in maintenance: the list is whole again, but the marks are gone.
// Runbook: docs/runbooks/restore-tenant.md. End the maintenance afterwards with ops:tenant-lifecycle.
// Prints counts, codes, those assignment ids and booking ids with start times only, never a name, a number or an id of a person.
// Exit codes: 0 done (or dry run); 2 refused (code only; a batch already loaded stays, a re-run is safe); 1 failed.
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/restore-tenant.ts ...
import { parseArgs } from 'node:util';
import { registerRestoreRebuildKinds, registerTenantRestore } from '../../src/app/tenant-export.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { filesFromConfig } from '../../src/platform/files/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import {
  callListLines,
  moveTenant,
  RestoreRefused,
  type RestoreReport,
  restoreTenant,
} from '../../src/platform/restore/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';

const USAGE =
  'usage: node tools/ops/restore-tenant.ts restore --tenant <uuid> --export <uuid> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts move --from <uuid> --export <uuid> --to <uuid> --operator <handle> --ticket <ref> [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let positionals: string[] = [];
let args: {
  tenant?: string;
  from?: string;
  to?: string;
  export?: string;
  operator?: string;
  ticket?: string;
  confirm?: boolean;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      tenant: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      export: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const command = positionals[0] ?? '';
if (positionals.length !== 1 || (command !== 'restore' && command !== 'move'))
  fail('give exactly one command: restore or move');
if (!args.export || !isUuid(args.export)) fail('--export is required (the export id, a uuid)');
if (command === 'restore' && (!args.tenant || !isUuid(args.tenant)))
  fail('restore: --tenant is required (a uuid)');
if (command === 'move' && (!args.from || !isUuid(args.from) || !args.to || !isUuid(args.to)))
  fail('move: --from and --to are required (uuids)');
if (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');

function print(r: RestoreReport): void {
  for (const [entity, n] of Object.entries(r.perEntity)) {
    const extra = r.dryRun
      ? ''
      : `, ${r.alreadyPresent[entity] ?? 0} already there, ${r.missingReferences[entity] ?? 0} missing a reference`;
    console.log(`${entity}: ${n} ${r.dryRun ? 'to load' : 'loaded'}${extra}`);
  }
  console.log(`erased people skipped: ${r.skippedErasedIds}`);
  for (const [entity, why] of Object.entries(r.notRestored))
    console.log(
      `${entity}: not restored (${why === 'invite_again' ? 'invite the people again' : 'connect it again'})`,
    );
  if (r.notLoaded.length > 0) console.log(`not loaded: ${r.notLoaded.join(', ')}`);
  for (const [entity, ids] of Object.entries(r.heldForReview))
    console.log(`${entity} held for an administrator to review (${ids.length}): ${ids.join(', ')}`);
  for (const [step, n] of Object.entries(r.migrated)) console.log(`data step ${step}: ${n} rows upgraded`);
  if (r.rebuilt.length > 0) console.log(`derived data rebuilt or queued: ${r.rebuilt.join(', ')}`);
  for (const line of callListLines(r.callList)) console.log(line);
}

// the database and files settings come only from the environment it is given (the API's), never from a local file
const config = loadConfig();
const db = new Database(config.db);
const clock = systemClock;
// the platform kinds (the feed sequencer, the reporting rebuild) and the kinds the derived-data rebuilds queue: this tool
// only queues them; the worker runs them once the tenant leaves maintenance
const runtime = buildRuntime(clock);
const registry = runtime.registry;
registerRestoreRebuildKinds(registry);
registerTenantRestore();
const deps = { db, clock, registry, files: filesFromConfig(config) };
const actor = {
  confirm: args.confirm === true,
  operator: args.operator as string,
  ticket: args.ticket as string,
};
try {
  const report =
    command === 'restore'
      ? await restoreTenant(deps, {
          ...actor,
          tenantId: args.tenant as string,
          exportId: args.export as string,
        })
      : await moveTenant(deps, {
          ...actor,
          fromTenantId: args.from as string,
          exportId: args.export as string,
          toTenantId: args.to as string,
        });
  print(report);
  if (report.dryRun) console.log('Dry run: nothing changed. Run again with --confirm to load.');
  else console.log('Done. Restore marker set; audit row: action tenant.restored.');
} catch (e) {
  // codes only: never a database message, detail or row (they can hold a person's values)
  if (e instanceof RestoreRefused) {
    const where = [e.entity, e.sqlstate].filter((x) => x !== undefined).join(' ');
    console.error(`Refused (${e.code}${where ? `: ${where}` : ''}).`);
    process.exitCode = 2;
  } else {
    console.error(`Failed (${e instanceof Error ? e.constructor.name : 'unknown'}).`);
    process.exitCode = 1;
  }
  if (actor.confirm)
    console.error(
      'Rows may already be loaded, and restored bookings get no reminders. Fix the cause and run it again to get the call list.',
    );
} finally {
  await db.close();
}
