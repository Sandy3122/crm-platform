// Operator command (M11-06, PADR-097 point 6): the decision-due list. Every active or suspended tenant whose last bundle
// ended with no later bundle recorded (a missing renewal or payment). Read only: it never changes a tenant's state;
// suspension stays the PADR-031 operator command, a person's decision. (From M11-08 the list also names tenants
// suspended past day 30.) The worker logs the count once a day as `billing.decision_due`.
//
//   npm run ops:decision-due
//
// Prints ids and dates only (tenant id, bundle id, the day it ended). Exit code 0.
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/decision-due.ts
import { listDecisionDue } from '../../src/platform/billing/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadConfig().db);
try {
  const due = await listDecisionDue(db, systemClock);
  if (due.length === 0) console.log('No tenant is decision-due.');
  for (const d of due)
    console.log(`tenant ${d.tenantId}: bundle ${d.bundleId} ended on ${d.endedOn}, no renewal recorded`);
  if (due.length > 0) console.log(`${due.length} tenant(s) decision-due. Nothing was changed.`);
} finally {
  await db.close();
}
