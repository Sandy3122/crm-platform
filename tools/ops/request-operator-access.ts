// Operator command (M10-02, PADR-023): ask ONE tenant for time-limited, read-only access. Not an HTTP route; run on an
// operations host with the API's database settings. It stores a pending request; the tenant's admin approves or denies
// it in the app (Settings), and approved access ends by itself after the requested minutes.
//
//   node tools/ops/request-operator-access.ts --tenant <tenant uuid> --identity <your operator identity uuid> \
//     --reason <reason code> --ticket <OPS-1234> [--minutes <1..480, default 120>] [--location <code>]
//
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/request-operator-access.ts ...
// Exactly one tenant per run. The reason is a short lower-case code (support_ticket), the ticket a reference like
// OPS-1234 (capitals, a hyphen, digits): never a name, an e-mail address or free text, as the tenant sees both in its
// list and its audit log. More than 480 minutes is refused, and so is an identity that is not a platform operator
// (its issuer must be in CRM_OPERATOR_ISSUERS, or it is an active operator of the console, issuer crm-ops).
// --location (M10-03) is a short lower-case code for where you say you are working from (for example ae or remote_apac).
// It is SELF-DECLARED and NOT VERIFIED: nothing checks it against your real network or place. If the tenant has listed
// allowed locations, a request without one of them is refused and nothing is stored; the tenant sees the label you gave.
import { parseArgs } from 'node:util';
import { Database } from '../../src/platform/db/index.ts';
import { OperatorAccessInputError, requestOperatorAccess } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: node tools/ops/request-operator-access.ts --tenant <tenant uuid> --identity <operator identity uuid> --reason <code> --ticket <OPS-1234> [--minutes <1..480>] [--location <code>]\n' +
  '  --location: where you say you are working from, a short code such as ae; self-declared, not verified';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: {
  tenant?: string;
  identity?: string;
  reason?: string;
  ticket?: string;
  minutes?: string;
  location?: string;
};
try {
  args = parseArgs({
    options: {
      tenant: { type: 'string' },
      identity: { type: 'string' },
      reason: { type: 'string' },
      ticket: { type: 'string' },
      minutes: { type: 'string' },
      // self-declared, not verified (M10-03)
      location: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
if (!args.tenant) fail('--tenant is required (one tenant id)');
if (!args.identity) fail('--identity is required (your operator identity id)');
if (!args.reason) fail('--reason is required (a short code, for example support_ticket)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this, like OPS-1234)');
let minutes: number | undefined;
if (args.minutes !== undefined) {
  if (!/^\d+$/.test(args.minutes)) fail('--minutes must be a whole number of minutes (1 to 480)');
  minutes = Number(args.minutes);
}

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadOpsConfig().db);
const correlationId = uuidv7();
try {
  const { id } = await requestOperatorAccess(db, {
    tenantId: args.tenant,
    identityId: args.identity,
    reasonCode: args.reason,
    ticketCode: args.ticket,
    ...(minutes === undefined ? {} : { requestedMinutes: minutes }),
    ...(args.location === undefined ? {} : { requestedLocation: args.location }),
    correlationId,
  });
  console.log(`Request ${id} stored in tenant ${args.tenant}; it waits for the tenant's admin to decide.`);
  console.log(`Audit row: action operator_access.requested, correlation id ${correlationId}`);
} catch (e) {
  if (e instanceof OperatorAccessInputError) fail(e.message);
  throw e;
} finally {
  await db.close();
}
