// Operator command (M11-14, PADR-031): offboard a tenant in five steps with the human gate. A person's decision with a
// ticket, never automatic and never a tenant route. Not an HTTP route; run on an operations host with the API's
// database, files, secret store and provider settings. A thin command line over src/platform/tenancy/offboarding.ts.
//
//   npm run ops:offboard-tenant -- status  --tenant <uuid>
//   npm run ops:offboard-tenant -- request --tenant <uuid> --operator <handle> --ticket <ref> [--confirm]
//       step 1: the verified request (refused while a retention hold is open)
//   npm run ops:offboard-tenant -- freeze  --tenant <uuid> --operator <handle> --ticket <ref> [--confirm]
//       step 2: state offboarding, service clients disabled, staff sessions other than the admins' ended
//   npm run ops:offboard-tenant -- export  --tenant <uuid> --admin <membership uuid> --operator <handle> --ticket <ref>
//       [--confirm]   step 3: queues the export for that tenant admin; the worker writes it; the admin downloads it
//       through the API (GET /v1/exports/{id} and its files) and computes the SHA-256 of manifest.json
//   npm run ops:offboard-tenant -- confirm --tenant <uuid> --sha256 <hex> --operator <handle> --ticket <ref> [--confirm]
//       step 4: the admin's confirmation of receipt, with the checksum they sent; starts the 30-day wait
//   npm run ops:offboard-tenant -- delete  --tenant <uuid> --operator <handle> --ticket <ref>
//       [--accept-data-not-in-export <code,code,...>] [--webhook-removed-by-hand <connection id>] [--confirm]
//       step 5: refused before the wait ends, without --accept-data-not-in-export with every code the command lists (the export does not carry everything
//       this deletes; the command lists what is missing; a run that continues a started deletion needs it no more) and without the files helper
//       (files_unavailable) or the secret store (secrets_unavailable, a dry run too).
//       --webhook-removed-by-hand: only for a deletion that stopped at `whatsapp` because the key
//       pair of that one connection is gone; it is refused in every other case (not_by_hand), and recorded; removes the outside
//       connections, files and every tenant row, then leaves the tombstone. Safe to run again after a failure: it continues.
//       On a clinic already deleted it clears the secret store once more (a secret that came in after the last look).
//
//   npm run ops:offboard-tenant -- identities --tenant <uuid> --operator <handle> --ticket <ref> [--confirm]
//       after the deletion (which already does it once): removes the sign-ins of the clinic's people that nothing else
//       uses (M12-09). Run it again when some were busy. A dry run counts them.
//
// Without --confirm it only shows where the tenant stands; nothing is written. Each step is refused until the previous
// one is recorded. Prints codes, ids and counts only. Exit codes: 0 done (or dry run); 2 refused (code only); 1 failed.
// Runbook: docs/runbooks/offboard-tenant.md.

import { parseArgs } from 'node:util';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { offboardingOutsideSteps, webhookRemovedByHand } from '../../src/app/offboarding.ts';
import { filesFromConfig, secretDeploymentRefusal, secretStoreFromConfig } from '../../src/app/stores.ts';
import { registerTenantExport } from '../../src/app/tenant-export.ts';
import { endAutoRenewalNow } from '../../src/platform/billing/index.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { identityRemoverRole } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { readExport } from '../../src/platform/export/core.ts';
import { waitingLine } from '../../src/platform/export/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { listConnections } from '../../src/platform/messaging/index.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  notInConfirmedExport,
  OffboardingRefused,
  offboardingStatus,
  requestOffboarding,
  waitingAtConfirmedExport,
} from '../../src/platform/tenancy/offboarding.ts';
import {
  removeUnusedIdentities,
  type UnusedIdentities,
} from '../../src/platform/tenancy/unused-identities.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { loadOpsConfig } from './ops-config.ts';

const COMMANDS = ['status', 'request', 'freeze', 'export', 'confirm', 'delete', 'identities'] as const;
type Command = (typeof COMMANDS)[number];
const USAGE =
  'usage: node tools/ops/offboard-tenant.ts <status|request|freeze|export|confirm|delete|identities> --tenant <uuid>\n' +
  '       [--operator <handle> --ticket <ref>] [--admin <membership uuid>] [--sha256 <hex>]\n' +
  '       [--accept-data-not-in-export <code,code,...>] [--webhook-removed-by-hand <connection id>] [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let positionals: string[] = [];
let args: {
  tenant?: string;
  operator?: string;
  ticket?: string;
  admin?: string;
  sha256?: string;
  confirm?: boolean;
  'accept-data-not-in-export'?: string;
  'webhook-removed-by-hand'?: string;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      tenant: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      admin: { type: 'string' },
      sha256: { type: 'string' },
      confirm: { type: 'boolean', default: false },
      'accept-data-not-in-export': { type: 'string' },
      'webhook-removed-by-hand': { type: 'string' },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const command = (positionals[0] ?? '') as Command;
if (positionals.length !== 1 || !COMMANDS.includes(command))
  fail(`give exactly one command: ${COMMANDS.join(', ')}`);
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant is required (a uuid)');
if (
  command !== 'status' &&
  (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
)
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');
if (command === 'export' && (!args.admin || !isUuid(args.admin)))
  fail('export: --admin is required (the tenant admin Membership id, a uuid)');
if (command === 'confirm' && (!args.sha256 || !/^[0-9a-fA-F]{64}$/.test(args.sha256)))
  fail('confirm: --sha256 is required (64 hex characters)');

const byHand = args['webhook-removed-by-hand'];
if (byHand !== undefined && (command !== 'delete' || !isUuid(byHand)))
  fail('--webhook-removed-by-hand belongs to delete and takes one connection id (a uuid)');

const accepted = (args['accept-data-not-in-export'] ?? '')
  .split(',')
  .map((c) => c.trim())
  .filter((c) => c !== '');
if (args['accept-data-not-in-export'] !== undefined && (command !== 'delete' || accepted.length === 0))
  fail('--accept-data-not-in-export belongs to delete and names the codes it lists, separated by commas');

/** What the clinic loses for good: deleted, and not in the export it received. */
async function printNotExported(): Promise<void> {
  const missing = await notInConfirmedExport(db, tenantId);
  if (missing.length === 0) return;
  console.log('The export does NOT hold the following, and the deletion removes it for good:');
  for (const c of missing) console.log(`  ${c.code}: ${c.what}`);
  console.log(`  ${waitingLine(await waitingAtConfirmedExport(db, tenantId))}`);
  console.log(
    'If the clinic agreed to lose all of it, name every code above in the delete command: --accept-data-not-in-export <code,code,...>.',
  );
}

/** M12-28: why the export of step 3 waits or must be made again (codes: src/platform/export/kind.ts) */
const EXPORT_CODES: Readonly<Record<string, string>> = {
  work_in_flight:
    'a worker still holds work of this clinic, for example a message; the export looks again every minute (after a worker died: usually about 20 minutes, at most about half an hour; longer: runbook, section 4)',
  changed_meanwhile:
    'work of this clinic ran while the export was written; run this step again for a new one',
};
async function printExport(exportId: string): Promise<void> {
  const e = await db.withTenant(tenantId, (tx) => readExport(tx, exportId));
  if (!e) return;
  const why = e.error_code
    ? ` (${e.error_code}${EXPORT_CODES[e.error_code] ? `: ${EXPORT_CODES[e.error_code]}` : ''})`
    : '';
  console.log(`export: ${e.state}${why}`);
}

const signIns = (r: UnusedIdentities, verb: string): string =>
  `Sign-ins of the clinic's people: ${r.candidates}; ${verb} ${r.removed}, kept for another clinic ${r.otherClinic}, ` +
  `kept because still known in another clinic ${r.memberElsewhere}, busy now ${r.busy}, not an e-mail sign-in ${r.notEmail}.` +
  (r.busy > 0 ? ' Run the identities command again in 15 minutes for those busy now.' : '');

const config = loadOpsConfig();
// only these two commands get the role that removes sign-ins (its own password, M12-09)
const identityRemover = command === 'delete' || command === 'identities' ? identityRemoverRole() : undefined;
if ((command === 'delete' || command === 'identities') && !identityRemover)
  fail(
    'Refused (identity_remover_unavailable): set CRM_DB_IDENTITY_REMOVER_PASSWORD, different from CRM_DB_PASSWORD. Nothing was changed.',
  );
const db = new Database(config.db, { identityRemover });

// M15: the secrets in use must carry this deployment's id (src/app/secret-store-check.ts)
{
  const refusal = await secretDeploymentRefusal(config, db, createLogger({ clock: systemClock }));
  if (refusal) {
    console.error(`Refused (deployment_id_mismatch). ${refusal} Nothing was changed.`);
    await db.close();
    process.exit(2);
  }
}
const clock = systemClock;
const secrets = secretStoreFromConfig(config);
const tenantId = args.tenant as string;
const actor = { tenantId, operator: args.operator ?? '', ticket: args.ticket ?? '', clock };
try {
  const s = await offboardingStatus(db, tenantId);
  if (!s) throw new OffboardingRefused('unknown_tenant');
  console.log(
    `state: ${s.state}; step: ${s.step ?? 'none'}; export: ${s.exportId ?? 'none'}; ` +
      `wait until: ${s.waitUntil ? s.waitUntil.toISOString() : 'none'}${s.movedTo ? `; moved to: ${s.movedTo}` : ''}`,
  );
  if (s.step === 3 && s.exportId) await printExport(s.exportId);
  // before anything else, a dry run too: nobody should plan a deletion this host cannot do
  if (command === 'delete' && !secrets) throw new OffboardingRefused('secrets_unavailable');
  if (command === 'status' || !args.confirm) {
    if (command === 'delete' && s.state === 'offboarding') await printNotExported();
    if (command === 'identities')
      console.log(
        signIns(await removeUnusedIdentities(db, { ...actor, dryRun: true }), 'to remove, at most,'),
      );
    if (command !== 'status') console.log('Dry run: nothing changed. Run again with --confirm.');
  } else if (command === 'request') {
    const r = await requestOffboarding(db, actor);
    console.log(r.repeated ? 'Step 1 was already recorded.' : 'Step 1 recorded: the request.');
  } else if (command === 'freeze') {
    const r = await freezeTenant(db, actor);
    console.log(
      `Step 2 recorded: frozen; service clients disabled ${r.serviceClientsDisabled}, sessions ended ${r.sessionsEnded}.`,
    );
    // M17-13: no automatic renewal charges a business that is leaving; the deletion step tries again if this cannot
    try {
      const n = await endAutoRenewalNow({ db, clock, secrets }, actor.tenantId);
      console.log(`Automatic renewals cancelled at the payment provider: ${n}.`);
    } catch {
      console.log(
        'Automatic renewal could not be cancelled at the payment provider now; the deletion step tries again.',
      );
    }
  } else if (command === 'export') {
    const registry = new WorkRegistry();
    const files = filesFromConfig(config);
    registerTenantExport(registry, { db, clock, files });
    const r = await exportForOffboarding(db, {
      ...actor,
      adminMembershipId: args.admin as string,
      registry,
      permissions: buildPermissionCatalogue(),
      files,
    });
    console.log(`Step 3 recorded: export ${r.exportId}${r.repeated ? ' (already queued)' : ' queued'}.`);
  } else if (command === 'confirm') {
    const r = await confirmReceipt(db, {
      ...actor,
      sha256: args.sha256 as string,
      files: filesFromConfig(config),
    });
    console.log(`Step 4 recorded: receipt confirmed; deletion allowed from ${r.waitUntil.toISOString()}.`);
  } else if (command === 'identities') {
    console.log(signIns(await removeUnusedIdentities(db, actor), 'removed'));
  } else {
    const meta =
      config.meta?.appId !== undefined
        ? { appId: config.meta.appId, graphVersion: config.meta.graphVersion }
        : undefined;
    if (byHand !== undefined) {
      await webhookRemovedByHand({ db, clock, secrets }, { ...actor, connectionId: byHand });
      console.log(`Recorded: the webhook of connection ${byHand} was removed by hand.`);
    }
    const r = await deleteTenant(db, {
      ...actor,
      acceptNotExported: accepted,
      files: filesFromConfig(config),
      secrets,
      outside: offboardingOutsideSteps({
        db,
        clock,
        registry: new WorkRegistry(),
        secrets,
        publicBaseUrl: config.http.publicBaseUrl,
        meta,
      }),
    });
    if (r.alreadyDeleted)
      console.log(`Already deleted. Secrets that came in late, now removed: ${r.secretsWithoutRow}.`);
    else
      console.log(
        `Step 5 done: outside ${JSON.stringify(r.outside)}, files ${r.files}, tables ${r.tables}, rows ${r.rows}, ` +
          `secrets that no row named ${r.secretsWithoutRow}. ` +
          'The tenant is a tombstone.',
      );
    // the clinic is gone whatever happens here: a failure below leaves only sign-ins, and the command to run is named
    console.log('Next: the sign-ins nobody else uses. If this fails, run the identities command.');
    console.log(signIns(await removeUnusedIdentities(db, actor), 'removed'));
  }
} catch (e) {
  // codes only: never a database message, detail or row (they can hold a person's values)
  if (e instanceof OffboardingRefused) {
    console.error(`Refused (${e.code}).`);
    if (e.code === 'outside_failed' && e.system !== undefined)
      console.error(
        `Stopped at: ${e.system}. The deletion is not finished. Fix the cause and run the same command again.`,
      );
    // the ids the runbook asks for (--webhook-removed-by-hand); ids only
    if (e.system === 'whatsapp')
      for (const c of await listConnections(db, actor.tenantId).catch(() => []))
        console.error(`Still connected: ${c.id}`);
    if (e.code === 'late_secrets_left')
      console.error(
        'The clinic is deleted already, but the secret store could not be cleared. Check the store and run delete again.',
      );
    if (e.code === 'secrets_unavailable')
      console.error(
        'This host has no secret store, so nobody could say whether a key of the clinic stays behind. Nothing was changed. See "secrets_unavailable" in docs/runbooks/offboard-tenant.md.',
      );
    if (e.code === 'not_by_hand')
      console.error(
        'Nothing was changed. This is only for a WhatsApp connection of this clinic that still names a webhook and whose keys the secret store no longer has.',
      );
    if (e.code === 'export_incomplete' || e.code === 'not_exported_unknown') await printNotExported();
    if (e.code === 'export_damaged')
      console.error(
        'A file of the export is missing or is not what was written. Nothing was changed. See "export_damaged" in docs/runbooks/offboard-tenant.md.',
      );
    if (e.code === 'waited_too_long')
      console.error(
        'Other work of this clinic stayed open too long. This step was not recorded; what an earlier step did stays. Run the same command again in a minute. If it happens again and again, ask a developer.',
      );
    if (e.code === 'move_cancelled')
      console.error(
        'A cancelled move is half done. Run cancel-move again (ops:restore-tenant), then this command.',
      );
    if (e.code === 'move_unfinished')
      console.error(
        'This clinic was moved, but its new tenant does not hold everything yet, or was never opened. Deleting now could lose the clinic. Finish the move (run it again), then open the new tenant; or cancel the move (cancel-move, ops:restore-tenant).',
      );
    process.exitCode = 2;
  } else {
    console.error(`Failed (${e instanceof Error ? e.constructor.name : 'unknown'}).`);
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
