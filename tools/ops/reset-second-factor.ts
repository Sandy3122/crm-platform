// Operator command (M10-04, PADR-091 point 6): recover a person who lost their second factor (a lost or reset phone).
// Not an HTTP route; run on an operations host with the API's database settings, after verifying the person through the
// support ticket (runbook: docs/runbooks/second-factor-lost.md). Your --operator id comes from
// tools/ops/create-operator-identity.ts (run once per operator).
//
//   npm run ops:reset-second-factor -- --tenant <tenant uuid> --operator <your operator identity uuid> \
//     --ticket <OPS-1234> --reason <reason code>
//       then type the person's sign-in e-mail address as one line on STDIN (never a flag: argv shows in the process
//       list and the shell history). It must belong to an ACTIVE staff member of that tenant, or nothing changes.
//   npm run ops:reset-second-factor -- --target <identity uuid of the person> --operator ... --ticket ... --reason ...
//       the same, when you already have the person's identity id. --tenant and --target together are refused.
//
// It revokes EVERY second-factor credential of the person (never deleted), ends their live sessions in every tenant they
// belong to (so they sign in again and enrol a new factor), writes one audit row in each of those tenants (your operator
// id, the ticket and the reason) and e-mails the person a notice when a mail sender is configured.
// Refused, with nothing changed: CRM_OPERATOR_ISSUERS not set (checked first), in production CRM_SMTP_* not set
// (PADR-094), resetting yourself, an operator identity that is not on the operator-issuer allow-list
// (CRM_OPERATOR_ISSUERS), an address with no active staff Membership in the tenant (the address is never printed), a
// ticket that is not like OPS-1234, a reason that is not a short lower-case code, an unknown flag (an --email flag; --identity, which means "you" in the request tool). There is no second approver
// yet (accepted at the current team size, PADR-091 Risks): the runbook asks a second operator to confirm.
// Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (credentials revoked, but some tenants failed: their
// names are printed; run the same command again, it is safe to repeat).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/reset-second-factor.ts ...
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { configuredRecordedMailer } from '../../src/app/mailer.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { staffIdentityByEmail, staffSignInEmails } from '../../src/platform/identity/index.ts';
import { resetSecondFactor, SecondFactorResetRefused } from '../../src/platform/identity/second-factor.ts';
import { isUuid, uuidv7 } from '../../src/platform/ids.ts';
import type { Mailer } from '../../src/platform/mail/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:reset-second-factor -- (--tenant <tenant uuid> | --target <identity uuid>) --operator <operator identity uuid> --ticket <OPS-1234> --reason <code>   (with --tenant: the e-mail address on stdin)';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { target?: string; tenant?: string; operator?: string; ticket?: string; reason?: string };
try {
  args = parseArgs({
    options: {
      target: { type: 'string' },
      tenant: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      reason: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch {
  // a fixed message: never echo a stray argument (it could be an address pasted as a flag)
  fail('unreadable arguments: an unknown flag, a missing value or an extra word');
}
if (args.tenant !== undefined && args.target !== undefined)
  fail('give either --tenant (with the e-mail address on stdin) or --target, not both');
if (args.tenant === undefined && !args.target)
  fail(
    '--tenant is required (the tenant uuid; the e-mail address goes on stdin), or --target <identity uuid>',
  );
if (args.tenant !== undefined && !isUuid(args.tenant)) fail('--tenant must be one tenant id (a uuid)');
if (!args.operator) fail('--operator is required (your operator identity id)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this, like OPS-1234)');
if (!args.reason) fail('--reason is required (a short code, for example lost_device)');

/** the first line of stdin (the person's address); never echoed by this tool */
async function readAddressLine(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write("The person's sign-in e-mail address: ");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line.trim();
    return '';
  } finally {
    rl.close();
  }
}

// the settings come only from the environment it is given (the API's), never from a local file
// PADR-094: the notice goes through the same sender as the API's; a bad setting, or production without CRM_SMTP_*, is
// refused here with exit 2, before anything changes (the messages name the setting, never a value)
let config: Config;
try {
  config = loadOpsConfig();
} catch (e) {
  fail((e as Error).message);
}
const db = new Database(config.db);
// M17-21: the notice is noted in the mail delivery record like every system mail (never the address); flushed before the end
let recorded: { mailer: Mailer; flush: () => Promise<void> };
try {
  recorded = configuredRecordedMailer(config, db, systemClock, () =>
    console.error('The e-mail delivery note could not be written (the notice itself is not affected).'),
  );
} catch (e) {
  await db.close();
  fail((e as Error).message);
}
const mailer = recorded.mailer;
const correlationId = uuidv7();
// with --tenant: the person is named by the address, resolved as the sign-in does, only within that tenant's staff
let targetId = args.target ?? '';
if (args.tenant !== undefined) {
  const email = await readAddressLine();
  if (!email) fail('no e-mail address on stdin (type it as one line)');
  if (!config.identity)
    fail('CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY are not set: cannot look up the address');
  let found: string | null;
  try {
    found = await staffIdentityByEmail(db, config.identity, {
      tenantId: args.tenant,
      email,
      now: systemClock.now(),
    });
  } catch (e) {
    await db.close();
    throw e;
  }
  if (!found) {
    await db.close();
    fail('no active staff member of that tenant signs in with that address: nothing changed');
  }
  targetId = found;
}
try {
  const result = await resetSecondFactor(db, {
    targetIdentityId: targetId,
    operatorIdentityId: args.operator,
    ticketCode: args.ticket,
    reasonCode: args.reason,
    now: systemClock.now(),
    correlationId,
  });
  console.log(
    `Revoked ${result.credentialsRevoked} credential(s); ended sessions in ${result.tenants.length} tenant(s).`,
  );
  console.log(`Audit rows: action second_factor.reset_by_operator, correlation id ${correlationId}`);
  for (const t of result.tenants)
    console.log(`done: tenant ${t.tenantId} (${t.sessionsEnded} session(s) ended)`);
  // a tenant that failed may still hold a live e-mail-only session of the person: never report that as success
  for (const id of result.failedTenantIds) console.error(`NOT DONE: tenant ${id} (its transaction failed)`);
  if (result.failedTenantIds.length > 0) {
    console.error(
      'The reset is INCOMPLETE: the credentials are revoked, but sessions in the tenants above may still be live. Run the same command again; it is safe to repeat.',
    );
    process.exitCode = 3;
  }

  // the notice to the person: their own sign-in address, through the one reviewed reader; never printed
  let sent = false;
  if (config.identity) {
    for (const t of result.tenants) {
      const to = (await staffSignInEmails(db, config.identity, t.tenantId, [t.membershipId])).get(
        t.membershipId,
      );
      if (!to) continue;
      try {
        await mailer.sendSecondFactorChanged({ to, change: 'reset_by_operator' });
        sent = true;
      } catch {
        // reported below without the address
      }
      break;
    }
  }
  console.log(
    sent
      ? 'Notice e-mailed to the person.'
      : 'No notice was e-mailed (no sender or no address): tell them on the ticket.',
  );
} catch (e) {
  if (e instanceof SecondFactorResetRefused) fail(e.message);
  throw e;
} finally {
  await recorded.flush().catch(() => undefined);
  await db.close();
}
