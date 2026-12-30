// Operator command (M12-02e; PADR-021, 031, 048, 081): the outside connections of a clinic that was moved to a new tenant
// (npm run ops:restore-tenant -- move ...). Five steps, each a person's decision with a ticket, in this order:
//
//   npm run ops:move-connections -- connect-unite --from <uuid> --to <uuid> --operator <handle> --ticket <ref> [--keys] [--new-keys] [--confirm]
//       makes the old clinic's Unite connections in the new tenant and binds the same Locations. Unite is never called: the
//       keys are stored, NOT checked. --new-keys replaces keys stored before. With the SAME clinic as --from and --to: after a
//       restore in place that lost a Unite connection, makes it again under its old id, from the export that was restored
//   npm run ops:move-connections -- prepare-keys --from ... --to ... [--keys] [--confirm]
//       stores the new tenant's WhatsApp keys and Page tokens and checks them. The old clinic keeps its number and its Page
//   npm run ops:move-connections -- release-connections --from ... --to ... [--give-up <id> ...] [--side target] [--confirm]
//       takes the numbers and Pages from the old clinic. THE GAP STARTS: nobody receives what patients write until the next
//       step is done. Refused while the new tenant's keys do not work. --give-up <id>: take this one from the old clinic and
//       connect it NOWHERE; no keys are needed for it. --side target: after a CANCELLED move only, frees what the new tenant
//       holds, so the old clinic can connect it again. Run this step also when the old clinic has no number and no Page: it
//       records that, and without a record the new tenant cannot be opened
//   npm run ops:move-connections -- connect-target --from ... --to ... [--leave <id> ...] [--confirm]
//       --leave <id>: this released one is not connected here. Connects the others in the new tenant, sets the purposes of the WhatsApp templates from the export of the move, and marks the
//       Meta leads that are already there
//   npm run ops:move-connections -- confirm-gap --from ... --to ... [--confirm]
//       says that somebody looked for the messages of the gap. The new tenant cannot be opened before, unless everything was given up
//
// Without --confirm every step is a dry run: it checks and prints, and writes nothing.
// --keys reads ONE JSON document from standard input (a file or a pipe; a terminal is refused, it would show the keys):
//   prepare-keys   {"whatsapp":[{"id":"<connection id>","apiKey":"...","apiSecret":"..."}],"pages":[{"id":"<id>","token":"..."}]}
//   connect-unite  {"unite":[{"id":"<connection id>","app_id":"...","app_key":"...","initial_token":"..."}]}
// The ids are those of the OLD clinic's connections; every step prints them. Keys are never printed or logged.
// Prints ids, counts, codes, times and template names only. Runbook: docs/runbooks/restore-tenant.md, section 2c.
// Exit codes: 0 done (or dry run); 2 refused; 3 not complete, run it again; 1 failed.

import { parseArgs } from 'node:util';
import { connectUnite, moveConnectionDeps, type UniteKeys } from '../../src/app/restore-connections.ts';
import { filesFromConfig, secretDeploymentRefusal, secretStoreFromConfig } from '../../src/app/stores.ts';
import { systemClock } from '../../src/platform/clock/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { confirmGap, connectTarget } from '../../src/platform/restore/connect-target.ts';
import { RestoreRefused } from '../../src/platform/restore/index.ts';
import {
  ConnectionMoveRefused,
  connectionIds,
  type MoveKeys,
  prepareKeys,
  releaseConnections,
} from '../../src/platform/restore/release-connections.ts';
import { OutsideRefused } from '../../src/platform/tenancy/outside.ts';
import { leadLines, openBeforeLine } from './lead-lines.ts';
import { loadOpsConfig } from './ops-config.ts';

const STEPS = ['connect-unite', 'prepare-keys', 'release-connections', 'connect-target', 'confirm-gap'];
const USAGE = STEPS.map(
  (s, n) =>
    `${n === 0 ? 'usage:' : '      '} npm run ops:move-connections -- ${s} --from <uuid> --to <uuid> --operator <handle> --ticket <ref>` +
    `${n === 0 ? ' [--keys] [--new-keys]' : n === 1 ? ' [--keys]' : n === 2 ? ' [--give-up <id> ...] [--side target]' : n === 3 ? ' [--leave <id> ...]' : ''} [--confirm]`,
).join('\n');
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let positionals: string[] = [];
let args: {
  from?: string;
  to?: string;
  operator?: string;
  ticket?: string;
  side?: string;
  leave?: string[];
  'give-up'?: string[];
  keys?: boolean;
  'new-keys'?: boolean;
  confirm?: boolean;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      side: { type: 'string' },
      leave: { type: 'string', multiple: true },
      'give-up': { type: 'string', multiple: true },
      keys: { type: 'boolean', default: false },
      'new-keys': { type: 'boolean', default: false },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch {
  // not the parser's own words: a key typed on the command line by mistake would be repeated in them
  fail('unreadable arguments');
}
const step = positionals[0] ?? '';
if (positionals.length !== 1 || !STEPS.includes(step)) fail(`give exactly one step: ${STEPS.join(', ')}`);
if (!args.from || !isUuid(args.from) || !args.to || !isUuid(args.to))
  fail('--from (the old clinic) and --to (the new tenant) are required (uuids)');
if (!args.operator || !args.ticket || !CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket are required: short codes (letters, digits, . _ : -)');
if ((args.keys || args['new-keys']) && !['connect-unite', 'prepare-keys'].includes(step))
  fail('--keys belongs to connect-unite and prepare-keys');
if (args['new-keys'] && (step !== 'connect-unite' || !args.keys))
  fail('--new-keys: connect-unite with --keys');
if (args.side !== undefined && (step !== 'release-connections' || !['source', 'target'].includes(args.side)))
  fail('--side is source or target, for release-connections only');
if (args.leave && step !== 'connect-target')
  fail('--leave belongs to connect-target; for release-connections it is --give-up');
if (args['give-up'] && (step !== 'release-connections' || args.side === 'target'))
  fail('--give-up belongs to release-connections (old clinic)');
const leave = connectionIds(args.leave ?? []) ?? fail('--leave takes connection ids (uuids)');
const giveUp = connectionIds(args['give-up'] ?? []) ?? fail('--give-up takes connection ids (uuids)');

// ---- keys -------------------------------------------------------------------------------------------------------------------

const MAX_INPUT = 64 * 1024;
async function readInput(): Promise<unknown> {
  if (process.stdin.isTTY)
    fail('--keys reads from a pipe or a file, not from a terminal: a terminal shows what you type');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += (c as Buffer).length;
    if (size > MAX_INPUT) fail('standard input: too long');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // never the parser's own message: it quotes the text it could not read
    fail('standard input is not one JSON document');
  }
}
/** `list` as objects that hold exactly these fields; a message names the field, never what was in it */
function entries(input: unknown, list: string, required: Record<string, number>, optional = {}) {
  const v = (input as Record<string, unknown> | null)?.[list];
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`standard input: "${list}" is not a list`);
  const fields: Record<string, number> = { ...required, ...optional };
  const out = v.map((e: unknown, n) => {
    const o = e as Record<string, unknown> | null;
    if (typeof o !== 'object' || o === null || Object.keys(o).some((k) => !(k in fields)))
      fail(`standard input: "${list}" entry ${n + 1} has a field that does not belong there`);
    for (const [k, max] of Object.entries(fields)) {
      const x = o[k];
      if (x === undefined && !(k in required)) continue;
      if (typeof x !== 'string' || x === '' || x.length > max || x.trim() !== x)
        fail(`standard input: "${list}" entry ${n + 1}: "${k}" is missing or not usable`);
    }
    if (!isUuid(o.id as string))
      fail(`standard input: "${list}" entry ${n + 1}: "id" is not a connection id`);
    return o as Record<string, string>;
  });
  if (new Set(out.map((o) => o.id)).size !== out.length) fail(`standard input: "${list}" names one id twice`);
  return out;
}
const only = (input: unknown, lists: string[]) => {
  if (typeof input !== 'object' || input === null || Object.keys(input).some((k) => !lists.includes(k)))
    fail(`standard input: one JSON object with ${lists.map((l) => `"${l}"`).join(' and ')}`);
};
const ID = 36;
let moveKeys: MoveKeys = { whatsapp: [], pages: [] };
let uniteKeys: UniteKeys[] = [];
if (args.keys) {
  const input = await readInput();
  if (step === 'prepare-keys') {
    only(input, ['whatsapp', 'pages']);
    moveKeys = {
      whatsapp: entries(input, 'whatsapp', { id: ID, apiKey: 500, apiSecret: 500 }),
      pages: entries(input, 'pages', { id: ID, token: 4000 }),
    } as unknown as MoveKeys;
  } else {
    only(input, ['unite']);
    uniteKeys = entries(
      input,
      'unite',
      { id: ID, app_id: 500, app_key: 500 },
      { initial_token: 4000 },
    ) as unknown as UniteKeys[];
  }
}

// ---- what the answers mean ---------------------------------------------------------------------------------------------------

const UNITE_SAYS = {
  ready: 'can be connected',
  keys_needed: 'keys are needed (--keys)',
  connected: 'connected',
  replaced: 'not made again: its Locations are on another connection now, or were taken off Unite',
} as const;
const HINTS: Readonly<Record<string, string>> = {
  same_tenant: '--from and --to are the same tenant.',
  sandbox_tenant: 'One of the two is a sandbox of a partner. A sandbox is never moved.',
  not_moved:
    'The old clinic is not marked as moved to this tenant. Check --from and --to; run the move first.',
  move_cancelled:
    'This move was cancelled. If the new tenant already holds a number or a Page, free it with release-connections --side target; then the old clinic connects it again in its settings.',
  not_cancelled: '--side target is only for a cancelled move.',
  move_unfinished: 'The load of the move has not finished. Run the same move again until it says Done.',
  target_opened:
    'The new tenant left maintenance after the move began. These steps are only for a closed one.',
  source_not_ready: 'The tenant is not in the state for this step, or its offboarding has begun.',
  not_configured:
    'This machine cannot do it: it needs the secret store, the public address of the platform (WhatsApp) and the Meta app settings (Pages), the same as the API has.',
  unknown_connection:
    'These ids are no connections of the old clinic in this move. The dry run prints the right ones.',
  keys_missing:
    'The new tenant has no keys for these connections. Run prepare-keys. Or --give-up <id>: it is then taken from the old clinic too and connected nowhere.',
  meta_cloud_number:
    'These WhatsApp numbers are on Meta Cloud: this tool cannot release them. With --give-up <id> the move goes on without them, and the opening asks you to name them once more (--accept-left-behind): they stay with the old clinic, which is closed, until its offboarding, and nobody reads what arrives there.',
  opening_begun:
    'Somebody began to open the new tenant (ops:tenant-lifecycle end-maintenance), so nothing is released any more. Finish the opening.',
  keys_check_failed:
    'The keys of the new tenant did not pass their check for these connections, or the provider did not answer. Nothing was released. Try once more after ten minutes. If the keys are refused again, run prepare-keys with new keys (runbook 2c, "When it goes wrong in the gap").',
  keys_no_templates:
    'The keys of the new tenant work, but Gallabox lists no template that names these channels, so the move cannot prove they belong to the account. Nothing was released. Add one approved template for each number in Gallabox, then run prepare-keys again.',
  busy: 'Another run of these steps is using the keys right now, or stopped a moment ago. Wait two minutes, then run it again.',
  already_connected:
    'These are connected in the new tenant already, so they cannot be given up here. The clinic can disconnect them in its settings later.',
  nothing_released: 'Nothing was released for this tenant, so there is nothing to connect or to confirm.',
  gap_not_ended: 'Not every released connection is connected yet. Run connect-target until it says Done.',
  service_missing:
    'The fallback service of this Unite connection is not here. Run the same move or restore again.',
  not_restored:
    'No export of this very clinic was restored into it in this maintenance. For a move, --from is the old clinic and --to the new tenant.',
  move_export_unknown:
    'The move is loaded, but the export it was loaded from is not known, so nobody can say which visits belong to Unite. Nothing was changed. Run the same move again until it says Done, then this step.',
  export_mismatch:
    'The files of the export that was loaded are missing or were changed since, so nobody can say which visits belong to Unite. Nothing was changed. Get the files back and run this again, or go on without Unite: runbook 2c, step 1. Make no connection in Settings before you read it: the visits of the last 30 days would come twice.',
  work_in_flight:
    'A worker still holds work of the clinic (a message may be on its way). Run the command again in a few minutes (after a worker died: about 20).',
};
const OUTCOMES: Readonly<Record<string, string>> = {
  ready: 'can be done',
  connected: 'connected',
  released: 'released',
  unsubscribe_unconfirmed:
    'released here, but Meta did not confirm. If connect-target also fails, remove the app from the Page at Meta by hand',
  not_tried: 'NOT released: an earlier one failed',
  still_in_old_clinic: 'NOT connected: the old clinic still holds it, run release-connections',
  keys_needed: 'keys are needed: run prepare-keys',
  templates_not_read: 'connected, but the provider did not give its templates: run connect-target again',
  keys_refused: 'NOT connected: the keys were refused. Run prepare-keys with new keys',
  token_refused: 'NOT connected: the token was refused. Run prepare-keys with a new token',
  no_lead_access:
    'NOT connected: the token may not read the leads of this Page. Run prepare-keys with a new token',
  channel_unavailable:
    'NOT connected: another tenant of this platform holds this number. Go on without it: runbook 2c, "When it goes wrong in the gap"',
  page_unavailable:
    'NOT connected: another tenant of this platform holds this Page. Go on without it: runbook 2c, "When it goes wrong in the gap"',
  release_failed:
    "NOT released: the provider did not confirm. It is still the old clinic's here, but it may have lost its webhook already, and then nobody receives its messages. Run it again until it says released",
  given_up_failed:
    'given up, but the provider did not confirm the release. Run it again, before the opening. If it never succeeds, the opening asks you to name it (--accept-left-behind), and it stays with the old clinic until its offboarding',
  provider_failed: 'NOT connected: the provider did not answer or refused. Run the command again',
  checked: 'keys stored and checked',
  stored: 'keys are stored',
  missing: 'keys are missing',
  check_failed: 'the keys did NOT pass their check (or the provider did not answer) and were removed again',
  no_templates:
    'the keys work, but Gallabox lists no template that names this channel, so it cannot be moved; they were removed again. Add one approved template in Gallabox, then run prepare-keys again',
  bound: 'bound',
  already_bound: 'was bound already',
  clinic_taken: 'NOT bound: another Location here has this Unite clinic',
  location_missing: 'NOT bound: this Location is not in the new tenant',
  live_bookings_exist:
    'NOT bound: its visits are here without their links to Unite. Run the same move or restore again (it loads the links), then this step again',
};
const say = (what: string, id: string, outcome: string) =>
  console.log(`${what} ${id}: ${OUTCOMES[outcome] ?? `NOT done (${outcome})`}`);
const DRY = 'Dry run: nothing changed. Run again with --confirm.';
const incomplete = (message: string) => {
  console.log(message);
  process.exitCode = 3;
};
// ---- the steps ------------------------------------------------------------------------------------------------------------------

const config = loadOpsConfig();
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
  const actor = {
    from: args.from,
    to: args.to,
    operator: args.operator,
    ticket: args.ticket,
    confirm: args.confirm === true,
  };
  const files = filesFromConfig(config);
  const deps = moveConnectionDeps({
    db,
    clock: systemClock,
    logger: createLogger({ clock: systemClock }),
    config,
    secrets: secretStoreFromConfig(config),
    files,
  });

  if (step === 'connect-unite') {
    const r = await connectUnite(
      { ...deps, files },
      { ...actor, keys: uniteKeys, newKeys: args['new-keys'] === true },
    );
    if (r.length === 0)
      console.log(
        actor.from === actor.to
          ? 'No Unite connection of the export is lost here. Nothing to do.'
          : 'The old clinic has no Unite connection. Nothing to do.',
      );
    for (const c of r) {
      console.log(`unite ${c.id}: ${UNITE_SAYS[c.connection]}`);
      for (const l of c.locations) {
        if (l.outcome !== 'not_tried') say('  location', l.id, l.outcome);
        if (!l.visits) continue;
        console.log(
          l.outcome === 'live_bookings_exist'
            ? `    ${l.visits.length} visits hold it back. If the second run names the same ones, go on without: runbook 2c, "Still NOT bound"`
            : `    ${l.visits.length} visits can come a second time, because no load ties them to Unite. Give the list to the clinic`,
        );
        for (const id of l.visits) console.log(`      booking ${id}`);
      }
    }
    if (!actor.confirm) console.log(DRY);
    else if (
      r.some(
        (c) =>
          (c.connection !== 'connected' && c.connection !== 'replaced') ||
          c.locations.some((l) => l.outcome !== 'bound' && l.outcome !== 'already_bound'),
      )
    )
      incomplete('NOT complete.');
    else if (r.length > 0)
      console.log(
        'Done. The Unite keys were stored but NOT checked: Unite has no call that only checks them. The next step that uses them is ops:restore-tenant read-unite: if it says the credential was refused, run this again with --keys --new-keys.',
      );
  }

  if (step === 'prepare-keys') {
    const r = await prepareKeys(deps, { ...actor, keys: moveKeys });
    if (r.length === 0) console.log('The old clinic has no WhatsApp number or Page to move.');
    for (const c of r) say(c.what, c.id, c.keys);
    if (!actor.confirm) console.log(DRY);
    else if (r.some((c) => c.keys === 'missing' || c.keys === 'check_failed' || c.keys === 'no_templates'))
      incomplete('NOT complete. The old clinic still holds everything.');
    else if (r.length > 0)
      console.log('Done. The old clinic still holds everything: next is release-connections.');
  }

  if (step === 'release-connections') {
    const side = args.side === 'target' ? 'target' : 'source';
    const r = await releaseConnections(deps, { ...actor, side, giveUp });
    if (r.connections.length === 0) console.log('Nothing left to release.');
    for (const c of r.connections) {
      const failed = giveUp.includes(c.id) ? 'given_up_failed' : 'release_failed';
      say(c.what, c.id, c.outcome === 'provider_failed' ? failed : c.outcome);
      if (giveUp.includes(c.id))
        console.log('  given up: it is taken from the old clinic and connected NOWHERE. Tell the clinic.');
    }
    for (const id of r.byHand)
      console.log(
        side === 'source'
          ? `whatsapp ${id}: given up, NOT touched (Meta Cloud). It stays with the closed old clinic until its offboarding.`
          : `whatsapp ${id}: NOT touched. This number is on Meta Cloud: this tool cannot release it.`,
      );
    if (r.gapStartedAt && !r.dryRun)
      console.log(
        `The gap started at ${r.gapStartedAt.toISOString()}: nobody receives what patients write. Run connect-target NOW.`,
      );
    if (r.dryRun) console.log(DRY);
    else if (!r.complete)
      incomplete(
        'NOT complete. What says "released" is gone from this clinic. What failed may be without messages already: run it again until it says Done. If you cancel the move instead, the clinic must connect its number and Page again.',
      );
    else if (side === 'target' && r.byHand.length > 0)
      incomplete('NOT complete: see the numbers that were not touched.');
    else console.log('Done.');
  }

  if (step === 'connect-target') {
    const r = await connectTarget(deps, { ...actor, leave });
    for (const c of r.whatsapp) {
      say('whatsapp', c.id, c.outcome);
      if (r.dryRun || c.connectionId === null) continue;
      console.log(`  new connection ${c.connectionId}, sends for ${c.locations} Location(s)`);
      if (!c.purposesRead)
        console.log(
          '  WARNING: the export of the move gave no template purposes: the clinic must set each one.',
        );
      if (c.withoutPurpose.length > 0)
        console.log(
          `  templates without a purpose, nothing goes out with them until the clinic sets it: ${c.withoutPurpose.join(', ')}`,
        );
    }
    for (const c of r.pages) {
      say('page', c.id, c.outcome);
      if (!c.leads) continue;
      console.log(`  leads already in the new tenant: ${c.leads.marked}`);
      for (const line of leadLines(c.leads)) console.log(`  ${line}`);
    }
    for (const id of r.left) console.log(`given up, not connected: ${id}`);
    console.log(`gap: ${r.gapStartedAt.toISOString()} to ${r.gapEndedAt?.toISOString() ?? 'now, NOT ended'}`);
    console.log(openBeforeLine(r.open, systemClock.now()));
    if (r.dryRun) console.log(DRY);
    else if (!r.complete)
      incomplete('NOT complete: the gap goes on. Do what each line says, then run it again.');
    else
      console.log(
        'Done. Now look in Gallabox for the messages of the gap (runbook), then run confirm-gap. Type no Meta lead in: the opening says which ones come by themselves. The clinic must confirm its settings checklist again.',
      );
  }

  if (step === 'confirm-gap') {
    const r = await confirmGap(deps, actor);
    console.log(`gap: ${r.startedAt.toISOString()} to ${r.endedAt.toISOString()}`);
    console.log(openBeforeLine(r.open, systemClock.now()));
    console.log(
      r.dryRun
        ? `${DRY} Only when somebody has looked for the messages of the gap.`
        : 'Done: the gap is confirmed. The new tenant may be opened (ops:tenant-lifecycle end-maintenance).',
    );
  }
} catch (e) {
  if (e instanceof ConnectionMoveRefused || e instanceof RestoreRefused || e instanceof OutsideRefused) {
    console.error(`Refused (${e.code}). ${HINTS[e.code] ?? ''}`);
    if (e instanceof ConnectionMoveRefused) for (const id of e.ids) console.error(`  ${id}`);
    process.exitCode = 2;
  } else {
    // the name and a code only: a provider's or the database's own words could hold a value
    const code = (e as { code?: unknown }).code;
    console.error(
      `Failed (${e instanceof Error ? e.name : 'unknown'}${typeof code === 'string' && CODE.test(code) ? `, ${code}` : ''}). Run the same command again: every step can be repeated.`,
    );
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
