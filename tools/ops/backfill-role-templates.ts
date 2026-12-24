// Operator command (M10-10): the backfill of the role templates into tenants that existed before provisioning
// created them (M12-25: "Partner program", the role for a partner's service client, in every older clinic and sandbox).
// Not an HTTP route; run on an operations host with the API's database settings.
//
//   node tools/ops/backfill-role-templates.ts --operator <your handle> --ticket <ticket ref>
//       a dry run: per tenant, which template names would be created and which are already taken; changes nothing
//   node tools/ops/backfill-role-templates.ts --operator <your handle> --ticket <ticket ref> --yes
//       creates the missing templates, one transaction per tenant, and writes one audit row in each tenant that got
//       something (operator, ticket, role codes and counts)
//
// Templates are CREATE ONLY: a role that already has a template's name is not re-shaped (reported as taken; a "Partner
// program" role that holds other permissions than the template is also named as one that differs). The one
// exception is a template's later additions (TEMPLATE_TOP_UPS, M10-20: "Clinic admin" gains roles.assign and
// forms.submit; M10-21: "Doctor" gains break_glass.use, emergency access; M16-07: "Marketing" and "Clinic admin" gain
// tracking.manage): an existing non-system role of that name gains exactly the ones it misses, nothing else. Additions
// come in waves, so a Clinic admin topped up in M10-20 still gains tracking.manage; a role a person changed, or one whose
// added right was switched off by hand, is only reported. The dry run lists them per
// tenant; read it before --yes. Run it only after this build's worker has started once: the worker gives each tenant's
// Tenant admin role the new rights (roles.assign, tracking.manage; M10-12), and until then a Tenant admin cannot give or take away a topped-up
// Clinic admin role (the escalation rule: it must hold everything that role holds). Safe to repeat: a
// second run changes nothing. Tenants are the active and suspended ones (runnableTenantIds); a tenant still being provisioned
// or offboarded is left alone, and one in maintenance is skipped and named (M12-02d). Handle and ticket are short codes (letters, digits, . _ : -), never a name or an e-mail
// address: they are stored in each tenant's audit log.
// Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (some tenants failed: their ids are printed; run the
// same command again, it is safe to repeat).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/backfill-role-templates.ts ...
import { parseArgs } from 'node:util';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { backfillRoleTemplates } from '../../src/platform/policy/index.ts';
import { runnableTenantIds } from '../../src/platform/tenancy/index.ts';

const USAGE =
  'usage: node tools/ops/backfill-role-templates.ts --operator <handle> --ticket <ticket ref> [--yes]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { operator?: string; ticket?: string; yes?: boolean };
try {
  args = parseArgs({
    options: {
      operator: { type: 'string' },
      ticket: { type: 'string' },
      yes: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');
if (!CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket must be short codes (letters, digits, . _ : -)');

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadConfig().db);
const correlationId = uuidv7();
try {
  const tenantIds = await runnableTenantIds(db);
  const results = await backfillRoleTemplates(db, {
    tenantIds,
    operator: args.operator,
    ticket: args.ticket,
    catalogue: buildPermissionCatalogue(),
    correlationId,
    dryRun: !args.yes,
  });
  const verb = args.yes ? 'created' : 'would create';
  for (const r of results) {
    if (r.error || r.skipped) continue;
    console.log(
      `tenant ${r.tenantId}: ${verb} ${r.created.length} (${r.created.join(', ') || 'none'}); name already taken ${r.skippedNameTaken.length} (${r.skippedNameTaken.join(', ') || 'none'})`,
    );
    for (const u of r.toppedUp)
      console.log(
        `tenant ${r.tenantId}: role "${u.name}": ${u.holders} people, ${u.clients} API keys ${args.yes ? 'gained' : 'would gain'} ${u.added.join(', ')}`,
      );
    for (const name of r.differs)
      console.log(
        `tenant ${r.tenantId}: role "${name}" (held by ${r.differsHeldBy[name] ?? 0} people) differs from the template: NOT changed (look at it by hand)`,
      );
  }
  const skipped = results.filter((r) => r.skipped);
  for (const r of skipped)
    console.log(
      `SKIPPED: tenant ${r.tenantId} is in maintenance, so nothing in it may change now. If it opens again, run this command again then.`,
    );
  const failed = results.filter((r) => r.error);
  for (const r of failed) console.error(`NOT DONE: tenant ${r.tenantId} (${r.error})`);
  if (results.some((r) => r.toppedUp.some((u) => u.clients > 0)))
    console.log(
      'Note: the API keys counted above gain these rights too. A key that should not have them gets another role first.',
    );
  if (results.some((r) => r.toppedUp.some((u) => u.added.includes('roles.assign'))))
    console.log(
      'Note: roles.assign makes its holders workspace admins, so a stricter sign-in policy then asks them for a second factor.',
    );
  if (!args.yes) {
    console.log(`Dry run over ${results.length} tenant(s). Nothing changed. Run again with --yes to write.`);
  } else {
    console.log(
      `Done over ${results.length - failed.length - skipped.length} of ${results.length} tenant(s).`,
    );
    console.log(`Audit rows: action access.role_templates_ensured, correlation id ${correlationId}`);
  }
  if (failed.length > 0) {
    console.error(
      'The backfill is INCOMPLETE for the tenants above. Run the same command again; it is safe to repeat.',
    );
    process.exitCode = 3;
  }
} finally {
  await db.close();
}
