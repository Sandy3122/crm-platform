// Operator command, break glass (M17-03, orchestrator decision 2026-12-26 under PADR-102 point 12): resets ONE operator's
// authenticator app when nobody can do it from the console, even when that operator is the only owner. Not an HTTP route;
// run on an operations host with the API's database settings and identity keys (the same trust as ops:create-first-owner).
//
//   npm run ops:reset-operator-factor -- --reason <code> --ticket <OPS-1234> [--yes]
//     then the operator's e-mail address as one line on STDIN; never a flag, never printed. Without --yes a DRY RUN: it
//     checks everything, says what it would do and changes nothing.
//
// With --yes, in one transaction: every authenticator of that operator is revoked, every live console session ends
// (factor_reset), and one activity-log row is written (operator.factor_reset_break_glass, with the reason and ticket). The
// next sign-in asks the operator to set up a new app. Runbook: docs/runbooks/second-factor-lost.md (verify who asks first).
// Refused, nothing changed (exit 2): an address that is no operator's and a disabled operator (the same message), a bad
// reason or ticket, no identity keys, an unknown flag, no plain address. Exit 4: FAILED (rolled back).
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { configuredMailer } from '../../src/app/mailer.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { normalizeEmail } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import type { Mailer } from '../../src/platform/mail/index.ts';
import { resetOperatorFactorBreakGlass } from '../../src/platform/ops/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:reset-operator-factor -- --reason <code> --ticket <OPS-1234> [--yes]   (the operator e-mail address on stdin)';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        reason: { type: 'string' },
        ticket: { type: 'string' },
        yes: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    // a fixed message: never echo a stray argument (it could be an address pasted as a flag)
    return fail('unreadable arguments: an unknown flag, a missing value or an extra word');
  }
}
const args = readArgs();
if (!args.reason || !/^[a-z][a-z0-9_]{0,63}$/.test(args.reason))
  fail('--reason is required: a short lower-case code (for example lost_phone)');
if (!args.ticket || !/^[A-Z]{2,10}-[0-9]{1,10}$/.test(args.ticket))
  fail('--ticket is required and must look like OPS-1234');

// the notice goes through the same sender as the API's (PADR-094); a bad mail setting is refused before anything changes
let config: Config;
let mailer: Mailer;
try {
  config = loadOpsConfig();
  mailer = configuredMailer(config);
} catch (e) {
  fail((e as Error).message); // names the setting, never its value
}
const keys = config.identity;
if (!keys)
  fail('CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY are not set: cannot find the operator.');

async function readAddress(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write("The operator's e-mail address: ");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line.trim();
    return '';
  } finally {
    rl.close();
  }
}

let email: string;
try {
  email = normalizeEmail(await readAddress());
} catch {
  fail('no plain e-mail address on stdin. Nothing changed.');
}

function causeCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) return code;
  const name = e instanceof Error ? e.constructor.name : typeof e;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'unknown';
}

const db = new Database(config.db);
const correlationId = uuidv7();
try {
  const r = await resetOperatorFactorBreakGlass(
    db,
    keys,
    { email, reasonCode: args.reason, ticket: args.ticket, correlationId, dryRun: !args.yes },
    systemClock,
  );
  if (r.status === 'refused') {
    console.error('No active or invited operator signs in with that address. Nothing changed. (refused)');
    process.exitCode = 2;
  } else if (r.status === 'would_reset') {
    console.log(
      `Dry run: would revoke ${r.credentialsRevoked} authenticator(s) and end ${r.sessionsEnded} session(s) of operator ${r.operatorId}. Nothing changed. Add --yes to do it.`,
    );
  } else {
    console.log(
      `Operator ${r.operatorId}: revoked ${r.credentialsRevoked} authenticator(s), ended ${r.sessionsEnded} session(s).`,
    );
    console.log(`Activity log: operator.factor_reset_break_glass, correlation id ${correlationId}`);
    console.log('At the next sign-in the operator sets up a new authenticator app.');
    // after the commit: the existing "authenticator reset" notice to the operator's own address (never printed)
    let sent = false;
    if (r.notify) {
      try {
        await mailer.sendSecondFactorChanged({ to: r.notify, change: 'reset_by_operator' });
        sent = true;
      } catch {
        // reported below without the address
      }
    }
    console.log(
      sent
        ? 'Notice e-mailed to the operator.'
        : 'No notice was e-mailed (no sender or no address): tell them on the ticket.',
    );
  }
} catch (e) {
  console.error(`FAILED: nothing was changed (cause ${causeCode(e)}).`);
  process.exitCode = 4;
} finally {
  await db.close();
}
