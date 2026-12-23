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
//       maintenance; never S itself. N must be new and empty: never opened since, no records, nothing restored into it. N
//       cannot be opened before its whole load has finished. S must be in maintenance (refused source_live, or source_suspended: a suspended
//       clinic still sends reminders). With --confirm, S is marked as moved out before anything is written in N: it can
//       then only be offboarded, and its reminders and unsent messages for coming visits are ended (M12-02a)
//   npm run ops:restore-tenant -- cancel-move --from <uuid> --to <uuid> --operator <handle> --ticket <ref> [--confirm]
//       the clinic goes back to S: only while N has never left maintenance. N can then only be offboarded. S stays in
//       maintenance; the reminders the move ended do not come back by themselves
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
import { waitingLine } from '../../src/platform/export/index.ts';
import { filesFromConfig } from '../../src/platform/files/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import {
  callListLines,
  cancelMove,
  checkLines,
  moveTenant,
  RESTORE_MAX_BYTES,
  RESTORE_MAX_ROWS,
  RestoreRefused,
  type RestoreReport,
  restoreTenant,
} from '../../src/platform/restore/index.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { moveMarkOf } from '../../src/platform/tenancy/moved-out.ts';

const USAGE =
  'usage: node tools/ops/restore-tenant.ts restore --tenant <uuid> --export <uuid> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts move --from <uuid> --export <uuid> --to <uuid> --operator <handle> --ticket <ref> [--accept-waiting-left-behind] [--confirm]\n' +
  '       (restore and move: [--max-rows <n>] [--max-mb <n>], with more memory for Node)\n' +
  '       node tools/ops/restore-tenant.ts cancel-move --from <uuid> --to <uuid> --operator <handle> --ticket <ref> [--confirm]';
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
  'max-rows'?: string;
  'max-mb'?: string;
  'accept-waiting-left-behind'?: boolean;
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
      'max-rows': { type: 'string' },
      'max-mb': { type: 'string' },
      'accept-waiting-left-behind': { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const command = positionals[0] ?? '';
if (positionals.length !== 1 || !['restore', 'move', 'cancel-move'].includes(command))
  fail('give exactly one command: restore, move or cancel-move');
if (command !== 'cancel-move' && (!args.export || !isUuid(args.export)))
  fail('--export is required (the export id, a uuid)');
if (command === 'restore' && (!args.tenant || !isUuid(args.tenant)))
  fail('restore: --tenant is required (a uuid)');
if (command !== 'restore' && (!args.from || !isUuid(args.from) || !args.to || !isUuid(args.to)))
  fail('move and cancel-move: --from and --to are required (uuids)');
if (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');

const maxRows = args['max-rows'] === undefined ? undefined : Number(args['max-rows']);
if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 1))
  fail('--max-rows is a whole number of rows');
const maxMb = args['max-mb'] === undefined ? undefined : Number(args['max-mb']);
if (maxMb !== undefined && (!Number.isSafeInteger(maxMb) || maxMb < 1))
  fail('--max-mb is a whole number of MB');

/** What to do about a refusal of a move, in plain words. */
const HINTS: Readonly<Record<string, string>> = {
  source_suspended:
    'The old clinic is suspended, and a suspended clinic still sends reminders. Reactivate it, start maintenance, check that the export is not older than the last change, and run the move again.',
  source_live: 'Put the old clinic in maintenance first.',
  source_moved:
    'The old clinic was already moved to another tenant. Cancel that move first, if it may be cancelled.',
  moved_out:
    'This tenant was moved out, or its own move was cancelled: it can only be offboarded. Use another tenant.',
  move_cancelled: 'The move was cancelled while it ran.',
  cancel_unfinished: 'A cancel of this move stopped half way.',
  work_in_flight:
    'A worker still holds work of the old clinic (a message may be on its way). Run the same command again in a few minutes (after a worker died: about 20). Until then the old clinic sends nothing new.',
  not_moved: 'The old clinic is not marked as moved to this tenant: there is nothing to cancel.',
  target_opened:
    'The new tenant left maintenance after the move began, so it may have sent messages. The move stays, and nothing more is loaded.',
  target_not_new:
    'A clinic moves only into a new, empty tenant that was never opened since it was put in maintenance. Check --to: it may be another clinic. Make a new tenant and use that one.',
  wrong_way_round: '--from is the old clinic and --to the new tenant. Here they are the other way round.',
  fingerprint_key_missing:
    'This clinic erased people, and the key that recognises their numbers is not set here. Run the command with the settings of the API.',
  fingerprint_key_wrong:
    'This clinic erased people, and the key set here is not proven to be the one that recognises their numbers. Use the key of the API. If it is the same key, somebody was erased before release M12-04: ask a developer.',
  export_too_large: `This export has more than ${maxRows ?? RESTORE_MAX_ROWS} rows, or its files more than ${maxMb ?? RESTORE_MAX_BYTES / 1_000_000} MB. The command holds all of it in memory. Nothing was read or changed. Use a host with enough memory (about 3 GB per million rows, and 5 GB per 1,000 MB), give it to Node and raise the limit: NODE_OPTIONS=--max-old-space-size=<MB> ... --max-rows <n> --max-mb <n>. A single file above about 530 MB cannot be loaded at all: ask a developer.`,
  messages_waiting:
    'The clinic had messages or leads that were not processed yet when the export was made (or this export did not count them). They are not in it, and one may be a STOP. Run the command without --confirm to see how many. Better: let the old clinic process them and make a new export. Or add --accept-waiting-left-behind.',
  offboarding_started: 'The offboarding of the old clinic has begun. The move stays.',
};

/** The visits whose reminder or message the move ended: booking ids only, the same ids in both tenants. */
function printEnded(bookings: readonly string[]): void {
  console.log(
    `coming visits whose reminder or message was ended by the move, or may not have arrived: ${bookings.length}`,
  );
  for (const id of bookings) console.log(`  ${id}`);
  if (bookings.length > 0)
    console.log('No reminder goes out for these by itself: staff must check each one.');
}

/** Where both tenants of a move stand (ids and codes only). */
async function printMarks(): Promise<void> {
  for (const [name, id] of [
    ['--from', args.from as string],
    ['--to', args.to as string],
  ] as const) {
    const m = await moveMarkOf(db, id);
    if (m)
      console.error(
        `${name} ${id}: ${m.state}, ${m.mode}; moved to: ${m.movedTo ?? 'none'}; loaded from: ${m.moveSource ?? 'none'}` +
          `${m.moveSource && !m.moveLoadedAt ? ' (not finished)' : ''}`,
      );
  }
}

/** After a move stopped: whether the old clinic is already closed, and the two ways out. */
async function printClosed(): Promise<void> {
  const from = await moveMarkOf(db, args.from as string);
  const to = await moveMarkOf(db, args.to as string);
  const sealed = to?.movedTo === args.from;
  if (from?.movedTo !== args.to) {
    if (sealed)
      console.error('The old clinic is not marked as moved. To move it again, make another new tenant.');
    return;
  }
  if (sealed) {
    console.error(
      'Both tenants are closed until the cancel is finished. Do not make a new tenant. Run the cancel again:\n' +
        `  cancel-move --from ${args.from} --to ${args.to}`,
    );
    return;
  }
  console.error(
    'The old clinic is now CLOSED: it is marked as moved out, cannot be reopened, and its reminders for coming visits are ended or held.\n' +
      'Two ways out: (1) fix the cause and run the same move again until it says Done; or (2) give up the move with\n' +
      `  cancel-move --from ${args.from} --to ${args.to}\n` +
      'and then reopen the old clinic. Until one of them is done the clinic lives in neither tenant.',
  );
}

async function runCancel(): Promise<void> {
  const r = await cancelMove(
    { db, clock },
    { ...actor, fromTenantId: args.from as string, toTenantId: args.to as string },
  );
  if (r.repeated) console.log('This move was already cancelled. Nothing changed.');
  else if (r.dryRun)
    console.log('Dry run: the move can be cancelled. Nothing changed. Run again with --confirm.');
  else console.log('Done: the move is cancelled. The new tenant can now only be offboarded.');
  if (!r.dryRun)
    console.log(
      'WARNING: the reminders and unsent messages the move ended do NOT come back. Before you reopen the old clinic, it must check these bookings by hand (runbook, "Cancel a move").',
    );
  printEnded(r.bookings);
}

function print(r: RestoreReport): void {
  if (r.sourceEnded) {
    console.log(
      `old clinic: marked as moved out; ended for coming visits: ${r.sourceEnded.runs} waiting automation(s), ` +
        `${r.sourceEnded.sends} unsent message(s); ${r.sourceEnded.unknownSends} message(s) with an unknown result`,
    );
    printEnded(r.sourceEnded.bookings);
  }
  for (const [entity, n] of Object.entries(r.perEntity)) {
    const extra = r.dryRun
      ? ''
      : `, ${r.alreadyPresent[entity] ?? 0} already there, ${r.missingReferences[entity] ?? 0} missing a reference`;
    const erased = r.leftOutErased[entity] ?? 0;
    console.log(
      `${entity}: ${n} ${r.dryRun ? 'to load' : 'loaded'}${extra}${erased > 0 ? `, ${erased} left out (erased people)` : ''}`,
    );
  }
  console.log(waitingLine(r.waiting));
  console.log(`erased people skipped: ${r.skippedErasedIds}`);
  for (const [entity, why] of Object.entries(r.notRestored))
    console.log(
      `${entity}: not restored (${why === 'invite_again' ? 'invite the people again' : 'connect it again'})`,
    );
  if (r.notInExport.length > 0)
    console.log(`this export does not hold (older format, nothing loaded): ${r.notInExport.join(', ')}`);
  for (const line of checkLines(r.attention)) console.log(line);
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
registerTenantRestore(
  config.retention.fingerprintRootKey ? fingerprintKeys(config.retention.fingerprintRootKey) : undefined,
);
const deps = { db, clock, registry, files: filesFromConfig(config) };
const actor = {
  confirm: args.confirm === true,
  operator: args.operator as string,
  ticket: args.ticket as string,
  ...(maxRows !== undefined ? { maxRows } : {}),
  ...(maxMb !== undefined ? { maxBytes: maxMb * 1_000_000 } : {}),
};
try {
  if (command === 'cancel-move') await runCancel();
  else {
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
            acceptWaiting: args['accept-waiting-left-behind'] === true,
          });
    print(report);
    if (report.dryRun) console.log('Dry run: nothing changed. Run again with --confirm to load.');
    else console.log('Done. Restore marker set; audit row: action tenant.restored.');
  }
} catch (e) {
  // codes only: never a database message, detail or row (they can hold a person's values)
  if (e instanceof RestoreRefused) {
    const where = [e.entity, e.sqlstate].filter((x) => x !== undefined).join(' ');
    console.error(`Refused (${e.code}${where ? `: ${where}` : ''}).`);
    const hint = HINTS[e.code];
    if (hint) console.error(hint);
    process.exitCode = 2;
  } else {
    console.error(`Failed (${e instanceof Error ? e.constructor.name : 'unknown'}).`);
    process.exitCode = 1;
  }
  // a second failure (the database is gone) must not hide the first
  try {
    if (command === 'move') await printClosed();
    if (command === 'cancel-move') await printMarks();
  } catch {
    console.error('The state of the two tenants could not be read. Check it before you do anything else.');
  }
  if (actor.confirm && command !== 'cancel-move')
    console.error(
      'Rows may already be loaded, and restored bookings get no reminders. Fix the cause and run it again to get the call list.',
    );
} finally {
  await db.close();
}
