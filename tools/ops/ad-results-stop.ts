// Operator command (M16-12a part 2b): the emergency stop of sending lead results to one ad platform. Not an HTTP route; run on an
// operations host with the worker's database settings. Calls no platform.
//
//   node tools/ops/ad-results-stop.ts --platform <meta|google> --reason <incident|platform_request|abuse|other> --operator <code>
//       a dry run: per business, whether it has a setting for the platform and how many results are open; changes nothing
//   ... --yes                  stops the platform in every business (a marker in the pace column, about 100 years ahead)
//   ... --tenant <id> --yes    stops it in one business only (a marker about 200 years ahead)
//   ... --resume               clears the platform-wide marker (with --tenant: that business's own marker) and wakes the senders
//
// Use it TOGETHER with the config value CRM_AD_RESULTS_STOPPED (runbook): the value covers every business of a process from its
// start, also one that saves its setting for the first time after this command; this command stops the processes not yet
// restarted at once. A business in maintenance is stopped too. A request already in the air finishes and is recorded. One audit row
// per business that changed (`ad_result.ops_stopped` / `ad_result.ops_resumed`), codes only, with the operator's short code
// (`--operator`, always required: letters, digits and _ . : -, at most 64; never a name or an e-mail address). Safe to repeat.
// Exit codes: 0 done; 2 refused (nothing changed); 3 INCOMPLETE (some businesses failed: their ids are printed; run it again).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/ad-results-stop.ts ...
import { parseArgs } from 'node:util';
import {
  AD_RESULT_STOP_REASONS,
  type AdResultStopReason,
  type AdResultStopScope,
  adResultSendKind,
  adResultStopTarget,
  isAdResultOperatorCode,
  resumeAdResults,
  stopAdResults,
} from '../../src/modules/adresult/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid, uuidv7 } from '../../src/platform/ids.ts';
import { runnableTenantIds } from '../../src/platform/tenancy/index.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';

const USAGE =
  'usage: node tools/ops/ad-results-stop.ts --platform <meta|google> --reason <incident|platform_request|abuse|other> --operator <code> [--tenant <id>] [--yes | --resume]';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: {
  platform?: string;
  reason?: string;
  operator?: string;
  tenant?: string;
  yes?: boolean;
  resume?: boolean;
};
try {
  args = parseArgs({
    options: {
      platform: { type: 'string' },
      reason: { type: 'string' },
      operator: { type: 'string' },
      tenant: { type: 'string' },
      yes: { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }).values;
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const platform: 'meta' | 'google' =
  args.platform === 'meta' || args.platform === 'google'
    ? args.platform
    : fail('--platform must be meta or google');
const reason = args.reason as AdResultStopReason;
if (!(AD_RESULT_STOP_REASONS as readonly string[]).includes(reason ?? ''))
  fail(`--reason must be one of: ${AD_RESULT_STOP_REASONS.join(', ')}`);
const operator: string =
  args.operator === undefined
    ? fail('--operator is required: your short operator code (no name, no e-mail address)')
    : args.operator.includes('@')
      ? fail('--operator must be a short code, not an e-mail address')
      : isAdResultOperatorCode(args.operator)
        ? args.operator
        : fail('--operator must be 1 to 64 letters, digits or _ . : -');
if (args.tenant !== undefined && !isUuid(args.tenant)) fail('--tenant must be a business id');
if (args.yes && args.resume) fail('--yes and --resume cannot go together');
const scope: AdResultStopScope = args.tenant ? 'business' : 'platform';

// the database settings come only from the environment it is given (the worker's), never from a local file
const db = new Database(loadConfig().db);
const clock = systemClock;
const correlationId = uuidv7();
// the send kind is only queued here (a wake after a resume); no sender is made
const registry = new WorkRegistry();
registry.register(adResultSendKind({ clock, registry: () => registry }));
try {
  const all = await runnableTenantIds(db);
  const tenantIds = args.tenant ? all.filter((id) => id === args.tenant) : all;
  if (args.tenant && tenantIds.length === 0) fail('no such business (or it is not active or suspended)');
  const failed: string[] = [];
  let changed = 0;
  for (const tenantId of tenantIds) {
    try {
      const done = await db.withTenant(tenantId, async (tx) => {
        const target = await adResultStopTarget(tx, platform);
        if (!target.hasSetting) return null;
        if (!args.yes && !args.resume) {
          console.log(
            `business ${tenantId}: ${platform} has a setting, ${target.open} result(s) open: would be stopped`,
          );
          return null;
        }
        const o = { platform, scope, reason, operator, correlationId };
        return args.resume ? resumeAdResults(tx, registry, clock, o) : stopAdResults(tx, clock.now(), o);
      });
      if (done === true) {
        changed++;
        console.log(`business ${tenantId}: ${platform} ${args.resume ? 'resumed' : 'stopped'} (${scope})`);
      } else if (done === false) console.log(`business ${tenantId}: nothing to change`);
    } catch (e) {
      failed.push(tenantId);
      console.error(`NOT DONE: business ${tenantId} (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  if (!args.yes && !args.resume)
    console.log(
      `Dry run over ${tenantIds.length} business(es). Nothing changed. Run again with --yes to stop.`,
    );
  else
    console.log(
      `Done: ${changed} business(es) ${args.resume ? 'resumed' : 'stopped'}. Audit rows: ad_result.ops_${args.resume ? 'resumed' : 'stopped'}, correlation id ${correlationId}`,
    );
  if (failed.length > 0) {
    console.error('INCOMPLETE for the businesses above. Run the same command again; it is safe to repeat.');
    process.exitCode = 3;
  }
} finally {
  await db.close();
}
