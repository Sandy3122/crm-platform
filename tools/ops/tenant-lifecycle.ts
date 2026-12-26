// Operator command (M11-08, PADR-031, PADR-021, PADR-098): suspend, reactivate, extend a suspension, start or end
// maintenance, and set the clinic phone the holding reply names. A person's decision with a reason, never automatic and
// never a tenant route. Not an HTTP route; run on an operations host with the API's database settings. A thin command
// line over src/platform/tenancy/lifecycle.ts, which checks the allowed-transition matrix and writes the tenant row and
// ONE audit row in one transaction, then queues the administrators' notice (an admin_alert Task and an e-mail).
//
//   npm run ops:tenant-lifecycle -- <command> --tenant <uuid> --reason <code> --operator <handle> --ticket <ref>
//       <command>: suspend | reactivate | extend --days <1-365> | start-maintenance | end-maintenance
//       a dry run: checks the transition and prints the impact (counts only: reminders due in the next 7 days, open
//       conversations, queued sends); changes nothing
//       end-maintenance of the new tenant of a move, the first time, asks two things of you, in this order:
//         a number or Page that was given up and is still connected in the old clinic: --accept-left-behind <connection id>, for each
//         website entries and Meta leads of the old clinic that nothing brings here:   --accept-entries-left-behind
//       After a restore, a move or a cancelled move it asks for ops:restore-tenant set-up-reminders first (M12-02c), and for each Location
//         that Unite ran and that is not connected to it now: --accept-not-on-unite <location id>
//       It prints those entries, and the Meta leads that come by themselves, in one list
//   ... --confirm
//       makes the change, writes one audit row and tells the tenant's administrators
//
//   npm run ops:tenant-lifecycle -- clinic-phone --tenant <uuid> (--phone +97145550142 | --clear) --operator <handle>
//       --ticket <ref> [--confirm]
//       sets (or clears) the clinic phone; suspend is refused while it is missing (clinic_phone_missing)
//
// Suspend sets the decision day 30 days ahead: on that day the tenant appears on `npm run ops:decision-due`, and nothing
// changes by itself; extend moves the day, reactivate clears it. Handle, ticket and reason are short codes (letters,
// digits, . _ : -), never a name, a phone or free text: they are stored in the tenant's audit log.
// Exit codes: 0 done (or dry run); 2 refused (nothing changed).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/tenant-lifecycle.ts ...
import { parseArgs } from 'node:util';
import { lifecycleImpactPorts, registerLifecycleNotices } from '../../src/app/lifecycle-notices.ts';
import { buildToolRuntime, setupsNotStartedLines } from '../../src/app/tool-runtime.ts';
import { existingInquiries, inquiriesOfLeads } from '../../src/modules/inquiry/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { leadFates, openUntilAtOpening } from '../../src/platform/restore/leads-left.ts';
import { entriesLeftAtOpening, openingLines } from '../../src/platform/tenancy/entries-left.ts';
import {
  acceptedLeftBehind,
  acceptedNotOnUnite,
  checkTransition,
  endMaintenance,
  extendSuspension,
  type LifecycleCommand,
  type LifecycleInput,
  previewImpact,
  reactivate,
  setClinicPhone,
  startMaintenance,
  suspend,
  TransitionRefused,
} from '../../src/platform/tenancy/lifecycle.ts';
import { lastMoveInto } from '../../src/platform/tenancy/moved-out.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { openBeforeLine } from './lead-lines.ts';

const USAGE =
  'usage: node tools/ops/tenant-lifecycle.ts (suspend | reactivate | extend --days <n> | start-maintenance | end-maintenance [--accept-left-behind <connection id> ...] [--accept-entries-left-behind] [--accept-not-on-unite <location id> ...]) --tenant <uuid> --reason <code> --operator <handle> --ticket <ref> [--confirm]\n' +
  '       node tools/ops/tenant-lifecycle.ts clinic-phone --tenant <uuid> (--phone <E.164> | --clear) --operator <handle> --ticket <ref> [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const COMMANDS: Record<string, LifecycleCommand> = {
  suspend: 'suspend',
  reactivate: 'reactivate',
  extend: 'extend',
  'start-maintenance': 'start_maintenance',
  'end-maintenance': 'end_maintenance',
};

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let positionals: string[] = [];
let args: {
  tenant?: string;
  reason?: string;
  operator?: string;
  ticket?: string;
  days?: string;
  phone?: string;
  clear?: boolean;
  'accept-left-behind'?: string[];
  'accept-not-on-unite'?: string[];
  confirm?: boolean;
  'accept-entries-left-behind'?: boolean;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      tenant: { type: 'string' },
      reason: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      days: { type: 'string' },
      phone: { type: 'string' },
      clear: { type: 'boolean', default: false },
      'accept-left-behind': { type: 'string', multiple: true },
      'accept-not-on-unite': { type: 'string', multiple: true },
      confirm: { type: 'boolean', default: false },
      'accept-entries-left-behind': { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const name = positionals[0] ?? '';
if (positionals.length !== 1) fail('give exactly one command');
const phoneCommand = name === 'clinic-phone';
const command = COMMANDS[name];
if (!phoneCommand && !command) fail(`unknown command "${name}"`);
const acceptLeftBehind = args['accept-left-behind'] ?? [];
if (acceptLeftBehind.length > 0 && command !== 'end_maintenance')
  fail('--accept-left-behind belongs to end-maintenance');
if (!acceptLeftBehind.every(isUuid)) fail('--accept-left-behind takes connection ids (uuids)');
const acceptNotOnUnite = args['accept-not-on-unite'] ?? [];
if (acceptNotOnUnite.length > 0 && command !== 'end_maintenance')
  fail('--accept-not-on-unite belongs to end-maintenance');
if (!acceptNotOnUnite.every(isUuid)) fail('--accept-not-on-unite takes Location ids (uuids)');
const acceptEntries = args['accept-entries-left-behind'] === true;
if (acceptEntries && command !== 'end_maintenance')
  fail('--accept-entries-left-behind belongs to end-maintenance');
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant is required (the tenant id, a uuid)');
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');
if (!CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket must be short codes (letters, digits, . _ : -)');
if (phoneCommand) {
  if ((args.phone === undefined) === (args.clear !== true))
    fail('clinic-phone: give --phone <E.164> or --clear');
} else {
  if (!args.reason || !CODE.test(args.reason))
    fail('--reason is required: a short code such as non_payment, paid, upgrade (never free text)');
  if (command === 'extend' && (!args.days || !/^\d{1,3}$/.test(args.days)))
    fail('extend: --days is required (1 to 365)');
}

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadConfig().db);
const clock = systemClock;
// the engine of this tool: an opening may start the later Setup of an automation (src/app/tool-runtime.ts)
const tenantId = args.tenant as string;
// its log lines name the business it works on
const tool = buildToolRuntime(clock, 'tenant-lifecycle-tool', tenantId);
const fates = leadFates({ db, leads: { inquiriesOfLeads, existingInquiries } });

/**
 * The target of a move, opened for the first time: what its old clinic has and it does not, each entry once, with what happens to
 * it. True: nothing brings some of them.
 */
async function printEntries(): Promise<boolean> {
  const left = await entriesLeftAtOpening(db, tenantId, clock.now(), fates);
  for (const line of left ? openingLines(left) : []) console.log(line);
  const until = await openUntilAtOpening(db, tenantId);
  if (until) console.log(openBeforeLine(until, clock.now()));
  return left?.some((e) => e.next === 'by_hand') === true;
}
/**
 * Refused for one of these, the number and the Page are done, so the list is right already and is printed: there is time to work on
 * it. Before that every Meta lead would be called BY HAND, and staff would type in what the first sweep brings.
 */
const LIST_IS_RIGHT: readonly string[] = [
  'reminders_not_set_up',
  'messages_since_reminders',
  'location_not_on_unite',
];
try {
  if (phoneCommand) {
    const r = await setClinicPhone(db, {
      tenantId,
      phone: args.clear ? null : (args.phone as string),
      operator: args.operator as string,
      ticket: args.ticket as string,
      confirm: args.confirm === true,
      clock,
    });
    if (r.applied) console.log('Done: clinic phone updated. Audit row: action tenant.clinic_phone_set.');
    else
      console.log(
        'Dry run: the clinic phone can be set. Nothing changed. Run again with --confirm to write.',
      );
  } else {
    const cmd = command as LifecycleCommand;
    // before the check, so that a mistyped id is named also when the opening is refused because of it
    if (acceptLeftBehind.length > 0) {
      const stays = await acceptedLeftBehind(db, tenantId, acceptLeftBehind);
      for (const id of acceptLeftBehind)
        console.log(
          stays.includes(id)
            ? `accepted: ${id} stays with the old clinic until the offboarding of that clinic, and nobody reads what arrives there.`
            : `WARNING: ${id} matches nothing: it is no connection that was given up in this move and that the old clinic still has.`,
        );
    }
    if (acceptNotOnUnite.length > 0) {
      const opens = await acceptedNotOnUnite(db, tenantId, acceptNotOnUnite, clock.now());
      for (const id of acceptNotOnUnite)
        console.log(
          opens.includes(id)
            ? `accepted: Location ${id} opens WITHOUT Unite, as a calendar of our own. Visits made in Unite are not seen here, so staff can book over them.`
            : `WARNING: ${id} matches nothing: it is no Location that Unite ran and that is not connected to it now.`,
        );
    }
    const { from, to } = await checkTransition(db, cmd, tenantId, acceptLeftBehind, {
      acceptNotOnUnite,
      now: clock.now(),
    }).catch(async (e: unknown) => {
      if (cmd === 'end_maintenance' && e instanceof TransitionRefused && LIST_IS_RIGHT.includes(e.code))
        await printEntries();
      throw e;
    });
    console.log(`transition: ${from} -> ${to}`);
    // the impact before confirming (PADR-031 recorded change): counts only
    const impact = await previewImpact(db, tenantId, clock, lifecycleImpactPorts);
    console.log(
      `impact: ${impact.remindersDueNext7Days} reminder(s) due in the next 7 days, ${impact.openConversations} open conversation(s), ${impact.queuedSends} queued send(s)`,
    );
    // said in the dry run, when there is still time, and again with the change
    if (cmd === 'end_maintenance' && (await printEntries()) && args.confirm !== true && !acceptEntries)
      console.log('The opening is refused (entries_left_behind) until you add --accept-entries-left-behind.');
    if (args.confirm !== true) {
      console.log('Dry run: nothing changed. Run again with --confirm to make the change.');
    } else {
      // the operator tool only queues the notice; the worker sends it
      const registry = new WorkRegistry();
      registerLifecycleNotices(registry, { clock });
      const input: LifecycleInput = {
        tenantId,
        reason: args.reason as string,
        operator: args.operator as string,
        ticket: args.ticket as string,
        clock,
        registry,
        acceptEntriesLeft: acceptEntries,
        leadFates: fates,
        acceptLeftBehind,
        acceptNotOnUnite,
        // a reminder run that ends at the opening starts the later Setup of its automation (M16-08a2)
        handOn: tool.runtime.workflow.handOn,
      };
      const r =
        cmd === 'suspend'
          ? await suspend(db, input)
          : cmd === 'reactivate'
            ? await reactivate(db, input)
            : cmd === 'extend'
              ? await extendSuspension(db, { ...input, days: Number(args.days) })
              : cmd === 'start_maintenance'
                ? await startMaintenance(db, input)
                : await endMaintenance(db, input);
      console.log(
        `Done: ${r.from} -> ${r.to}.${r.decisionDueOn ? ` Decision due on ${r.decisionDueOn}.` : ''}`,
      );
      // only what the committed transaction wrote: a first try that was undone says nothing here
      for (const line of setupsNotStartedLines(await tool.committedSetupsNotStarted(db, tenantId)))
        console.log(line);
      if (r.remindersPassed && r.remindersPassed.length > 0) {
        console.log(
          `CALL NOW: ${r.remindersPassed.length} reminder(s) whose time passed since they were set up. They are not sent late. Booking id, visit time (UTC), reminder:`,
        );
        for (const p of r.remindersPassed)
          console.log(
            `  ${p.bookingId}  ${p.startsAt.toISOString()}  ${p.workflowId}/${p.stepId}${p.laterSetup ? '  may not apply: a later Setup, check its conditions first' : ''}`,
          );
      }
      if (r.messagesUnread) {
        console.log(
          `CHECK NOW: ${r.messagesUnread.length} WhatsApp message(s) reached the old clinic after the reminders were set up. One may be a STOP, a cancelled visit, or the notice that a message to a patient did not arrive. Look at them there:`,
        );
        for (const id of r.messagesUnread) console.log(`  ${id}`);
      }
      if (!r.notified)
        console.log(
          'The administrators could not be told (see the log line tenant.lifecycle_notice_failed).',
        );
    }
  }
} catch (e) {
  if (e instanceof TransitionRefused) {
    console.error(`Refused (${e.code}).${e.openingBegun ? '' : ' Nothing changed.'}`);
    if (e.openingBegun && e.code !== 'waited_too_long')
      console.error(
        'The first half of the opening is written, so nothing can be loaded, read or set up any more. Remove the cause (the code above), then run the same command again: it finishes the opening. If the clinic is open already, there is nothing left to do.',
      );
    if (e.code === 'waited_too_long')
      console.error(
        e.openingBegun
          ? 'The opening has begun but is not finished: the clinic is still in maintenance, and nothing can be loaded, read or set up any more. Other work of this clinic held it up. Run the same command again: it finishes the opening.'
          : 'Other work of this clinic (a request of its staff, a load) stayed open too long. Run the same command again in a minute. If it happens again and again, ask a developer.',
      );
    if (e.code === 'moved_out')
      console.error(
        'This clinic was moved to another tenant (or its move was cancelled): it can only be offboarded.',
      );
    if (e.code === 'move_unfinished')
      console.error(
        'This tenant is the target of a move whose load has not finished: it holds only a part of the clinic. Run the move again until it says Done, or cancel it.',
      );
    if (e.code === 'entries_left_behind')
      console.error(
        'Nothing brings the entries marked BY HAND above. Copy the list into the ticket and run the same command with --accept-entries-left-behind; they are entered after the opening (runbook restore-tenant.md, "Entries left behind"). This is about website entries and Meta leads. A number or Page the old clinic still has is --accept-left-behind <id>.',
      );
    if (e.code === 'connection_gap_open')
      console.error(
        'The WhatsApp number or Meta Page of the old clinic was released for this tenant. Finish connect-target, look for the messages of that time, then run confirm-gap (npm run ops:move-connections).',
      );
    if (e.code === 'connections_not_released')
      console.error(
        'This tenant is the target of a move, and nobody has run release-connections (npm run ops:move-connections; runbook restore-tenant.md, 2c). Opened now, it could never get the number and the Page of the old clinic. Run it also when the old clinic has none: it records that.',
      );
    if (e.code === 'given_up_still_connected')
      console.error(
        'These were given up for the move, but the old clinic still has them. Once this tenant is open they cannot be released any more: they stay with the old clinic until its offboarding, and nobody reads what arrives there. First run release-connections again (npm run ops:move-connections). If that never works, or the number is on Meta Cloud, add --accept-left-behind <id> for each.',
      );
    if (e.code === 'reminders_not_set_up')
      console.error(
        `The reminders of ${e.ids.length} coming visit(s) are held, listed below. Run set-up-reminders (npm run ops:restore-tenant), also when it was run before: something was loaded or read since. Or cancel the move, if this is one.`,
      );
    if (e.code === 'messages_since_reminders')
      console.error(
        'These WhatsApp messages reached the old clinic after the reminders were set up. One may be a STOP, a cancelled visit, or the notice that a message to a patient did not arrive. Look at them there, then run set-up-reminders again (npm run ops:restore-tenant) and open at once.',
      );
    if (e.code === 'location_not_on_unite')
      console.error(
        'Unite ran these Locations, and they are not connected to it now. Opened like this, staff could book over visits made in Unite. Connect each one (connect-unite), then read-unite and set-up-reminders. Only if the Location has left Unite for good: --accept-not-on-unite <location id> for each.',
      );
    if (e.code === 'erasures_not_copied') {
      const last = await lastMoveInto(db, tenantId);
      console.error(
        'The old clinic erased the people whose record ids are listed below, and this clinic does not know it yet. Opened now, Unite or a lead could make them patients again. Nobody can skip this. Run the same move again; it copies the erasures:\n' +
          `  npm run ops:restore-tenant -- move --from ${last?.source ?? '<old clinic>'} --export ${last?.exportId ?? '<export>'} --to ${tenantId} --operator ${args.operator} --ticket ${args.ticket} --confirm\n` +
          'Then run read-unite and set-up-reminders again, and this command. If the move answers source_erased_during_move, the records of such a person are already here: it prints how to go on.',
      );
    }
    for (const id of e.ids) console.error(`  ${id}`);
    process.exitCode = 2;
  } else throw e;
} finally {
  await db.close();
}
