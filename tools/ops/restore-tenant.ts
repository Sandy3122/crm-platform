// Operator command (M11-12, M11-13; PADR-021, PADR-030): load a tenant export back, every entity type a restore loads.
// A person's decision with a ticket, never automatic and never a tenant route. Not an HTTP route; run on an operations
// host with the API's database and files settings. A thin command line over src/platform/restore.
//
//   npm run ops:restore-tenant -- restore --tenant <uuid> --export <uuid> --operator <handle> --ticket <ref> [--confirm]
//       loads the tenant's OWN export back into it; the tenant must be in maintenance first
//       (npm run ops:tenant-lifecycle -- start-maintenance ...)
//   npm run ops:restore-tenant -- export-for-move --tenant <uuid> --admin <membership uuid> --operator <handle> --ticket <ref> [--confirm]
//       M12-02d (PADR-100): the export a move needs. The old clinic must be in maintenance first, so that the export holds everything
//       staff saved until then; `move` refuses any other export. The worker writes it. The same command again says how far it is, and
//       asks for another one only when the last one failed or is damaged. --admin: the staff member (Membership id) in whose name it
//       is made; needs every export permission. The plan's daily limit counts this export but does not stop it
//   npm run ops:restore-tenant -- move --from <uuid> --export <uuid> --to <uuid> --operator <handle> --ticket <ref>
//       [--confirm]
//       loads tenant S's export into tenant N: N is a NEW tenant made with `npm run ops:create-tenant` and put in
//       maintenance; never S itself. N must be new and empty: never opened since, no records, nothing restored into it. N
//       cannot be opened before its whole load has finished. S must be in maintenance (refused source_live, or source_suspended: a suspended
//       clinic still sends reminders). With --confirm, S is marked as moved out before anything is written in N: it can
//       then only be offboarded, and its reminders and unsent messages for coming visits are ended (M12-02a)
//   npm run ops:restore-tenant -- cancel-move --from <uuid> --to <uuid> --operator <handle> --ticket <ref> [--confirm]
//       the clinic goes back to S: only while N has never left maintenance. N can then only be offboarded. S stays in
//       maintenance; set-up-reminders on S brings back the reminders the move ended
//
//   npm run ops:restore-tenant -- read-unite --tenant <uuid> --operator <handle> --ticket <ref> [--confirm]
//       M12-02b: before a restored clinic, or the target of a move, is reopened: reads Unite once for every Location connected to
//       it and corrects the visits that were cancelled or moved there since the export. It never writes to Unite, sends nothing and
//       starts no automation: it prints the visits it changed instead. A Location whose read is not complete is left as it is
//       and said (exit code 3): run it again. `unite-changes --tenant <uuid>` prints the list again at any time, also what the
//       first sync of a Location that was not read changed after the reopening. `abandon-restore --run <uuid>` gives up a restore that stopped and
//       cannot be finished (never the first load of a move). Needs the API's Unite host, secret store and erasure key settings too
//
//   npm run ops:restore-tenant -- set-up-reminders --tenant <uuid> --operator <handle> --ticket <ref>
//       [--leave-out <booking id> ...] [--accept-unprocessed-messages <n>] [--confirm]
//       M12-02c, the last step before the opening: sets every reminder up again that is certain and still ahead, and prints a call list
//       with a reason for the rest. A clinic that was restored, moved, or whose move was cancelled does not open without it, and a later
//       load or read of Unite asks for it again. Running it twice sets nothing up twice. After a move it also takes over the opt-outs the
//       old clinic got after the export. --leave-out: visits a person tells the patient about; remembered
//
//   npm run ops:restore-tenant -- check-leads --tenant <uuid> --operator <handle> --ticket <ref>
//       M12-02c: an hour after a moved clinic was opened: names the Meta leads of the old clinic that should have come by
//       themselves and did not, by inbox id. Says "not yet" while a Page's first sweep has not succeeded. Reads only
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
// M11-18 (PADR-058 D 4): a load sets up no reminder. It prints EVERY booking of the clinic still to come, by booking id and
// start time, the ones this run put back marked. The list for the clinic is that of set-up-reminders.
// Runbook: docs/runbooks/restore-tenant.md. End the maintenance afterwards with ops:tenant-lifecycle.
// Prints counts, codes, those assignment ids and booking ids with start times only, never a name, a number or an id of a person.
// Exit codes: 0 done (or dry run); 3 read-unite: not every Location was read; 2 refused (code only; a batch already loaded stays, a re-run is safe); 1 failed.
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/restore-tenant.ts ...

import { parseArgs } from 'node:util';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { setUpRemindersDeps } from '../../src/app/restore-reminders.ts';
import { uniteReadDeps } from '../../src/app/restore-unite.ts';
import { filesFromConfig, secretDeploymentRefusal, secretStoreFromConfig } from '../../src/app/stores.ts';
import {
  EXPORT_SOURCES,
  registerRestoreRebuildKinds,
  registerTenantRestore,
} from '../../src/app/tenant-export.ts';
import { buildToolRuntime, setupsNotStartedLines } from '../../src/app/tool-runtime.ts';
import { existingInquiries, inquiriesOfLeads } from '../../src/modules/inquiry/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { TENANT_EXPORT_KIND, tenantExportKind, waitingLine } from '../../src/platform/export/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import {
  abandonRestore,
  callListLines,
  cancelMove,
  checkLines,
  type ExportForMoveReport,
  exportForMove,
  moveTenant,
  type NotRestoredReason,
  RESTORE_MAX_BYTES,
  RESTORE_MAX_ROWS,
  RestoreRefused,
  type RestoreReport,
  readUniteBeforeReopen,
  reminderLines,
  restoreTenant,
  screenOnlyLines,
  setUpReminders,
  type UniteReadChange,
  unfinishedRestores,
  uniteChangesSinceRestore,
} from '../../src/platform/restore/index.ts';
import { leadsNotHere } from '../../src/platform/restore/leads-left.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import { commandLines } from '../../src/platform/tenancy/after-export.ts';
import { entriesHeld, entriesSinceExport, entryLines } from '../../src/platform/tenancy/entries-left.ts';
import { moveMarkOf } from '../../src/platform/tenancy/moved-out.ts';
import { notHereLines } from './lead-lines.ts';

const USAGE =
  'usage: node tools/ops/restore-tenant.ts restore --tenant <uuid> --export <uuid> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts export-for-move --tenant <uuid> --admin <membership uuid> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts move --from <uuid> --export <uuid> --to <uuid> --operator <handle> --ticket <ref> [--accept-waiting-left-behind] [--confirm]\n' +
  '       (restore and move: [--max-rows <n>] [--max-mb <n>], with more memory for Node)\n' +
  '       node tools/ops/restore-tenant.ts cancel-move --from <uuid> --to <uuid> --operator <handle> --ticket <ref> [--accept-waiting-left-behind] [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts read-unite --tenant <uuid> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts set-up-reminders --tenant <uuid> --operator <handle> --ticket <ref> [--leave-out <booking id> ...] [--accept-unprocessed-messages <n>] [--confirm]\n' +
  '       node tools/ops/restore-tenant.ts unite-changes --tenant <uuid> --operator <handle> --ticket <ref>\n' +
  '       node tools/ops/restore-tenant.ts check-leads --tenant <uuid> --operator <handle> --ticket <ref>\n' +
  '       node tools/ops/restore-tenant.ts abandon-restore --tenant <uuid> --run <uuid> --operator <handle> --ticket <ref> [--confirm]';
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
  admin?: string;
  run?: string;
  operator?: string;
  ticket?: string;
  confirm?: boolean;
  'max-rows'?: string;
  'max-mb'?: string;
  'accept-waiting-left-behind'?: boolean;
  'leave-out'?: string[];
  'accept-unprocessed-messages'?: string;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      tenant: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      export: { type: 'string' },
      admin: { type: 'string' },
      run: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      confirm: { type: 'boolean', default: false },
      'max-rows': { type: 'string' },
      'max-mb': { type: 'string' },
      'accept-waiting-left-behind': { type: 'boolean', default: false },
      'leave-out': { type: 'string', multiple: true },
      'accept-unprocessed-messages': { type: 'string' },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const command = positionals[0] ?? '';
if (
  positionals.length !== 1 ||
  ![
    'restore',
    'export-for-move',
    'move',
    'cancel-move',
    'read-unite',
    'set-up-reminders',
    'unite-changes',
    'check-leads',
    'abandon-restore',
  ].includes(command)
)
  fail(
    'give exactly one command: restore, export-for-move, move, cancel-move, read-unite, set-up-reminders, unite-changes, check-leads or abandon-restore',
  );
const leaveOut = args['leave-out'] ?? [];
const acceptMessages =
  args['accept-unprocessed-messages'] === undefined ? undefined : Number(args['accept-unprocessed-messages']);
if (command !== 'set-up-reminders' && (leaveOut.length > 0 || acceptMessages !== undefined))
  fail('--leave-out and --accept-unprocessed-messages belong to set-up-reminders');
if (!leaveOut.every(isUuid)) fail('--leave-out takes booking ids (uuids)');
if (acceptMessages !== undefined && (!Number.isSafeInteger(acceptMessages) || acceptMessages < 0))
  fail('--accept-unprocessed-messages is the number of messages the command printed');
if (['restore', 'move'].includes(command) && (!args.export || !isUuid(args.export)))
  fail('--export is required (the export id, a uuid)');
if (command === 'export-for-move' ? !args.admin || !isUuid(args.admin) : args.admin !== undefined)
  fail('--admin (the Membership id of a staff member, a uuid) belongs to export-for-move, which needs it');
if (command === 'abandon-restore' && (!args.run || !isUuid(args.run)))
  fail('abandon-restore: --run is required (a uuid; read-unite prints it when it refuses)');
if (
  [
    'restore',
    'export-for-move',
    'read-unite',
    'set-up-reminders',
    'unite-changes',
    'check-leads',
    'abandon-restore',
  ].includes(command) &&
  (!args.tenant || !isUuid(args.tenant))
)
  fail(`${command}: --tenant is required (a uuid)`);
if (
  ['move', 'cancel-move'].includes(command) &&
  (!args.from || !isUuid(args.from) || !args.to || !isUuid(args.to))
)
  fail('move and cancel-move: --from and --to are required (uuids)');
if (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');

const maxRows = args['max-rows'] === undefined ? undefined : Number(args['max-rows']);
if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 1))
  fail('--max-rows is a whole number of rows');
const maxMb = args['max-mb'] === undefined ? undefined : Number(args['max-mb']);
if (maxMb !== undefined && (!Number.isSafeInteger(maxMb) || maxMb < 1))
  fail('--max-mb is a whole number of MB');

/** What to do about a refusal, in plain words. */
const HINTS: Readonly<Record<string, string>> = {
  source_suspended:
    'The old clinic is suspended, and a suspended clinic still sends reminders. Reactivate it, start maintenance, make the export with export-for-move, and then run the move.',
  export_before_maintenance:
    'This export was not made for a move in this maintenance of the old clinic, so what staff changed since would be lost: a moved visit, a STOP. Run export-for-move for the old clinic, wait until it says Ready, and give that export to the move. If the old clinic is already closed for this move, cancel the move first.',
  not_export_admin:
    'The person given with --admin is not an active staff member of this clinic with every export permission. Nothing was asked for.',
  not_in_maintenance: 'Put the clinic in maintenance first (ops:tenant-lifecycle start-maintenance).',
  sandbox_tenant:
    'One of the two tenants is a sandbox of a partner. A sandbox is never moved, and no clinic is moved into one. Check --from and --to.',
  source_live: 'Put the old clinic in maintenance first.',
  source_moved:
    'The old clinic was already moved to another tenant. Cancel that move first, if it may be cancelled.',
  moved_out:
    'This tenant was moved out, or its own move was cancelled: it can only be offboarded. Use another tenant.',
  move_cancelled: 'The move was cancelled while it ran.',
  cancel_unfinished: 'A cancel of this move stopped half way.',
  waited_too_long:
    'Another command was working on this clinic, or the database was slow. Nothing of the step that waited was written; earlier steps may already be done, and stay. Run the same command again: it goes on from there. If it happens twice and nobody else is working on this clinic, ask a developer.',
  work_in_flight:
    'A worker still holds work of the old clinic (a message may be on its way). Run the same command again in a few minutes (after a worker died: about 20). Until then the old clinic sends nothing new.',
  not_moved: 'The old clinic is not marked as moved to this tenant: there is nothing to cancel.',
  target_opened:
    'The new tenant left maintenance after the move began, so it may have sent messages. The move stays, and nothing more is loaded.',
  target_not_new:
    'A clinic moves only into a new, empty tenant that was never opened since it was put in maintenance. Check --to: it may be another clinic. Make a new tenant and use that one.',
  wrong_way_round: '--from is the old clinic and --to the new tenant. Here they are the other way round.',
  fingerprint_key_missing:
    'This clinic or the old clinic erased people, and the key that recognises their numbers is not set here. Run the command with the settings of the API.',
  fingerprint_key_wrong:
    'This clinic or the old clinic erased people, and the key set here is not proven to be the one that recognises their numbers. Use the key of the API. If it is the same key, somebody was erased before release M12-04: ask a developer.',
  source_erased_during_move:
    'Somebody was erased in the old clinic after their records were loaded here. The records of a person who must be gone stand in this tenant, and running the move again cannot take them out: it is refused every time. This tenant is never opened.',
  erasures_not_copied:
    'The old clinic erased somebody this tenant does not know yet, so they could come back as a patient. Run the same move again: it copies the erasures.',
  erasure_unfinished:
    'Somebody was erased in the old clinic, and the job that deletes the rest of their data has not finished. It waits while the clinic is in maintenance, and after a move it would never run. First look at the job (runbook, 1a). If it failed for good, ask a developer. If it waits: open the old clinic (end-maintenance; the messages and reminders that waited go out), wait until the job is done, start maintenance again, and make a new export with export-for-move.',
  export_too_large: `This export has more than ${maxRows ?? RESTORE_MAX_ROWS} rows, or its files more than ${maxMb ?? RESTORE_MAX_BYTES / 1_000_000} MB. The command holds all of it in memory. Nothing was read or changed. Use a host with enough memory (about 3 GB per million rows, and 5 GB per 1,000 MB), give it to Node and raise the limit: NODE_OPTIONS=--max-old-space-size=<MB> ... --max-rows <n> --max-mb <n>. A single file above about 530 MB cannot be loaded at all: ask a developer.`,
  messages_waiting:
    'The clinic had messages or leads that were not processed yet when the export was made (or this export did not count them). They are not in it, and one may be a STOP. Run the command without --confirm to see how many. Better: let the old clinic process them and make a new export. Or add --accept-waiting-left-behind. If this move already began and stopped, the old clinic is closed: run the same command again with --accept-waiting-left-behind.',
  entries_left_behind:
    'The entries listed below are only in the other tenant of this move and do not come over by themselves. Before a move: better reopen the old clinic, let it process them, and make a new export. If the move already began, or for a cancel: write them down first (runbook, "Entries left behind"). Then run the same command with --accept-waiting-left-behind.',
  load_failed:
    'The database refused rows of the type named above. 23505 for locations, tag_definitions or custom_field_definitions: this tenant already has one with the same name or code under another id. For a move, make another new tenant whose Locations have other names, and move into that one. Anything else: ask a developer.',
  offboarding_started:
    command === 'move'
      ? 'The offboarding of the old clinic was requested, so it cannot be moved any more. Nothing was loaded, but the new clinic may already be claimed as the target of this move. An offboarding cannot be taken back with a command: ask a developer before you go on.'
      : command === 'export-for-move'
        ? 'The offboarding of the old clinic was requested, so it cannot be moved any more. No export was made. An offboarding cannot be taken back with a command: ask a developer before you go on.'
        : 'The offboarding of the clinic has begun. Nothing was changed. After a move, the move stays.',
  export_running:
    'A worker is still writing an export of the clinic you load into, so nothing is loaded beside it. Wait until the export has ended, then run the same command again. If its worker died, that takes up to 45 minutes.',
  move_unfinished:
    'The move into this tenant has not finished, so it stays closed. It cannot be abandoned: run it again, or cancel it (cancel-move). To read Unite, finish the move first.',
  erasure_key_missing:
    'This machine has no erasure key (CRM_ERASURE_FINGERPRINT_KEY), so a person who was erased could come back from Unite. Nothing was read.',
  restore_unfinished:
    'A restore or move into this tenant is running or stopped before its end. Run the SAME export again until it says Done, then read Unite. Only if that is not possible (the export is gone or damaged, or another one was loaded instead), and nobody is still running it: abandon-restore.',
  run_not_found: 'There is no unfinished restore with this --run in this maintenance. Nothing was given up.',
  not_the_source:
    'The tenant this one was moved from does not name it as its new place. Nothing was read. Ask before you go on.',
  changed_meanwhile:
    'The clinic was reopened, or something was restored into it, while the command was running. Check the clinic, then run the command again.',
  opening_begun:
    'Somebody began to open this clinic (end-maintenance) in this maintenance. Nothing more is loaded, read or set up behind it. Finish the opening: run end-maintenance again. To load again, open it, start maintenance, and begin anew.',
  unite_not_read:
    'Run read-unite first (it was never run, stopped, or something was loaded after it). A visit cancelled or moved in Unite would get a wrong reminder. A clinic without Unite runs it too: it says so and is done at once.',
  nothing_to_set_up:
    'Nothing was loaded into this clinic in this maintenance and no move of it was cancelled: its reminders are as they were.',
  unknown_booking: 'These are no bookings of this clinic. Nothing was written. Check each --leave-out id.',
  messages_not_accepted:
    'The number above is how many WhatsApp messages wait in the old clinic and belong to nobody on the call list. Run the command without --confirm to see their ids, look at them (one may be a STOP, a cancelled visit, or the notice that a message to a patient did not arrive), and add --accept-unprocessed-messages with exactly that number.',
};

/** The visits whose reminder or message the move ended: booking ids only, the same ids in both tenants. */
function printEnded(bookings: readonly string[]): void {
  console.log(
    `coming visits whose reminder or message was ended by the move, or may not have arrived: ${bookings.length}`,
  );
  for (const id of bookings) console.log(`  ${id}`);
  if (bookings.length > 0)
    console.log(
      'No reminder goes out for these until set-up-reminders was run, and none for those on its call list.',
    );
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
async function printClosed(giveUp: boolean): Promise<void> {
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
  if (giveUp) {
    console.error(
      'The old clinic is CLOSED: it is marked as moved out. One way out: give this move up with\n' +
        `  npm run ops:restore-tenant -- cancel-move --from ${args.from} --to ${args.to} --operator ${args.operator} --ticket ${args.ticket} --confirm\n` +
        'then make a new tenant, put it in maintenance, and move into that one. The same export can be used: the erased person stays out.',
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

/** Why an export for a move waits, failed, or must be made again. */
const EXPORT_CODES: Readonly<Record<string, string>> = {
  work_in_flight:
    'a worker still holds work of the clinic; it is looked at again every minute (after a worker died: usually about 20 minutes, at most about half an hour; an ordinary export, up to 45 minutes)',
  restore_unfinished: 'a restore into this clinic has not finished; it is looked at again every minute',
  changed_meanwhile: 'the clinic changed while the export was written, so it does not hold everything',
  restored_meanwhile: 'something was restored into the clinic after the export was asked for',
  permission_revoked: 'the staff member lost an export permission; name another one with --admin',
};

function printExportForMove(r: ExportForMoveReport): void {
  if (r.exportId === null) console.log('No export was made for a move in this maintenance yet.');
  else {
    const why =
      r.errorCode === null ? '' : ` (${r.errorCode}: ${EXPORT_CODES[r.errorCode] ?? 'ask a developer'})`;
    console.log(
      `export ${r.exportId}: ${r.damaged ? 'DAMAGED, a file is missing or changed' : r.state}${why}`,
    );
  }
  if (r.workInFlight && r.state !== 'done')
    console.log('A worker still holds work of this clinic. The export starts when it has ended.');
  console.log(waitingLine(r.waiting));
  if (r.state === 'done' && !r.damaged)
    console.log(
      `Ready. Give it to the move: --export ${r.exportId}. Do not open the clinic before the move.`,
    );
  else if (r.dryRun)
    console.log(
      r.exportId === null || r.state === 'failed' || r.damaged
        ? 'Dry run: nothing changed. Run again with --confirm to ask for an export.'
        : 'Dry run: nothing changed. Run the same command again to see how far it is.',
    );
  else
    console.log(
      `${r.requested ? 'Asked for. The worker writes it.' : 'It was already asked for.'} Run the same command again to see how far it is.`,
    );
}

async function runCancel(): Promise<void> {
  const r = await cancelMove(
    { db, clock },
    {
      ...actor,
      fromTenantId: args.from as string,
      toTenantId: args.to as string,
      acceptWaiting: args['accept-waiting-left-behind'] === true,
    },
  );
  if (r.repeated) console.log('This move was already cancelled. Nothing changed.');
  else if (r.dryRun)
    console.log('Dry run: the move can be cancelled. Nothing changed. Run again with --confirm.');
  else console.log('Done: the move is cancelled. The new tenant can now only be offboarded.');
  if (!r.dryRun)
    console.log(
      'Next: set-up-reminders on the old clinic. It does not open before. The unsent messages the move ended do NOT come back (runbook, "Cancel a move").',
    );
  if (r.releaseStarted)
    console.log(
      'WARNING: the release of the WhatsApp number or the Page was started for this move. The old clinic may have none any more, or one that receives nothing. Run ops:move-connections release-connections --side target, and when the old clinic is open its administrator removes what is still shown there and connects the number and the Page again (runbook, "Cancel a move").',
    );
  printEnded(r.bookings);
  for (const line of entryLines(r.entriesLeft, 'the new tenant')) console.log(line);
}

/** Why a Location was not read, in plain words; any other code is Unite's own answer. */
const NOT_DONE: Readonly<Record<string, string>> = {
  connection_disabled: 'its Unite connection is switched off',
  not_connected:
    'its visits come from Unite, but it is not connected to Unite now: compare its coming visits with Unite by hand',
  connection_unhealthy: 'its Unite connection is paused or its credential was refused',
  not_configured: 'this machine has no Unite host or no secret store',
  read_failed: 'the credential could not be read, or the read stopped',
  connection_busy: 'the connection is in use; run the command again in a minute',
  write_open: 'a change sent to Unite for this Location has no known result yet',
  connection_changed: 'the connection changed while Unite was being read; run the command again',
  bookings_without_link:
    'it has visits without their link to Unite: finish the restore, or (after a move) connect Unite and run the same move again',
  mass_absence: 'too many visits were missing from the answer at once, so it was not believed',
  waited_too_long:
    'other work of this clinic stayed open too long, so none of the changes was stored; run the command again in a minute',
  apply_failed: 'the changes could not be stored, so none of them was kept',
};

const FIRST_SYNC_QUIET =
  'its first sync corrects the visits WITHOUT any message, also about a change made after the reopening. Print the list with unite-changes then; staff must check it.';
const AFTER_REOPENING: Readonly<Record<string, string>> = {
  not_connected: 'nothing corrects its visits. Staff must compare every coming visit by hand.',
  connection_disabled: `nothing corrects its visits while the connection is switched off: staff must compare every coming visit by hand. Once it is on, ${FIRST_SYNC_QUIET}`,
  connection_unhealthy: `nothing corrects its visits until the connection works again. Then ${FIRST_SYNC_QUIET}`,
  write_open: `nothing corrects its visits until the open change to Unite has a result. Then ${FIRST_SYNC_QUIET}`,
  mass_absence: `nothing corrects its visits while too many are missing from the answer. Then ${FIRST_SYNC_QUIET}`,
  bookings_without_link: `every visit without its link will be there TWICE, so do not reopen before the links are loaded. Also: ${FIRST_SYNC_QUIET}`,
};

/** The staff list: ids, codes and times. */
function printUniteChanges(changes: readonly UniteReadChange[]): void {
  console.log(`changed or to be looked at since the last restore or move: ${changes.length}`);
  for (const c of changes)
    console.log(
      `  ${c.bookingId ?? '(no booking: see the attention queue)'}  ${c.what}` +
        `${c.status ? `  now ${c.status}` : ''}${c.startsAt ? `  ${c.startsAt.toISOString()}` : ''}` +
        `  read ${c.askedAt.toISOString()}${c.mayNotKnow ? '  PATIENT MAY NOT KNOW' : ''}` +
        `${c.afterReopening ? '  after the reopening' : ''}${c.beforeLaterLoad ? '  before a later restore' : ''}`,
    );
  if (changes.length > 0)
    console.log(
      'No message goes out about any of these, and a new visit gets a reminder only through set-up-reminders. Give the list to the clinic together with the call list (its times may be older): staff must check each one.',
    );
}

async function runReadUnite(): Promise<void> {
  const r = await readUniteBeforeReopen(unite, { ...actor, tenantId: args.tenant as string });
  if (r.skipped) console.log('Skipped: this clinic does not use Unite. Nothing was read.');
  for (const l of r.locations)
    console.log(
      `location ${l.locationId}: ` +
        (l.outcome === 'complete'
          ? `done, ${l.appointments} appointment(s) compared`
          : l.outcome === 'ready'
            ? 'can be read'
            : `NOT DONE (${l.reason}${l.detail ? `, ${l.detail}` : ''}): ${NOT_DONE[l.reason ?? ''] ?? 'Unite did not give a complete answer; run the command again'}`),
    );
  if (r.dryRun) {
    console.log('Dry run: Unite was not asked and nothing changed. Run again with --confirm.');
    return;
  }
  printUniteChanges(r.changes);
  if (r.locations.some((l) => l.outcome !== 'complete')) {
    console.log(
      'NOT every Location was compared with Unite. Its visits may be out of date: run the command again.',
    );
    console.log('If the clinic is reopened all the same, this happens at each Location that is not done:');
    for (const l of r.locations.filter((x) => x.outcome !== 'complete'))
      console.log(`  location ${l.locationId}: ${AFTER_REOPENING[l.reason ?? ''] ?? FIRST_SYNC_QUIET}`);
    process.exitCode = 3;
  } else if (!r.skipped) console.log('Done: every connected Location was compared with Unite.');
}

const NOT_RESTORED: Readonly<Record<NotRestoredReason, string>> = {
  invite_again: 'invite the people again',
  reconnect: 'connect it again',
  history_only: 'history, kept in the export and never loaded',
};

async function runSetUpReminders(): Promise<void> {
  const r = await setUpReminders(setUpRemindersDeps({ ...deps, handOn: runtime.workflow.handOn }), {
    ...actor,
    tenantId: args.tenant as string,
    leaveOut,
    ...(acceptMessages !== undefined ? { acceptUnprocessedMessages: acceptMessages } : {}),
  });
  for (const line of reminderLines(r, clock.now())) console.log(line);
  // a dry run says what would not start; a real one only what its committed transaction wrote (an undone try says nothing)
  const notStarted = r.dryRun
    ? tool.setupsNotStarted
    : await tool.committedSetupsNotStarted(db, args.tenant as string);
  for (const line of setupsNotStartedLines(notStarted, r.dryRun)) console.log(line);
  console.log(
    r.dryRun
      ? 'Dry run: nothing was set up and nothing changed. Run again with --confirm.'
      : 'Done: the reminders are set up. Give the call list to the clinic, then open it with end-maintenance (ops:tenant-lifecycle). It prints reminders whose time passed since.',
  );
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
      : `, ${r.alreadyPresent[entity] ?? 0} already there, ${r.leftOut[entity] ?? 0} left out, ${r.missingReferences[entity] ?? 0} missing a reference`;
    const erased = r.leftOutErased[entity] ?? 0;
    console.log(
      `${entity}: ${n} ${r.dryRun ? 'to load' : 'loaded'}${extra}${erased > 0 ? `, ${erased} left out (erased people)` : ''}`,
    );
  }
  console.log(waitingLine(r.waiting));
  if (r.entriesLeft) for (const line of entryLines(r.entriesLeft, 'the old clinic')) console.log(line);
  for (const line of commandLines(r.commandsAfterExport ?? [])) console.log(line);
  console.log(`erased people skipped: ${r.skippedErasedIds}`);
  for (const [entity, why] of Object.entries(r.notRestored))
    console.log(`${entity}: not restored (${NOT_RESTORED[why]})`);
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

// M15: the secrets in use must carry this deployment's id (src/app/secret-store-check.ts)
{
  const refusal = await secretDeploymentRefusal(config, db, createLogger({ clock: systemClock }));
  if (refusal) {
    console.error(`Refused (deployment_id_mismatch). ${refusal} Nothing was changed.`);
    await db.close();
    process.exit(2);
  }
}
const clock = systemClock;
// the platform kinds (the feed sequencer, the reporting rebuild) and the kinds the derived-data rebuilds queue: this tool
// only queues them; the worker runs them once the tenant leaves maintenance
// one runtime for operator tools (src/app/tool-runtime.ts): the workflow triggers, the engine's notices and its log
// its log lines name the business it works on (a move, which has two, keeps `platform`)
const tool = buildToolRuntime(
  clock,
  'restore-tenant-tool',
  (args.tenant as string | undefined) ?? 'platform',
);
const runtime = tool.runtime;
const registry = runtime.registry;
registerRestoreRebuildKinds(registry);
registerTenantRestore(
  config.retention.fingerprintRootKey ? fingerprintKeys(config.retention.fingerprintRootKey) : undefined,
);
const deps = { db, clock, registry, files: filesFromConfig(config) };
const unite = uniteReadDeps({
  db,
  clock,
  runtime,
  config,
  // the credential store of the API and the worker (src/app/stores.ts)
  secrets: secretStoreFromConfig(config),
});
const actor = {
  confirm: args.confirm === true,
  operator: args.operator as string,
  ticket: args.ticket as string,
  ...(maxRows !== undefined ? { maxRows } : {}),
  ...(maxMb !== undefined ? { maxBytes: maxMb * 1_000_000 } : {}),
};
try {
  if (command === 'cancel-move') await runCancel();
  else if (command === 'export-for-move') {
    if (!registry.all().some((k) => k.name === TENANT_EXPORT_KIND))
      registry.register(
        tenantExportKind({ clock, registry: () => registry, files: deps.files, sources: EXPORT_SOURCES }),
      );
    printExportForMove(
      await exportForMove(
        { ...deps, permissions: buildPermissionCatalogue() },
        {
          tenantId: args.tenant as string,
          membershipId: args.admin as string,
          operator: actor.operator,
          ticket: actor.ticket,
          confirm: actor.confirm,
        },
      ),
    );
  } else if (command === 'read-unite') await runReadUnite();
  else if (command === 'set-up-reminders') await runSetUpReminders();
  else if (command === 'unite-changes')
    printUniteChanges(await uniteChangesSinceRestore(db, args.tenant as string));
  else if (command === 'check-leads') {
    const found = await leadsNotHere(
      { db, leads: { inquiriesOfLeads, existingInquiries } },
      args.tenant as string,
    );
    for (const line of notHereLines(found)) console.log(line);
  } else if (command === 'abandon-restore') {
    const given = await abandonRestore(db, {
      ...actor,
      tenantId: args.tenant as string,
      runId: args.run as string,
    });
    console.log(
      given.dryRun
        ? `Dry run: the restore of export ${given.exportId} can be given up. What it loaded stays. Nothing changed. Run again with --confirm.`
        : `Done: the restore of export ${given.exportId} is given up. What it loaded stays. Now run read-unite: an earlier read no longer counts.`,
    );
  } else {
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
    else {
      console.log('Done. Restore marker set; audit row: action tenant.restored.');
      console.log(
        'Next, before the clinic reopens: read-unite. Visits cancelled or moved in Unite since the export are in their old state until then. Last of all: set-up-reminders.',
      );
    }
    for (const line of screenOnlyLines(report.attention)) console.log(line);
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
  const late = e instanceof RestoreRefused && e.code === 'source_erased_during_move';
  // a second failure (the database is gone) must not hide the first
  try {
    if (e instanceof RestoreRefused && e.code === 'entries_left_behind')
      for (const line of command === 'move'
        ? entryLines(
            await db.withTenant(args.from as string, (tx) => entriesSinceExport(tx, args.export as string)),
            'the old clinic',
          )
        : entryLines(await db.withTenant(args.to as string, entriesHeld), 'the new tenant'))
        console.error(line);
    if (command === 'move') await printClosed(late);
    if (command === 'cancel-move') await printMarks();
    if (e instanceof RestoreRefused && ['restore_unfinished', 'run_not_found'].includes(e.code))
      for (const u of await unfinishedRestores(db, args.tenant as string))
        console.error(`unfinished: --run ${u.runId} (export ${u.exportId})`);
  } catch {
    console.error('The state of the two tenants could not be read. Check it before you do anything else.');
  }
  if (actor.confirm && !late && ['restore', 'move'].includes(command))
    console.error(
      'Rows may already be loaded, and restored bookings get no reminders until set-up-reminders was run. Fix the cause and run it again.',
    );
} finally {
  await db.close();
}
