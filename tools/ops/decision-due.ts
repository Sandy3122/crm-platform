// Operator command (M11-06, PADR-097 point 6): the decision-due list. Every active or suspended tenant whose last bundle
// ended with no later bundle recorded (a missing renewal or payment), and (M11-08, PADR-031) every suspended tenant whose
// decision day (suspension + 30 days, moved by an extension) has come. Read only: it never changes a tenant's state;
// suspend, reactivate, extend and offboard stay the operator's decisions (`npm run ops:tenant-lifecycle`). The worker
// logs the count once a day as `billing.decision_due`.
//
//   npm run ops:decision-due
//
// Prints ids and dates only (tenant id, bundle id, the day it ended, the decision day). Exit code 0.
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
  for (const d of due) {
    if (d.bundleId)
      console.log(`tenant ${d.tenantId}: bundle ${d.bundleId} ended on ${d.endedOn}, no renewal recorded`);
    if (d.decisionDueOn)
      console.log(
        `tenant ${d.tenantId}: suspended, decision due on ${d.decisionDueOn} (reactivate, extend or offboard)`,
      );
  }
  if (due.length > 0) console.log(`${due.length} tenant(s) decision-due. Nothing was changed.`);
} finally {
  await db.close();
}
