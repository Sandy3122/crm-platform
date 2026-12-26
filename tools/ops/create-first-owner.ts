// Operator command (M17-02, PADR-102): makes the FIRST owner of the operator console, once. Not an HTTP route; run on an
// operations host with the API's database settings and identity keys. Every later operator is invited from the panel
// (Our team) by an owner.
//
//   npm run ops:create-first-owner -- [--ticket <OPS-1234>] [--yes]
//     then the owner's e-mail address as one line on STDIN; never a flag, so it stays out of the shell history and the
//     process list. Without --yes a DRY RUN: it checks everything, says what it would do and changes nothing.
//     (For automation only, CRM_FIRST_OWNER_EMAIL is read instead of stdin and removed from the environment at once.)
//
// Refused, with nothing stored (exit 2): an owner already exists (active or disabled), the address already belongs to an
// operator, a ticket that is not like OPS-1234, no identity keys, an unknown flag, no plain address. The address is never
// printed or logged: the output names the new operator by its id only. The first sign-in (M17-03) asks the owner to set up
// an authenticator app.
// Exit codes: 0 done or a clean dry run; 2 refused; 4 FAILED (nothing was made: the transaction rolled back).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/create-first-owner.ts
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { normalizeEmail } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createFirstOwner, FirstOwnerRefused, firstOwnerState } from '../../src/platform/ops/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:create-first-owner -- [--ticket <OPS-1234>] [--yes]   (the owner e-mail address on stdin)';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function readArgs() {
  try {
    return parseArgs({
      options: { ticket: { type: 'string' }, yes: { type: 'boolean', default: false } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    // a fixed message: never echo a stray argument (it could be an address pasted as a flag)
    return fail('unreadable arguments: an unknown flag, a missing value or an extra word');
  }
}
const args = readArgs();
if (args.ticket !== undefined && !/^[A-Z]{2,10}-[0-9]{1,10}$/.test(args.ticket))
  fail('--ticket must look like OPS-1234');

let config: Config;
try {
  config = loadOpsConfig();
} catch (e) {
  fail((e as Error).message); // names the setting, never its value
}
const keys = config.identity;
if (!keys)
  fail(
    'CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY are not set: the owner could never sign in. Nothing changed.',
  );

/** the address: CRM_FIRST_OWNER_EMAIL when set, else the first line of stdin; never echoed by this tool */
async function readAddress(): Promise<string> {
  const fromEnv = process.env.CRM_FIRST_OWNER_EMAIL;
  // read once and forget: nothing later in this process (or a child) can see it
  delete process.env.CRM_FIRST_OWNER_EMAIL;
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv.trim();
  if (process.stdin.isTTY) process.stderr.write("The first owner's e-mail address: ");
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

/** a short cause code for an error: a database error code or the error's class name; never its message */
function causeCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) return code;
  const name = e instanceof Error ? e.constructor.name : typeof e;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'unknown';
}

const db = new Database(config.db);
try {
  if (!args.yes) {
    const state = await firstOwnerState(db);
    if (state === 'owner_exists') throw new FirstOwnerRefused('owner_exists');
    console.log(
      'Dry run: would make the first owner of the operator console. Nothing changed. Add --yes to make it.',
    );
  } else {
    const correlationId = uuidv7();
    const made = await createFirstOwner(
      db,
      keys,
      { email, ...(args.ticket ? { ticket: args.ticket } : {}), correlationId },
      systemClock,
    );
    console.log('First owner made.');
    console.log(`operator: ${made.operatorId}`);
    console.log(`correlation id: ${correlationId}`);
    console.log('At the first sign-in the owner sets up an authenticator app.');
  }
} catch (e) {
  if (e instanceof FirstOwnerRefused) {
    console.error(`${e.message}. Nothing changed. (refused: ${e.code})`);
    process.exitCode = 2;
  } else {
    console.error(
      `FAILED: no owner was made (cause ${causeCode(e)}). Check the database settings and try again.`,
    );
    process.exitCode = 4;
  }
} finally {
  await db.close();
}
