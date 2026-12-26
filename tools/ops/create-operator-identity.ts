// Operator command (M10-14, PADR-023/091): create YOUR platform operator identity once, for the configured operator
// issuer, so you can run tools/ops/reset-second-factor.ts (runbook: docs/runbooks/second-factor-lost.md). Not an HTTP
// route; run on an operations host with the API's database settings and CRM_OPERATOR_ISSUERS.
//
//   npm run ops:create-operator-identity -- --issuer <https issuer from CRM_OPERATOR_ISSUERS> --handle <ops-01> \
//     --ticket <OPS-1234> --reason <reason code>
//
// It stores one identity (issuer + handle) and prints its id, issuer, handle and created_at: paste that output into the
// ticket (it is the record of the creation). It creates no Membership and touches no tenant. Running it again is safe:
// it prints the same id and "already existed", and changes nothing.
// Refused, with nothing stored: CRM_OPERATOR_ISSUERS unset or malformed, an issuer that is not on that list (so never the
// e-mail sign-in issuer), a handle that is not a lower-case code of 2-32 characters or a uuid (an e-mail address, a
// space or capitals; a lower-case name would pass: avoid it, use a code like ops-01), a ticket that is not like
// OPS-1234, a reason that is not a short lower-case code, an unknown flag.
// Exit codes: 0 done (created or already existed); 2 refused (nothing stored).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/create-operator-identity.ts ...
import { parseArgs } from 'node:util';
import { operatorIssuers } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { createOperatorIdentity, OperatorIdentityRefused } from '../../src/platform/identity/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const USAGE =
  'usage: npm run ops:create-operator-identity -- --issuer <https issuer> --handle <ops-01> --ticket <OPS-1234> --reason <code>';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { issuer?: string; handle?: string; ticket?: string; reason?: string };
try {
  args = parseArgs({
    options: {
      issuer: { type: 'string' },
      handle: { type: 'string' },
      ticket: { type: 'string' },
      reason: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch {
  // a fixed message: never echo a stray argument
  fail('unreadable arguments: an unknown flag, a missing value or an extra word');
}
if (!args.issuer) fail('--issuer is required (one of the https issuers in CRM_OPERATOR_ISSUERS)');
if (args.handle === undefined)
  fail('--handle is required (your operator handle, like ops-01, never your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this, like OPS-1234)');
if (!args.reason) fail('--reason is required (a short code, for example second_factor_lost)');

// the settings come only from the environment it is given (the API's), never from a local file
let issuers: string[];
try {
  issuers = operatorIssuers();
} catch (e) {
  fail(e instanceof Error ? e.message : 'CRM_OPERATOR_ISSUERS is malformed');
}
const db = new Database(loadOpsConfig().db);
try {
  const made = await createOperatorIdentity(db, {
    issuer: args.issuer,
    handle: args.handle,
    ticketCode: args.ticket,
    reasonCode: args.reason,
    issuers,
  });
  console.log(made.created ? 'Operator identity created.' : 'Operator identity already existed (unchanged).');
  console.log(`id: ${made.id}`);
  console.log(`issuer: ${made.issuer}`);
  console.log(`handle: ${made.handle}`);
  console.log(`created_at: ${made.createdAt.toISOString()}`);
  console.log('Paste these lines into the ticket. Use the id as --operator for reset-second-factor.');
} catch (e) {
  if (e instanceof OperatorIdentityRefused) fail(e.message);
  throw e;
} finally {
  await db.close();
}
