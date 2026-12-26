// Operator command (M12-19): makes the sandbox tenant of one partner. Not an HTTP route; run on an operations host with the
// API's database settings and identity keys. Runbook: docs/runbooks/partner-sandbox.md (read it first: no sandbox before
// every old copy of the application is gone, and the partner confirms "made-up data only").
//
//   npm run ops:create-sandbox -- --operator <your handle> --ticket <OPS-1234> --partner <code> [--number <1-999>] \
//     --country <AE|IN> [--yes]
//       then the partner's sign-in e-mail address as one line on STDIN (never a flag). Without --yes a DRY RUN: it checks
//       everything, says what it would do and changes nothing. The number is 1 unless given; a reset takes the next one.
//
// Safe to repeat, also twice at once: the tenant id follows from the partner and the number. A repeat does only what is
// missing; a finished sandbox is left alone (exit 0). It must give the same address and ticket (other_address, other_ticket). A clinic is never touched. The partner's code (a-z, 0-9, -), handle and
// ticket are short codes, never a person's name or an address. The address is never printed or logged.
// Exit codes: 0 done, already there, or a clean dry run; 2 refused; 3 INCOMPLETE (run the same command again); 4 FAILED before
// a tenant was made.
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ProvisioningIncomplete, ProvisioningRefused } from '../../src/app/provision.ts';
import { createSandbox, sandboxState } from '../../src/app/sandbox.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { normalizeEmail } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { isPartnerCode, sandboxTenantId } from '../../src/platform/tenancy/sandbox-id.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:create-sandbox -- --operator <handle> --ticket <OPS-1234> --partner <code> [--number <1-999>] --country <AE|IN> [--yes]   (the partner e-mail address on stdin)';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        operator: { type: 'string' },
        ticket: { type: 'string' },
        partner: { type: 'string' },
        number: { type: 'string', default: '1' },
        country: { type: 'string' },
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
const { operator, ticket, partner, country } = args;
if (!operator || !ticket || !CODE.test(operator) || !CODE.test(ticket))
  fail('--operator and --ticket are required short codes (letters, digits, . _ : -)');
if (!partner || !isPartnerCode(partner))
  fail('--partner is required: a short code of 3 to 32 characters (a-z, 0-9, -), not a person or an address');
if (!/^[1-9][0-9]{0,2}$/.test(args.number)) fail('--number must be 1 to 999');
if (country !== 'AE' && country !== 'IN') fail('--country is required: AE or IN');
const number = Number(args.number);

let config: Config;
try {
  config = loadOpsConfig();
} catch (e) {
  fail((e as Error).message); // names the setting, never its value
}
const keys = config.identity;
if (!keys)
  fail(
    'CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY are not set: the partner could never sign in. Nothing changed.',
  );

/** the first line of stdin (the partner's address); never echoed by this tool */
async function readAddressLine(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write("The partner's sign-in e-mail address: ");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line.trim();
    return '';
  } finally {
    rl.close();
  }
}

let adminEmail: string;
try {
  adminEmail = normalizeEmail(await readAddressLine());
} catch {
  fail('stdin does not hold one plain e-mail address. Nothing changed.');
}

/** a short cause code for an error: a database error code or the error's class name; never its message */
function causeCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) return code;
  const name = e instanceof Error ? e.constructor.name : typeof e;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'unknown';
}

const db = new Database(config.db);
const correlationId = uuidv7();
const tenantId = sandboxTenantId(partner, number);
const by = { operator, ticket, correlationId };
try {
  if (!args.yes) {
    const what = {
      none: 'would make it, with its admin and the made-up records',
      unfinished: 'is there but not finished: would do what is missing',
      finished: 'is there and finished: nothing to do',
    }[await sandboxState(db, keys, tenantId, { adminEmail, by })];
    console.log(`Dry run: sandbox ${partner} ${number}, tenant ${tenantId}: ${what}. Nothing changed.`);
  } else {
    const out = await createSandbox(db, keys, { partner, number, country, adminEmail, by }, systemClock);
    console.log(`sandbox tenant ${out.tenantId}`);
    console.log(
      out.made ? `Done. Correlation id ${correlationId}` : 'It was already finished. Nothing changed.',
    );
  }
} catch (e) {
  if (e instanceof ProvisioningRefused) {
    console.error(`${e.message}. (refused: ${e.code}, tenant ${tenantId})`);
    process.exitCode = 2;
  } else if (e instanceof ProvisioningIncomplete) {
    console.error(
      `INCOMPLETE: sandbox tenant ${e.tenantId} exists but a later step failed (cause ${causeCode(e.cause)}). Run the same command again; it is safe to repeat.`,
    );
    process.exitCode = 3;
  } else {
    console.error(
      `FAILED: no sandbox was made (cause ${causeCode(e)}). Check the database settings and try again.`,
    );
    process.exitCode = 4;
  }
} finally {
  await db.close();
}
