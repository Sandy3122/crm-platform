// Operator command (M10-13a, claude/14 section 8 step 10): the supported way to make a new tenant. Not an HTTP route; run
// on an operations host with the API's database settings and identity keys.
//
//   npm run ops:create-tenant -- --operator <your handle> --ticket <OPS-1234> --name <tenant name> --country <AE|IN> \
//     --location <Location name> [--location <Location name> ...] [--time-zone <IANA zone>] [--currency <ISO 4217>] [--plan <code>]
//       then type the first admin's sign-in e-mail address as one line on STDIN (never a flag: argv shows in the
//       process list and the shell history). A DRY RUN: checks everything and says what it would make; changes nothing.
//   ... the same with --yes
//       makes the tenant and its Locations, adds the admin by e-mail (they sign in with the e-mailed code), gives them
//       "Tenant admin", creates the role templates and the starter workflows, and writes one audit row
//       `tenant.provisioned` in the new tenant (your handle, the ticket and ids). Prints ids only.
//   npm run ops:create-tenant -- --operator <handle> --ticket <OPS-1234> --resume <tenant uuid> [--yes]
//       repairs a tenant whose run stopped half way: the same admin steps again (the address on stdin; an existing
//       Membership is reused, an existing role or template is never touched). Makes no second tenant.
//
// M17-07: the operator console's "New business" calls the same function (createBusiness, src/app/provision.ts). --time-zone and
// --currency set every Location's (the country pack's when left out); --plan other than plan1 is set right after
// (setTenantPlan, its own audit row `tenant.plan_set`). The console adds the admin's invite e-mail; this command does not.
// The tenant's sign-in policy is left at its default, e-mail code only (PADR-095): no policy row is written. Handle and
// ticket are short codes (letters, digits, . _ : -), never a name or an e-mail address: they are stored in the audit log.
// The address is never printed, logged or stored in the clear (only as the identity's hash and sealed value).
// --resume is ONLY for a tenant this tool made (a `tenant.provisioned` audit row) whose run stopped before its admin held
// "Tenant admin": refused (exit 2, nothing changed) when the tenant has an active Tenant admin (already_finished), when
// any active staff Membership other than the given address's own exists (tenant_in_use), when the address was removed
// from the tenant or is not staff there (membership_not_active), or for an id not made by this tool (not_resumable). The
// rule is checked again in the transaction that adds the admin, and a Membership that would be reactivated is refused.
// Exit codes: 0 done (or a clean dry run); 2 refused (nothing changed); 3 INCOMPLETE (the tenant exists but a later step
// failed: its id and a short cause code are printed; run again with --resume <tenant id> --yes, it is safe to repeat);
// 4 FAILED before any tenant was made (nothing changed; a short cause code is printed, never a stack or a value).
// Runbook: docs/runbooks/create-tenant.md.
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/create-tenant.ts ...
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import {
  assertResumable,
  createBusiness,
  ProvisioningIncomplete,
  ProvisioningRefused,
  resumeTenantForEmailAdmin,
} from '../../src/app/provision.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { normalizeEmail } from '../../src/platform/identity/index.ts';
import { isUuid, uuidv7 } from '../../src/platform/ids.ts';
import { findPack, isCurrencyCode, isTimeZone } from '../../src/platform/locale/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:create-tenant -- --operator <handle> --ticket <OPS-1234> (--name <tenant name> --country <code> --location <name> [--location <name> ...] [--time-zone <zone>] [--currency <code>] [--plan <code>] | --resume <tenant uuid>) [--yes]   (the admin e-mail address on stdin)';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MAX_NAME = 200;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: {
  operator?: string;
  ticket?: string;
  name?: string;
  country?: string;
  location?: string[];
  'time-zone'?: string;
  currency?: string;
  plan?: string;
  resume?: string;
  yes?: boolean;
};
try {
  args = parseArgs({
    options: {
      operator: { type: 'string' },
      ticket: { type: 'string' },
      name: { type: 'string' },
      country: { type: 'string' },
      location: { type: 'string', multiple: true },
      'time-zone': { type: 'string' },
      currency: { type: 'string' },
      plan: { type: 'string' },
      resume: { type: 'string' },
      yes: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch {
  // a fixed message: never echo a stray argument (it could be an address pasted as a flag)
  fail('unreadable arguments: an unknown flag, a missing value or an extra word');
}
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');
if (!CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket must be short codes (letters, digits, . _ : -)');
const operator = args.operator;
const ticket = args.ticket;

const resume = args.resume;
const name = args.name?.trim() ?? '';
const country = args.country?.trim() ?? '';
const locations = (args.location ?? []).map((l) => l.trim());
if (resume !== undefined) {
  if (!isUuid(resume)) fail('--resume must be one tenant id (a uuid)');
  if (
    args.name !== undefined ||
    args.country !== undefined ||
    args.location !== undefined ||
    args['time-zone'] !== undefined ||
    args.currency !== undefined ||
    args.plan !== undefined
  )
    fail(
      '--resume takes no --name, --country, --location, --time-zone, --currency or --plan (the tenant already has them)',
    );
} else {
  if (!name) fail('--name is required (the tenant name)');
  if (name.length > MAX_NAME) fail(`--name is longer than ${MAX_NAME} characters`);
  if (!country)
    fail('--country is required (a two-letter country code with a country pack, such as AE or IN)');
  if (!COUNTRY.test(country) || !findPack(country))
    fail('--country has no country pack (use a supported two-letter code such as AE or IN)');
  if (locations.length === 0) fail('--location is required at least once (a Location name)');
  if (locations.some((l) => !l || l.length > MAX_NAME))
    fail(`each --location must be a name of 1 to ${MAX_NAME} characters`);
  if (args['time-zone'] !== undefined && !isTimeZone(args['time-zone']))
    fail('--time-zone must be an IANA time zone such as Asia/Dubai');
  if (args.currency !== undefined && !isCurrencyCode(args.currency))
    fail('--currency must be an ISO 4217 code such as AED or INR');
  if (args.plan !== undefined && !CODE.test(args.plan)) fail('--plan must be a plan code such as plan2');
}

// the settings come only from the environment it is given (the API's), never from a local file
let config: Config;
try {
  config = loadOpsConfig();
} catch (e) {
  fail((e as Error).message); // names the setting, never its value
}
const keys = config.identity;
if (!keys)
  fail(
    'CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY are not set: the admin could never sign in. Nothing changed.',
  );

/** the first line of stdin (the admin's address); never echoed by this tool */
async function readAddressLine(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write("The first admin's sign-in e-mail address: ");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line.trim();
    return '';
  } finally {
    rl.close();
  }
}

const raw = await readAddressLine();
if (!raw) fail('no e-mail address on stdin (type it as one line). Nothing changed.');
let adminEmail: string;
try {
  adminEmail = normalizeEmail(raw);
} catch {
  fail('stdin does not hold one plain e-mail address. Nothing changed.');
}

const db = new Database(config.db);
const correlationId = uuidv7();
const by = { operator, ticket, correlationId };

/** a short cause code for an error: a database error code or the error's class name; never its message */
function causeCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) return code;
  const name = e instanceof Error ? e.constructor.name : typeof e;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'unknown';
}

try {
  if (resume !== undefined) {
    await assertResumable(db, keys, { tenantId: resume, adminEmail });
    if (!args.yes) {
      console.log(
        `Dry run: tenant ${resume}: would ensure the admin by e-mail, "Tenant admin", the role templates and the starter workflows. Nothing changed. Run again with --yes to write.`,
      );
    } else {
      const out = await resumeTenantForEmailAdmin(db, keys, { tenantId: resume, adminEmail, by });
      console.log(`tenant ${resume}`);
      console.log(`admin membership ${out.adminMembershipId}`);
      console.log(`Audit row: action tenant.provision_resumed, correlation id ${correlationId}`);
    }
  } else if (!args.yes) {
    console.log(
      `Dry run: would make one tenant (${country}) with ${locations.length} Location(s), the admin by e-mail with "Tenant admin", the role templates and the starter workflows; sign-in policy left at e-mail code. Nothing changed. Run again with --yes to write.`,
    );
  } else {
    const out = await createBusiness(
      db,
      keys,
      {
        name,
        countryCode: country,
        locations,
        timeZone: args['time-zone'],
        currency: args.currency,
        planCode: args.plan,
        adminEmail,
        by,
      },
      systemClock,
    );
    console.log(`tenant ${out.tenantId}`);
    for (const id of out.locationIds) console.log(`location ${id}`);
    console.log(`admin membership ${out.adminMembershipId}`);
    console.log(`Audit row: action tenant.provisioned, correlation id ${correlationId}`);
  }
} catch (e) {
  if (e instanceof ProvisioningRefused) {
    console.error(`${e.message}. Nothing changed. (refused: ${e.code})`);
    process.exitCode = 2;
  } else if (e instanceof ProvisioningIncomplete) {
    console.error(
      `INCOMPLETE: tenant ${e.tenantId} exists but a later step failed (cause ${causeCode(e.cause)}). Run again with --resume ${e.tenantId} --yes; it is safe to repeat.`,
    );
    process.exitCode = 3;
  } else {
    // before any tenant was made (provisionTenant is one transaction) or while only reading: nothing changed
    console.error(
      `FAILED: nothing changed (cause ${causeCode(e)}). Check the database settings and try again.`,
    );
    process.exitCode = 4;
  }
} finally {
  await db.close();
}
