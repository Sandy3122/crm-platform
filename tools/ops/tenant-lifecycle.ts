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
//       end-maintenance of the new tenant of a move also prints the Meta leads that will not come by themselves. It is refused while a
//       number or Page that was given up is still connected in the old clinic, until you name it: --accept-left-behind <id>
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
import { existingInquiries, inquiriesOfLeads } from '../../src/modules/inquiry/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { leadsAtOpening } from '../../src/platform/restore/leads-left.ts';
import {
  acceptedLeftBehind,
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
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { leadLines, openBeforeLine } from './lead-lines.ts';

const USAGE =
  'usage: node tools/ops/tenant-lifecycle.ts (suspend | reactivate | extend --days <n> | start-maintenance | end-maintenance [--accept-left-behind <id> ...]) --tenant <uuid> --reason <code> --operator <handle> --ticket <ref> [--confirm]\n' +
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
  confirm?: boolean;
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
      confirm: { type: 'boolean', default: false },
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
const tenantId = args.tenant as string;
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
    const { from, to } = await checkTransition(db, cmd, tenantId, acceptLeftBehind);
    console.log(`transition: ${from} -> ${to}`);
    // the impact before confirming (PADR-031 recorded change): counts only
    const impact = await previewImpact(db, tenantId, clock, lifecycleImpactPorts);
    console.log(
      `impact: ${impact.remindersDueNext7Days} reminder(s) due in the next 7 days, ${impact.openConversations} open conversation(s), ${impact.queuedSends} queued send(s)`,
    );
    // the target of a move, opened for the first time: what its first lead sweep will not bring (M12-02e). Said in the dry run,
    // when there is still time, and again with the change; it never stops the opening
    if (cmd === 'end_maintenance') {
      const left = await leadsAtOpening(
        { db, leads: { inquiriesOfLeads, existingInquiries } },
        tenantId,
        clock.now(),
      );
      for (const p of left?.pages ?? []) {
        console.log(`page ${p.id} of the old clinic:`);
        for (const line of leadLines(p.leads)) console.log(`  ${line}`);
      }
      if (left?.until) console.log(openBeforeLine(left.until, clock.now()));
    }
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
        acceptLeftBehind,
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
      if (!r.notified)
        console.log(
          'The administrators could not be told (see the log line tenant.lifecycle_notice_failed).',
        );
    }
  }
} catch (e) {
  if (e instanceof TransitionRefused) {
    console.error(`Refused (${e.code}). Nothing changed.`);
    if (e.code === 'moved_out')
      console.error(
        'This clinic was moved to another tenant (or its move was cancelled): it can only be offboarded.',
      );
    if (e.code === 'move_unfinished')
      console.error(
        'This tenant is the target of a move whose load has not finished: it holds only a part of the clinic. Run the move again until it says Done, or cancel it.',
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
    for (const id of e.ids) console.error(`  ${id}`);
    process.exitCode = 2;
  } else throw e;
} finally {
  await db.close();
}
