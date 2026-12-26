// Operator command (M15 re-audit): the secrets of one tenant that no row names, which the worker's daily report counted
// (event secrets.orphans_found, reason_code secret_orphans_found). Runbook: docs/runbooks/deploy-release.md, "Secret orphans".
//
//   npm run ops:secret-orphans -- --tenant <uuid> --operator <handle> --ticket <ref>
//       lists them (a dry run): reference, purpose and the day it was made. Nothing is changed.
//   npm run ops:secret-orphans -- --tenant <uuid> --operator <handle> --ticket <ref> --delete <count>
//       deletes them, with a recovery window of 7 days. <count> is the number the list showed; another number is refused.
//
// Only secrets made 7 days ago or earlier, of a purpose this program makes, of this tenant and this deployment. Refused when the
// database has a reference column this program does not know (an older version: run the newest). Prints references, purposes,
// days and counts only; never a value. Exit codes: 0 done (or listed); 2 refused; 1 failed.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { OrphanRemovalStopped, secretOrphans } from '../../src/app/secret-orphans.ts';
import { secretDeploymentRefusal, secretStoreFromConfig } from '../../src/app/stores.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';

const USAGE =
  'usage: npm run ops:secret-orphans -- --tenant <uuid> --operator <handle> --ticket <ref> [--delete <count>]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REASONS: Record<string, string> = {
  secret_reference_unknown:
    'The database has a column of secret references this version does not know. Run the newest version of this command.',
  store_cannot_list: 'This machine has no secret store that can list its secrets (only the AWS store can).',
  count_mismatch:
    'The number given is not the number of secrets that can be removed now. List again and look.',
};

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let args: { tenant?: string; operator?: string; ticket?: string; delete?: string };
try {
  ({ values: args } = parseArgs({
    options: {
      tenant: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      delete: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  }));
} catch {
  fail('unreadable arguments');
}
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant is required (a uuid)');
if (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');
if (args.delete !== undefined && !/^\d{1,6}$/.test(args.delete))
  fail('--delete takes the number of secrets the list showed');

const config = loadConfig();
const secrets = secretStoreFromConfig(config);
if (!secrets) fail('no secret store is configured on this machine');
const db = new Database(config.db);

// M15: the secrets in use must carry this deployment's id (src/app/secret-store-check.ts)
{
  const refusal = await secretDeploymentRefusal(config, db, createLogger({ clock: systemClock }));
  if (refusal) {
    console.error(`Refused (deployment_id_mismatch). ${refusal} Nothing was changed.`);
    await db.close();
    process.exit(2);
  }
}
try {
  const r = await secretOrphans(
    { db, secrets, clock: systemClock },
    {
      tenantId: args.tenant,
      operator: args.operator,
      ticket: args.ticket,
      correlationId: randomUUID(),
      deleteCount: args.delete === undefined ? undefined : Number(args.delete),
    },
  );
  if (r.outcome === 'refused') {
    console.error(`Refused (${r.reason}). ${REASONS[r.reason] ?? ''}`);
    process.exitCode = 2;
  } else {
    for (const o of r.removable)
      console.log(`  ${o.ref}  ${o.purpose}  made ${o.createdAt.toISOString().slice(0, 10)}`);
    if (r.unknownPurpose > 0)
      console.log(
        `${r.unknownPurpose} more of a purpose this program does not make: left alone, look in AWS.`,
      );
    if (r.keptUnknownDay > 0)
      console.log(
        `${r.keptUnknownDay} kept: this database knows nothing of that day (no audit entry of the business from the secret's making until a day after; a copy restored from an older backup has such holes). Never removed here.`,
      );
    console.log(
      r.outcome === 'listed'
        ? `${r.removable.length} can be removed. To remove them: the same command with --delete ${r.removable.length}`
        : `${r.deleted} removed, with a recovery window of 7 days (RestoreSecret brings one back).`,
    );
  }
} catch (e) {
  if (e instanceof OrphanRemovalStopped) {
    console.error(
      `Stopped half way (${e.code}): ${e.deleted} of ${e.planned} removed, with a recovery window of 7 days. Both numbers are in the audit log. List again before you go on.`,
    );
  } else {
    const code = (e as { code?: unknown }).code;
    console.error(
      `Failed (${e instanceof Error ? e.name : 'unknown'}${typeof code === 'string' && CODE.test(code) ? `, ${code}` : ''}). What was removed, if anything, is in the audit log (secrets.orphans_removed); list again before you go on.`,
    );
  }
  process.exitCode = 1;
} finally {
  await db.close();
}
