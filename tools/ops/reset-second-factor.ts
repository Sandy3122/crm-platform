// Operator command (M10-04, PADR-091 point 6): recover a person who lost their second factor (a lost or reset phone).
// Not an HTTP route; run on an operations host with the API's database settings, after verifying the person through the
// support ticket (runbook "second factor lost").
//
//   node tools/ops/reset-second-factor.ts --target <identity uuid of the person> --operator <your operator identity uuid> \
//     --ticket <OPS-1234> --reason <reason code>
//
// It revokes EVERY second-factor credential of the target (never deleted), ends the target's live sessions in every
// tenant they belong to (so they sign in again and enrol a new factor), writes one audit row in each of those tenants
// (your operator id, the ticket and the reason) and e-mails the target a notice when a mail sender is configured.
// Refused, with nothing changed: resetting yourself, an operator identity that is not on the operator-issuer allow-list
// (CRM_OPERATOR_ISSUERS), a ticket that is not like OPS-1234, a reason that is not a short lower-case code, an unknown
// flag (the person to reset is --target, never --identity: that flag means "you" in the request tool). There is no second
// approver yet (accepted at the current team size, PADR-091 Risks).
// Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (credentials revoked, but some tenants failed: their
// names are printed; run the same command again, it is safe to repeat).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/reset-second-factor.ts ...
import { parseArgs } from 'node:util';
import { createDevFileMailer } from '../../src/app/dev-mail.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { staffSignInEmails } from '../../src/platform/identity/index.ts';
import { resetSecondFactor, SecondFactorResetRefused } from '../../src/platform/identity/second-factor.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { unconfiguredMailer } from '../../src/platform/mail/index.ts';

const USAGE =
  'usage: node tools/ops/reset-second-factor.ts --target <identity uuid> --operator <operator identity uuid> --ticket <OPS-1234> --reason <code>';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { target?: string; operator?: string; ticket?: string; reason?: string };
try {
  args = parseArgs({
    options: {
      target: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      reason: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
if (!args.target) fail('--target is required (the identity id of the person to reset)');
if (!args.operator) fail('--operator is required (your operator identity id)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this, like OPS-1234)');
if (!args.reason) fail('--reason is required (a short code, for example lost_device)');

// the settings come only from the environment it is given (the API's), never from a local file
const config = loadConfig();
const db = new Database(config.db);
const correlationId = uuidv7();
try {
  const result = await resetSecondFactor(db, {
    targetIdentityId: args.target,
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
    const mailer = config.devMailFile ? createDevFileMailer(config.devMailFile) : unconfiguredMailer;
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
  await db.close();
}
