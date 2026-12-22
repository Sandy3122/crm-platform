// Operator command (M11-02, PADR-097): move one tenant to a plan and set its per-limit overrides. Not an HTTP route;
// run on an operations host with the API's database settings. A thin command line over setTenantPlan
// (src/platform/limits/admin.ts), which makes every check and writes the row and one audit row in one transaction.
//
//   npm run ops:set-plan -- --tenant <uuid> --plan plan2 [--override staff=60 ...] --operator <handle> --ticket <ref>
//       a dry run: checks the plan, the override names and their bounds, and prints the limits it would give; changes nothing
//   ... --confirm
//       writes the tenant's plan row (all overrides are replaced by the ones given) and one audit row in that tenant
//
// Rate limits (partner_api_per_minute, ui_per_minute, search_per_user_per_minute) cannot be overridden (not_overridable):
// they are read from the code before the database. The overrides given REPLACE the tenant's earlier ones; give none to clear them. Handle and ticket are short codes
// (letters, digits, . _ : -), never a name or an e-mail address: they are stored in the tenant's audit log.
// Exit codes: 0 done (or dry run); 2 refused (nothing changed).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/set-plan.ts ...
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { SetPlanRefused, setTenantPlan } from '../../src/platform/limits/admin.ts';

const USAGE =
  'usage: node tools/ops/set-plan.ts --tenant <uuid> --plan <code> [--override <limit>=<integer> ...] --operator <handle> --ticket <ticket ref> [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: {
  tenant?: string;
  plan?: string;
  override?: string[];
  operator?: string;
  ticket?: string;
  confirm?: boolean;
};
try {
  args = parseArgs({
    options: {
      tenant: { type: 'string' },
      plan: { type: 'string' },
      override: { type: 'string', multiple: true, default: [] },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant is required (the tenant id, a uuid)');
if (!args.plan || !CODE.test(args.plan)) fail('--plan is required (a plan code, for example plan2)');
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');
if (!CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket must be short codes (letters, digits, . _ : -)');
const overrides: Record<string, number> = {};
for (const o of args.override ?? []) {
  const m = /^([a-z0-9_]{1,64})=(\d{1,12})$/.exec(o);
  if (!m?.[1] || !m[2]) fail(`--override must be <limit>=<integer>, got "${o}"`);
  if (m[1] in overrides) fail(`--override names ${m[1]} twice`);
  overrides[m[1]] = Number(m[2]);
}

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadConfig().db);
try {
  const r = await setTenantPlan(db, {
    tenantId: args.tenant,
    plan: args.plan,
    overrides,
    actor: { operator: args.operator, ticket: args.ticket },
    confirm: args.confirm === true,
  });
  for (const [name, value] of Object.entries(r.limits)) console.log(`${name}: ${value}`);
  if (r.applied)
    console.log(`Done: tenant ${args.tenant} is on ${r.plan}. Audit row: action tenant.plan_set.`);
  else
    console.log(
      `Dry run: tenant ${args.tenant} would be on ${r.plan} with the limits above. Nothing changed. Run again with --confirm to write.`,
    );
} catch (e) {
  if (e instanceof SetPlanRefused) {
    console.error(`Refused (${e.code}). Nothing changed.`);
    process.exitCode = 2;
  } else throw e;
} finally {
  await db.close();
}
