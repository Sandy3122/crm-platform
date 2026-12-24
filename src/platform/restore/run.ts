// The restore and the move of a tenant export (M11-12; PADR-021 steps 1, 4 and 6, PADR-030, PADR-029).
//
//   restoreTenant: tenant T's own export back into T, which must be in maintenance (an operator put it there, M11-08).
//   moveTenant:    tenant S's export into tenant N, a NEW tenant made by the one provisioning command and put in
//                  maintenance; never S itself. S must be in maintenance (source_live, source_suspended). Before the
//                  first write in N, S is marked as moved out and its coming reminders are ended (M12-02a,
//                  moved-source.ts), so the clinic never sends from two tenants; cancel-move.ts undoes it. S's erasure
//                  ledger is read before each batch and once more before the marker (source_erased_during_move).
// Every target batch takes the lifecycle lock (shared) and re-reads the target's state and mode; the marker is written
// only while the target is still active in maintenance. A database refusal is load_failed with its SQLSTATE only. PADR-021: no tenant is ever filled from another one outside this tool.
// Both refuse a deleted (tombstoned) source or target.
//
// Order of work, so a bad export never writes anything:
//   1. the tenants' state and mode (as the dispatcher: id, state and mode only);
//   2. the export row of the SOURCE tenant (done, with its manifest; another tenant's export id answers like an unknown
//      one): the manifest file must equal the row's manifest, the format must be known and the schema version must not
//      be newer than this build's database;
//   3. every file of the manifest is read back through the one files helper (the source tenant's folder) and its row
//      count, byte count and SHA-256 compared: a missing or changed file refuses before the first write;
//   4. then the sinks in load order, in batches of at most 500 rows, each batch in its own transaction of the TARGET
//      tenant: erased ids skipped (the target's live erasure ledger, and the source's for a move), rows inserted by
//      stable id (never an update or a delete), one change-feed entry per row actually inserted, of a feed entity type,
//      with origin `restore`, and one feed-sequencer item per batch. No business event, no send, no automation item.
//      A second run inserts nothing, so it writes no feed entry either; a stopped run is simply run again;
//   5. M11-13: an export of an older schema gets the modules' data steps (migrate.ts; feed origin `migration`). M12-02h: in
//      the transaction that inserts the rows, as a role's permissions are written with the role: a load that stops leaves no
//      role without its permissions and no row without its data steps, so no run has to guess what an earlier one did;
//   6. M11-13: the derived data is rebuilt once, in one target transaction under the same maintenance check: each
//      rebuild the composition root gave useRestoreRebuilds (the service relationship projection directly; search rows,
//      the typed field index and reporting rollups by queueing the owning module's existing work kind, which holds
//      while the tenant is in maintenance and runs when it ends). No Unite poll is queued: the bookings' Unite links
//      are restored with them, so the next scheduled poll finds every restored appointment already linked;
//   7. M11-18: every booking of the target still to come, by id and start time, the ones this run put back marked. The reminders
//      are set up again by a step of their own, after the read of Unite and before the opening (reminders.ts, M12-02c);
//   8. the restore marker on the target tenant and one audit row (`tenant.restored`, ids and counts only).
// A dry run (confirm false) does 1-3 and counts the rows each entity would load (less the erased ones); it writes nothing.
// Entity types a restore never loads are named in the report with the reason (NotRestoredReason): people are invited
// again, connections whose secrets never leave are connected again; a move also leaves the in-place-only entities.
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { type BookingToCall, bookingsToCall } from '../booking/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import {
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSIONS_READ,
  type ExportManifest,
  type ExportSource,
  exportFolder,
  MANIFEST_NAME,
  readExport,
  TENANT_EXPORT_KIND,
  WAITING_CHANNELS,
  type WaitingMessages,
} from '../export/core.ts';
import { FEED_SEQUENCE_KIND, recordChanges } from '../feed/index.ts';
import { type Files, FilesError } from '../files/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { erasedRootsAmong, erasureUnfinished } from '../retention/index.ts';
import { type CommandAfterExport, commandsAfterExport } from '../tenancy/after-export.ts';
import { openingBegun } from '../tenancy/connection-gap.ts';
import { type EntryLeft, entriesSinceExport } from '../tenancy/entries-left.ts';
import { lifecycleLock, loadLock } from '../tenancy/lifecycle-lock.ts';
import { madeForThisStay } from '../tenancy/move-export-mark.ts';
import { type MoveMark, moveMarkOf, NEW_IN_MAINTENANCE } from '../tenancy/moved-out.ts';
import {
  beginRestoreRun,
  markRestored,
  type RestoreRunMark,
  stillThisRun,
  tenantStateAndMode,
} from '../tenancy/restore-marker.ts';
import { recordVisitsLoaded } from '../unite/after-restore.ts';
import { type WorkRegistry, workInProgress } from '../work/index.ts';
import { copyErasures, erasuresOfSource, refuseErasuresLeft } from './carry-erasures.ts';
import {
  byDue,
  checkSinks,
  type LoadCtx,
  mergeRoles,
  type NotRestoredReason,
  type RestoreAttention,
  type RestoreRebuild,
  RestoreRefused,
  type RestoreSink,
} from './core.ts';
import { applyStep, checkStepOrder, type DataMigrationStep, dataMigrationsFor } from './migrate.ts';
import { closeMoveSource, type DiscardOutbox, refuseWorkInFlight, type SourceEnded } from './moved-source.ts';
import {
  erasedSinceLoaded,
  erasureKeys,
  type LoadedSenders,
  noteLoadedSenders,
  refuseUnfitSenderKey,
  rowsOfErasedSenders,
  sendersErasedIn,
} from './owners.ts';
import { loading, namingWaits } from './waited.ts';

export const RESTORE_BATCH_SIZE = 500;
/**
 * M12-04: the whole export is held in memory. Measured with tools/dev/measure-restore.ts: 510,000 rows took 1.4 GB in all and
 * ran with Node's heap limited to 2 GB. Above this the operator gives more memory and says so (`maxRows`).
 */
export const RESTORE_MAX_ROWS = 500_000;
/**
 * The same for the size of the files: long texts cost memory, not rows. Measured with 200,000 messages of 1,000 characters
 * and the heap limited to 2 GB: Arabic, 490 MB of files, took 2.3 GB in all; Hindi, 640 MB, took 2.4 GB. Both ran.
 */
export const RESTORE_MAX_BYTES = 400_000_000;
const UNIQUE_VIOLATION = '23505';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ENTITY = /^[a-z][a-z0-9_]{0,62}$/;

let registeredSinks: RestoreSink[] = [];
let registeredRebuilds: RestoreRebuild[] = [];
let registeredNotRestored: Record<string, NotRestoredReason> = {};
let registeredDiscard: DiscardOutbox | undefined;
let registeredTables: ReadonlyMap<string, string> = new Map();

/**
 * The composition root hands the restore every entity type it loads (the platform's and each module's sinks), the same
 * way it hands the export its sources; the platform never imports a module. Called again with the same list: no change.
 */
export function useRestoreSinks(sinks: readonly RestoreSink[]): void {
  registeredSinks = checkSinks(sinks);
}

/** M11-13: the derived-data rebuilds run after the last batch (each name once), from the composition root. */
export function useRestoreRebuilds(rebuilds: readonly RestoreRebuild[]): void {
  registeredRebuilds = checkRebuilds(rebuilds);
}

/** M11-13: the exported entity types no restore loads, with the reason the report gives (from the composition root). */
export function useNotRestored(entities: Readonly<Record<string, NotRestoredReason>>): void {
  registeredNotRestored = { ...entities };
}

/** M12-05: the table behind each exported entity type, by which checkExport knows its uuid columns (from the composition root). */
export function useExportTables(sources: readonly ExportSource[]): void {
  registeredTables = new Map(sources.flatMap((s) => (s.table ? [[s.entity, s.table] as const] : [])));
}

/** M12-02a: how a move deletes the queued recipient and text of the source's unsent messages (the outbox's owner gives it). */
export function useOutboxDiscard(discard: DiscardOutbox): void {
  registeredDiscard = discard;
}

function checkRebuilds(rebuilds: readonly RestoreRebuild[]): RestoreRebuild[] {
  const seen = new Set<string>();
  for (const r of rebuilds) {
    if (!ENTITY.test(r.name) || seen.has(r.name)) throw new Error(`restore rebuild ${r.name}: bad or twice`);
    seen.add(r.name);
  }
  return [...rebuilds];
}

export interface RestoreDeps {
  db: Database;
  clock: Clock;
  /** a registry holding the feed sequencer kind (the change entries' sequencer item is queued through it) */
  registry: WorkRegistry;
  /** the one files helper; absent: refused files_unavailable */
  files: Files | undefined;
  /** the entity types loaded; default: those the composition root gave `useRestoreSinks` */
  sinks?: readonly RestoreSink[];
  /** rows per transaction, at most 500 */
  batchSize?: number;
  /** the derived-data rebuilds; default: those the composition root gave `useRestoreRebuilds` */
  rebuilds?: readonly RestoreRebuild[];
  /** the data steps for an export of an older schema; default: those given `useDataMigrations` (none today) */
  dataMigrations?: readonly DataMigrationStep[];
}

interface Actor {
  /** false: a dry run (checks and counts only) */
  confirm: boolean;
  /** M12-04: more rows than RESTORE_MAX_ROWS, on a host with the memory for it */
  maxRows?: number;
  /** more bytes of files than RESTORE_MAX_BYTES, on a host with the memory for it */
  maxBytes?: number;
  /** the operator's handle and the ticket (short codes), stored in the audit row when given */
  operator?: string;
  ticket?: string;
}

export interface RestoreReport {
  mode: 'restore' | 'move';
  dryRun: boolean;
  /** per entity code: rows written (a dry run: rows that would be, less the erased ones) */
  perEntity: Record<string, number>;
  /** distinct erased records met in the export (a count only, never an id) */
  skippedErasedIds: number;
  /** M12-04: per entity code: rows left out because their person or sender was erased (rows, never people) */
  leftOutErased: Record<string, number>;
  /** per entity code: rows already in the target (same key) before this run, left as they are */
  alreadyPresent: Record<string, number>;
  /**
   * M12-02h: per entity code: rows not written because something in the target stands against them: a permission of a role
   * that was there, a name another row has, a Location the clinic took off a standard message.
   */
  leftOut: Record<string, number>;
  /** per entity code: rows not loaded because a record they reference is not in the target */
  missingReferences: Record<string, number>;
  /**
   * per entity code: ids of rows deliberately not loaded, for an administrator to review (ids only). M11-13 review: a
   * role assignment comes back only to an active member with no live role and no access change since the export.
   */
  heldForReview: Record<string, string[]>;
  /** M12-04: what waited unprocessed at the export, counts by channel; null: this export did not count it */
  waiting: WaitingMessages | null;
  /** M12-05, a move: what the old clinic received after the export or never processed, by id; null for a restore in place */
  entriesLeft: EntryLeft[] | null;
  /** M12-02d, a move: operator commands that wrote into the old clinic after the export was asked for; null for a restore in place */
  commandsAfterExport: CommandAfterExport[] | null;
  /** M12-03: loaded, but a person must look at it (codes, counts and ids only); empty on a dry run */
  attention: Record<string, RestoreAttention>;
  /** M12-03: entity types this build loads that the export has no file for (an export of an older format) */
  notInExport: string[];
  /** entity types in the export that no sink loads and that are not named in `notRestored` (none expected) */
  notLoaded: string[];
  /** entity types in the export a restore never loads, with the reason (people invited again, reconnections) */
  notRestored: Record<string, NotRestoredReason>;
  /** per data step (an export of an older schema): rows changed, each with a feed entry of origin `migration` */
  migrated: Record<string, number>;
  /** the derived-data rebuilds run (empty on a dry run) */
  rebuilt: string[];
  /**
   * M11-18: every booking of the target still to come, first to last (ids and start times only, never cut), for the clinic
   * to check and call: a restored one has no reminder. More than the restored ones, never fewer (see bookingsToCall).
   * Null on a dry run.
   */
  callList: BookingToCall[] | null;
  /** M12-02a: what a confirmed move ended in the source (counts and booking ids); null for a restore and a dry run */
  sourceEnded: SourceEnded | null;
  /** the restore marker was written (false on a dry run) */
  marked: boolean;
}

/** Loads tenant `tenantId`'s own export back into it (the tenant must be in maintenance). */
export function restoreTenant(
  deps: RestoreDeps,
  input: Actor & { tenantId: string; exportId: string },
): Promise<RestoreReport> {
  return namingWaits(() =>
    run(deps, { ...input, mode: 'restore', source: input.tenantId, target: input.tenantId }),
  );
}

/** Loads tenant `fromTenantId`'s export into the new tenant `toTenantId` (in maintenance; never the source itself). */
export function moveTenant(
  deps: RestoreDeps,
  input: Actor & {
    fromTenantId: string;
    exportId: string;
    toTenantId: string;
    /** M12-04: what waited unprocessed at the export stays behind, and the operator knows */
    acceptWaiting?: boolean;
  },
): Promise<RestoreReport> {
  return namingWaits(() =>
    run(deps, { ...input, mode: 'move', source: input.fromTenantId, target: input.toTenantId }),
  );
}

interface Run extends Actor {
  mode: 'restore' | 'move';
  source: string;
  target: string;
  exportId: string;
  acceptWaiting?: boolean;
}

/**
 * A move's checks give the target's count of maintenance changes, which the source remembers (M12-02a), and the source's own, which
 * must not change before it is marked (M12-02d); a restore: null.
 */
async function checkTenants(
  db: Database,
  clock: Clock,
  r: Run,
  sinks: readonly RestoreSink[],
): Promise<{ target: number; source: number } | null> {
  if (r.mode === 'move' && r.source === r.target) throw new RestoreRefused('same_tenant');
  const source = await tenantStateAndMode(db, r.source);
  const target = r.mode === 'move' ? await tenantStateAndMode(db, r.target) : source;
  if (!source || !target) throw new RestoreRefused('unknown_tenant');
  if (source.state === 'deleted' || target.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  const to = await moveMarkOf(db, r.target);
  const from = r.mode === 'move' ? await moveMarkOf(db, r.source) : to;
  // M12-19: made-up records never go into a clinic, and a clinic's records never into a partner's sandbox
  if (r.mode === 'move' && (from?.kind !== 'standard' || to?.kind !== 'standard'))
    throw new RestoreRefused('sandbox_tenant');
  // M12-02d: before the target is claimed, and by its own name: a clinic that is being offboarded could never be marked as moved
  if (r.mode === 'move' && from && !from.movedTo && from.offboardingStep !== null)
    throw new RestoreRefused('offboarding_started');
  // maintenance exists only while active (M11-08), and the provisioning role marks only an active tenant
  if (target.state !== 'active' || target.mode !== 'maintenance')
    throw new RestoreRefused('not_in_maintenance');
  // a move reads a source nobody changes meanwhile and that sends nothing: in maintenance. A suspended tenant's reminders
  // still go out (PADR-098), so it is refused with its own code (M12-02a)
  if (r.mode === 'move' && source.state === 'suspended') throw new RestoreRefused('source_suspended');
  if (r.mode === 'move' && source.mode !== 'maintenance') throw new RestoreRefused('source_live');
  if (to?.movedTo)
    throw new RestoreRefused(
      r.mode === 'move' && to.movedTo === r.source && from?.movedTo === r.target
        ? 'cancel_unfinished'
        : 'moved_out',
    );
  await db.withTenant(r.target, (tx) => refuseBesideExport(tx, clock));
  if (r.mode !== 'move') return null;
  if (!from || !to) throw new RestoreRefused('unknown_tenant');
  if (from.movedTo && from.movedTo !== r.target) throw new RestoreRefused('source_moved');
  if (from.movedTo && to.moveSource === r.source) {
    // the same move again: what the target holds is this move's own, unless it was opened meanwhile
    if (to.modeChanges !== from.movedTargetChanges) throw new RestoreRefused('target_opened');
  } else await refuseUsedTarget(db, r, to, sinks);
  await db.withTenant(r.source, async (tx) => {
    await refuseWorkInFlight(tx, clock);
    // M12-02f: asked before the mark only. After it the way out (open the clinic) is closed, and no erasure can be added
    if (!from.movedTo && (await erasureUnfinished(tx))) throw new RestoreRefused('erasure_unfinished');
    // M12-02d (PADR-100 point 9): only what was exported after the freeze holds every change of the clinic. An id that is no export of
    // the source is refused as unknown (checkExport)
    if (isUuid(r.exportId) && (await readExport(tx, r.exportId)) && !(await madeForThisStay(tx, r.exportId)))
      throw new RestoreRefused('export_before_maintenance');
  });
  return { target: to.modeChanges, source: from.modeChanges };
}

/**
 * M12-02a: a move only goes into a new and empty tenant; anything else could be another clinic in maintenance, and its
 * records would be mixed for good. Counted in the target's own transaction. Nothing can be added between this and the
 * claim: the claim needs the same count of maintenance changes, and staff cannot write in maintenance.
 */
async function refuseUsedTarget(
  db: Database,
  r: Run,
  to: MoveMark,
  sinks: readonly RestoreSink[],
): Promise<void> {
  if (to.modeChanges !== NEW_IN_MAINTENANCE || (to.moveSource !== null && to.moveSource !== r.source))
    throw new RestoreRefused('target_not_new');
  await db.withTenant(r.target, async (tx) => {
    const row = await tx.db.selectFrom('platform.tenant').select('last_restore_at').executeTakeFirst();
    if (!row || row.last_restore_at !== null) throw new RestoreRefused('target_not_new');
    for (const s of sinks)
      if (s.hasAny && (await s.hasAny(tx))) throw new RestoreRefused('target_not_new', s.entity);
    const messages = await sql<{ any: boolean }>`
      select exists (select 1 from inbound.message_attempt) or exists (select 1 from inbound.inbox)
          or exists (select 1 from inbound.whatsapp_conversation) as any`.execute(tx.db);
    if (messages.rows[0]?.any !== false) throw new RestoreRefused('target_not_new', 'messages');
    // signs of a clinic in use that has no records yet. A new tenant has its first admin and starter workflows as drafts
    const used = await sql<{ connections: boolean; workflows: boolean; people: boolean }>`
      select exists (select 1 from inbound.whatsapp_connection)
          or exists (select 1 from inbound.meta_page_connection) as connections,
             exists (select 1 from platform.workflow_version)
          or exists (select 1 from platform.workflow where status <> 'draft') as workflows,
             (select count(*) from iam.membership) > 1 as people`.execute(tx.db);
    for (const what of ['connections', 'workflows', 'people'] as const)
      if (used.rows[0]?.[what] !== false) throw new RestoreRefused('target_not_new', what);
  });
}

/**
 * In every target batch transaction, before it writes: the lifecycle lock (shared; a lifecycle command takes it
 * exclusive), then the target's state and mode once more. Maintenance cannot end while the batch writes.
 * M12-02g: before that, the load lock. Two loads into one tenant take turns, one transaction at a time, so the second finds
 * the first one's rows committed and counts them as present. `on conflict` names one key only: without the turn, two
 * identical rows written at the same moment pass it and fail on the table's next unique key (23505). Always taken first
 * and only here, so whoever waits for it holds nothing another transaction could want.
 */
async function holdMaintenance(tx: TenantTx, tenantId: string): Promise<void> {
  await loadLocks(tx, tenantId);
  const now = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'moved_to'])
    .executeTakeFirst();
  if (!now || now.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  if (now.state !== 'active' || now.mode !== 'maintenance') throw new RestoreRefused('not_in_maintenance');
  if (now.moved_to) throw new RestoreRefused('move_cancelled'); // sealed since the first check
  // M12-02c: the opening has checked what was here; the row that ends the maintenance is written a moment after it
  if (await openingBegun(tx)) throw new RestoreRefused('opening_begun');
}

/**
 * M12-02d (PADR-100 point 8): never beside an export of the same tenant, which reads page by page. Asked before the first answer,
 * and under the load lock whenever a run begins (or begins once more). From then on no export starts: it takes the same lock and
 * sees an unfinished load.
 */
async function refuseBesideExport(tx: TenantTx, clock: Clock): Promise<void> {
  if (await workInProgress(tx, TENANT_EXPORT_KIND, clock.now())) throw new RestoreRefused('export_running');
}

/** After a batch that wrote rows: the run goes on, or begins once more, and then again not beside an export. */
async function stillRunning(tx: TenantTx, mark: RestoreRunMark, clock: Clock): Promise<RestoreRunMark> {
  const now = await stillThisRun(tx, mark);
  if (now !== mark) await refuseBesideExport(tx, clock);
  return now;
}

async function loadLocks(tx: TenantTx, tenantId: string): Promise<void> {
  await loadLock(tx, tenantId);
  await lifecycleLock(tx, tenantId, 'shared');
}

/** The rows of an export of this very clinic, read and verified as a restore does. */
export const exportRowsOf = async (
  db: Database,
  files: Files,
  tenantId: string,
  exportId: string,
): Promise<ReadonlyMap<string, readonly Record<string, unknown>[]>> =>
  (await checkExport(db, files, { source: tenantId, target: tenantId, exportId })).rows;

/** Reads and verifies the whole export before anything is written: the rows of each entity type. */
async function checkExport(
  db: Database,
  files: Files,
  r: Pick<Run, 'source' | 'target' | 'exportId'>,
): Promise<{ rows: Map<string, Record<string, unknown>[]>; exportSchema: number; targetSchema: number }> {
  const record = isUuid(r.exportId)
    ? await db.withTenant(r.source, (tx) => readExport(tx, r.exportId))
    : undefined;
  if (record?.state !== 'done' || !record.manifest) throw new RestoreRefused('export_not_found');
  const manifest: ExportManifest = record.manifest;
  const prefix = exportFolder(r.exportId, manifest);
  const read = async (name: string): Promise<Buffer> => {
    try {
      return await files.get(r.source, `${prefix}${name}`);
    } catch (e) {
      // missing, altered on disk, or a name the helper refuses: the export is not what was written
      if (e instanceof FilesError && ['not_found', 'integrity', 'invalid_key'].includes(e.code))
        throw new RestoreRefused('export_mismatch');
      throw e;
    }
  };
  // the manifest file must say exactly what the export row says (the row is the record of what was written)
  let fileManifest: unknown;
  const manifestBytes = await read(MANIFEST_NAME);
  try {
    fileManifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new RestoreRefused('export_mismatch');
  }
  if (canonical(fileManifest) !== canonical(manifest)) throw new RestoreRefused('export_mismatch');
  if (
    manifest.format !== EXPORT_FORMAT ||
    !EXPORT_FORMAT_VERSIONS_READ.includes(manifest.format_version) ||
    manifest.export_id !== r.exportId ||
    !Array.isArray(manifest.files) ||
    !Number.isSafeInteger(manifest.schema_version)
  )
    throw new RestoreRefused('export_mismatch');
  const schema = await db.withTenant(
    r.target,
    async (tx) =>
      (await sql<{ v: number }>`select platform.schema_version() as v`.execute(tx.db)).rows[0]?.v ?? 0,
  );
  if (manifest.schema_version > schema) throw new RestoreRefused('restore_schema_newer');

  const rows = new Map<string, Record<string, unknown>[]>();
  for (const f of manifest.files) {
    if (!ENTITY.test(f.entity) || f.name !== `${f.entity}.jsonl` || rows.has(f.entity))
      throw new RestoreRefused('export_mismatch');
    const body = await read(f.name);
    const sha = createHash('sha256').update(body).digest('hex');
    if (body.length !== f.bytes || sha !== f.sha256) throw new RestoreRefused('export_mismatch');
    const text = body.toString('utf8');
    if (text !== '' && !text.endsWith('\n')) throw new RestoreRefused('export_mismatch');
    const lines = text === '' ? [] : text.slice(0, -1).split('\n');
    if (lines.length !== f.rows) throw new RestoreRefused('export_mismatch');
    try {
      rows.set(
        f.entity,
        lines.map((l) => {
          const o = JSON.parse(l) as unknown;
          if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new Error('not an object');
          return o as Record<string, unknown>;
        }),
      );
    } catch {
      throw new RestoreRefused('export_mismatch');
    }
  }
  await uuidsInLowerCase(db, r.target, rows);
  return { rows, exportSchema: manifest.schema_version, targetSchema: schema };
}

/**
 * M12-05: one case for every uuid of the export, once, before anything compares two of them. The database writes and answers
 * lower case and takes both; a file edited or made by another tool may hold capitals. Compared as text such an id is another
 * one: a history connection is made twice, a reference looks missing, an erased person is not recognised. Only columns of
 * type uuid and uuid[]: a text stays as the clinic wrote it.
 */
async function uuidsInLowerCase(
  db: Database,
  tenantId: string,
  rows: ReadonlyMap<string, Record<string, unknown>[]>,
): Promise<void> {
  const tables = [...registeredTables].filter(([entity]) => rows.has(entity));
  const found = await db.withTenant(tenantId, (tx) =>
    sql<{ entity: string; column: string }>`
      select t.entity, a.attname::text as column
        from unnest(${tables.map(([e]) => e)}::text[], ${tables.map(([, x]) => x)}::text[]) as t(entity, name)
        join pg_namespace n on n.nspname = split_part(t.name, '.', 1)
        join pg_class c on c.relnamespace = n.oid and c.relname = split_part(t.name, '.', 2)
        join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
       where a.atttypid in ('uuid'::regtype, 'uuid[]'::regtype)`.execute(tx.db),
  );
  const lower = (v: unknown): unknown =>
    typeof v === 'string' ? v.toLowerCase() : Array.isArray(v) ? v.map(lower) : v;
  for (const { entity, column } of found.rows)
    for (const row of rows.get(entity) ?? []) if (row[column] !== undefined) row[column] = lower(row[column]);
}

/** JSON with object keys in order: the manifest stored as jsonb comes back with its keys reordered. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object')
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** Rows ordered so that a row another row names in `column` comes first (a merged Contact after its survivor). */
function parentFirst(rows: Record<string, unknown>[], column: string): Record<string, unknown>[] {
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const out: Record<string, unknown>[] = [];
  const placed = new Set<string>();
  const place = (r: Record<string, unknown>, depth: number): void => {
    const id = String(r.id);
    if (placed.has(id)) return;
    placed.add(id);
    const parent = r[column];
    if (typeof parent === 'string' && depth < 1000) {
      const p = byId.get(parent);
      if (p) place(p, depth + 1);
    }
    out.push(r);
  };
  for (const r of rows) place(r, 0);
  return out;
}

/** the entity types that bring visits Unite may contradict, and the column with the booking's id (M12-02b) */
const VISITS_OF: Readonly<Record<string, string>> = { bookings: 'id', booking_external_links: 'booking_id' };

const idsIn = (rows: readonly Record<string, unknown>[], columns: readonly string[]): string[] => {
  const ids = new Set<string>();
  for (const r of rows)
    for (const c of columns) {
      const v = r[c];
      if (typeof v === 'string' && isUuid(v)) ids.add(v);
    }
  return [...ids];
};

/**
 * M12-04: from the manifest alone: refused when the export is too large for this command. Says what waited unprocessed. An
 * unknown export is refused later, by checkExport, with its own code.
 */
async function checkSize(db: Database, r: Run): Promise<WaitingMessages | null> {
  const manifest = isUuid(r.exportId)
    ? (await db.withTenant(r.source, (tx) => readExport(tx, r.exportId)))?.manifest
    : undefined;
  if (!manifest) return null;
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const sum = (of: 'rows' | 'bytes') => files.reduce((n, f) => n + Number(f[of]), 0);
  if (
    sum('rows') > (r.maxRows ?? RESTORE_MAX_ROWS) ||
    sum('bytes') > (r.maxBytes ?? RESTORE_MAX_BYTES) ||
    // each file is read as one string, and Node has a longest string, whatever the memory
    files.some((f) => Number(f.bytes) > constants.MAX_STRING_LENGTH)
  )
    throw new RestoreRefused('export_too_large');
  return manifest.waiting ?? null;
}

/**
 * M12-04: what would refuse the load in one of its batches and can be known now. In a move the old clinic is closed before
 * the first batch, so this is asked before that, in the dry run too.
 */
async function refuseKnownLater(
  db: Database,
  r: Run,
  sinks: readonly RestoreSink[],
  rows: ReadonlyMap<string, Record<string, unknown>[]>,
): Promise<void> {
  const loaded = sinks.filter((s) => !(r.mode === 'move' && s.inPlaceOnly));
  const hasSenders = loaded.some((s) => {
    const ownersOf = s.owners?.(rows);
    return ownersOf && (rows.get(s.entity) ?? []).some((row) => ownersOf(row).senders.length > 0);
  });
  // a move copies every erasure of the source, so its key must fit whatever is loaded (M12-02f)
  if (hasSenders || r.mode === 'move')
    for (const id of new Set([r.source, r.target])) await db.withTenant(id, refuseUnfitSenderKey);
  await db.withTenant(r.target, async (tx) => {
    // a value the column cannot hold is refused by its code only, as in a batch
    for (const s of loaded)
      if (await loading(s.entity, async () => s.taken?.(tx, rows.get(s.entity) ?? [])))
        throw new RestoreRefused('load_failed', s.entity, UNIQUE_VIOLATION);
  });
}

const entriesLeft = (db: Database, r: Run): Promise<EntryLeft[]> =>
  db.withTenant(r.source, (tx) => entriesSinceExport(tx, r.exportId));

async function run(deps: RestoreDeps, r: Run): Promise<RestoreReport> {
  const { db } = deps;
  if (!isUuid(r.source) || !isUuid(r.target)) throw new RestoreRefused('unknown_tenant');
  if (
    (r.operator !== undefined && !CODE.test(r.operator)) ||
    (r.ticket !== undefined && !CODE.test(r.ticket))
  )
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  const batchSize = deps.batchSize ?? RESTORE_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > RESTORE_BATCH_SIZE)
    throw new Error(`batch size must be 1..${RESTORE_BATCH_SIZE}`);
  const sinks = deps.sinks ? checkSinks(deps.sinks) : registeredSinks;
  if (sinks.length === 0) throw new Error('no restore sinks: the composition root calls useRestoreSinks');

  // before anything else, so a dry run says it while the clinic still works
  const waiting = await checkSize(db, r);
  const changes = await checkTenants(db, deps.clock, r, sinks);
  if (!deps.files) throw new RestoreRefused('files_unavailable');
  const { rows, exportSchema, targetSchema } = await checkExport(db, deps.files, r);
  const move = r.mode === 'move';
  // not counted (an older export) is not zero
  if (move && r.confirm && !r.acceptWaiting && (!waiting || Object.values(waiting).some((n) => n > 0)))
    throw new RestoreRefused('messages_waiting');
  // M12-05: the same for what came in after the export: asked while the old clinic can still be opened and process it
  if (move && r.confirm && !r.acceptWaiting && (await entriesLeft(db, r)).length > 0)
    throw new RestoreRefused('entries_left_behind');
  const rebuilds = deps.rebuilds ? checkRebuilds(deps.rebuilds) : registeredRebuilds;
  const steps = dataMigrationsFor(exportSchema, targetSchema, deps.dataMigrations);
  // every kind a rebuild may queue, and every data step's entity, are checked before the first write: a run never
  // stops between its last batch and its marker for something the composition root forgot
  for (const rb of rebuilds) for (const k of rb.kinds) deps.registry.get(k);
  deps.registry.get(FEED_SEQUENCE_KIND); // every batch with a feed entry queues it
  checkStepOrder(steps, sinks);
  // a row may carry only its entity's exported columns (never tenant_id or anything else): checked before any write
  for (const sink of sinks) {
    if (!sink.columns) continue;
    const allowed = new Set(sink.columns);
    for (const row of rows.get(sink.entity) ?? [])
      for (const k of Object.keys(row)) if (!allowed.has(k)) throw new RestoreRefused('export_mismatch');
  }
  await refuseKnownLater(db, r, sinks, rows);

  const correlationId = uuidv7();
  // M12-02a: the source is closed for good, and its coming reminders ended, before anything is written in the target
  let sourceEnded: SourceEnded | null = null;
  if (changes !== null && r.confirm) {
    const discardOutbox = registeredDiscard;
    if (!discardOutbox) throw new Error('no outbox discard: the composition root calls useOutboxDiscard');
    sourceEnded = await closeMoveSource(db, {
      source: r.source,
      target: r.target,
      targetChanges: changes.target,
      sourceChanges: changes.source,
      exportId: r.exportId,
      operator: r.operator,
      ticket: r.ticket,
      correlationId,
      clock: deps.clock,
      discardOutbox,
    });
  }
  // M12-02b: from here on old records can be in the target. A comparison with Unite made before this is no longer valid
  let runMark: RestoreRunMark | null = null;
  if (r.confirm)
    runMark = await db.withTenant(r.target, async (tx) => {
      await holdMaintenance(tx, r.target);
      await refuseBesideExport(tx, deps.clock);
      return beginRestoreRun(tx, { runId: correlationId, exportId: r.exportId, sourceTenantId: r.source });
    });
  /** the erased records met (ledger record ids); counted, never reported */
  const erasedRecords = new Set<string>();
  /** every id a loaded row names in an erasure-checked column (a move re-checks them against the source at the end) */
  const loadedRefs = new Set<string>();
  const loadedSenders: LoadedSenders = new Map();
  const perEntity: Record<string, number> = {};
  const alreadyPresent: Record<string, number> = {};
  const leftOut: Record<string, number> = {};
  const leftOutErased: Record<string, number> = {};
  const missingReferences: Record<string, number> = {};
  const heldForReview: Record<string, string[]> = {};
  /** ids of the rows each id-keyed entity type actually inserted (a sink with `into` counts by these) */
  const insertedIds = new Map<string, string[]>();
  const notRestored: Record<string, NotRestoredReason> = {};
  const attention: Record<string, RestoreAttention> = {};
  const migrated: Record<string, number> = Object.fromEntries(steps.map((s) => [s.name, 0]));
  for (const sink of sinks) {
    if (move && sink.inPlaceOnly) {
      // by default the source's people: invited again in the new tenant (nothing of the entity is written)
      if (rows.has(sink.entity)) notRestored[sink.entity] = sink.moveReason ?? 'invite_again';
      continue;
    }
    let all = rows.get(sink.entity) ?? [];
    if (sink.selfRef) all = parentFirst(all, sink.selfRef);
    let written = 0;
    let present = 0;
    let left = 0;
    const children = sinks.filter((s) => s.into?.entity === sink.entity);
    const ownSteps = steps.filter((s) => s.entity === sink.entity);
    let missing = 0;
    let erasedRows = 0;
    // the people each row belongs to through another exported entity (a booking's attendees), from the export
    const via = sink.erasedVia;
    const people = new Map<string, string[]>();
    if (via)
      for (const p of rows.get(via.entity) ?? []) {
        const parent = p[via.parentColumn];
        const person = p[via.personColumn];
        if (typeof parent === 'string' && typeof person === 'string' && isUuid(person))
          people.set(parent, [...(people.get(parent) ?? []), person]);
      }
    const peopleOf = (row: Record<string, unknown>): string[] => {
      const v = via ? row[via.column] : undefined;
      return typeof v === 'string' ? (people.get(v) ?? []) : [];
    };
    const ownersOf = sink.owners?.(rows);
    const before = sink.before;
    if (before && runMark && all.length > 0) {
      // M12-02h: these rows belong to a run of this stay in maintenance, as those of a batch do. Asked before they are
      // written, and once more after: the role that writes them cannot read the tenant's state in its own transaction, so
      // the clinic can be opened in between. The rows then stay (they can do nothing), and the load stops here or begins again.
      const stillAllowed = () =>
        db.withTenant(r.target, async (tx) => {
          await holdMaintenance(tx, r.target);
          if (runMark) runMark = await stillRunning(tx, runMark, deps.clock);
        });
      await loading(sink.entity, () =>
        before(db, {
          tenantId: r.target,
          exportRows: rows,
          clock: deps.clock,
          stillAllowed,
          lock: (tx) => loadLocks(tx, r.target),
        }),
      );
      await stillAllowed();
    }
    const readSource = move && r.confirm ? sink.readSource : undefined;
    const sourceChanges = readSource
      ? await db.withTenant(r.source, (tx) => readSource(tx, rows))
      : undefined;
    // one empty batch for a sink that has something to say about a setting the export does not hold
    const until = all.length === 0 && sink.evenWithoutRows ? 1 : all.length;
    for (let i = 0; i < until; i += batchSize) {
      const batch = all.slice(i, i + batchSize);
      const owned = ownersOf ? batch.map(ownersOf) : [];
      const ids = [
        ...new Set([
          ...idsIn(batch, sink.erasedRefs),
          ...batch.flatMap(peopleOf),
          ...owned.flatMap((o) => o.people),
        ]),
      ];
      // the source's ledger first, in its own transaction (never one inside another)
      const sourceErased =
        move && ids.length > 0
          ? await db.withTenant(r.source, (tx) => erasedRootsAmong(tx, ids))
          : new Map<string, string>();
      const sendersInSource =
        move && owned.length > 0
          ? await db.withTenant(r.source, (tx) => sendersErasedIn(tx, owned))
          : new Map<string, Date>();
      await db.withTenant(r.target, async (tx) => {
        const erased = ids.length > 0 ? await erasedRootsAmong(tx, ids) : new Map<string, string>();
        for (const [id, root] of sourceErased) if (!erased.has(id)) erased.set(id, root);
        const ofErasedSender = await rowsOfErasedSenders(tx, owned, sendersInSource);
        const keep: Record<string, unknown>[] = [];
        const outErased: Record<string, unknown>[] = [];
        for (const [at, row] of batch.entries()) {
          const own = owned[at];
          let hit = own !== undefined && ofErasedSender.has(own);
          for (const id of own?.people ?? []) {
            const root = erased.get(id);
            if (root !== undefined) {
              hit = true;
              erasedRecords.add(root);
            }
          }
          for (const c of sink.erasedRefs) {
            const v = row[c];
            const root = typeof v === 'string' ? erased.get(v) : undefined;
            if (root !== undefined) {
              hit = true;
              erasedRecords.add(root);
            }
          }
          if (via) {
            const own = peopleOf(row);
            const roots = own.flatMap((id) => {
              const root = erased.get(id);
              return root === undefined ? [] : [root];
            });
            if (via.when === 'all' ? own.length > 0 && roots.length === own.length : roots.length > 0) {
              hit = true;
              for (const root of roots) erasedRecords.add(root);
            }
          }
          (hit ? outErased : keep).push(row);
        }
        erasedRows += outErased.length;
        // M12-02f: loaded by an earlier run, and erased in the old clinic since. This run cannot take it out again
        if (move && outErased.length > 0 && (await sink.holds?.(tx, outErased)))
          throw new RestoreRefused('source_erased_during_move');
        if (!r.confirm) {
          written += keep.length;
          return;
        }
        await holdMaintenance(tx, r.target);
        const ctx: LoadCtx = {
          move,
          inserted: insertedIds,
          exportRows: rows,
          now: deps.clock.now(),
          correlationId,
          registry: deps.registry,
          erasedRows: outErased,
          ...(sourceChanges ? { sourceChanges } : {}),
        };
        // a refusal of the database: the SQLSTATE and the entity code only, never its message, detail or row
        const loaded = await loading(sink.entity, () => sink.load(tx, keep, ctx));
        if (move) {
          const owners = ownersOf ? keep.map(ownersOf) : [];
          // a visit of several people is kept for the others: one who was erased before is not loaded, so is no late erasure
          for (const id of [
            ...idsIn(keep, sink.erasedRefs),
            ...keep.flatMap(peopleOf),
            ...owners.flatMap((o) => o.people),
          ])
            if (!erased.has(id)) loadedRefs.add(id);
          noteLoadedSenders(loadedSenders, owners, sendersInSource);
        }
        written += loaded.inserted;
        if (loaded.inserted > 0 && runMark) {
          runMark = await stillRunning(tx, runMark, deps.clock);
          const column = VISITS_OF[sink.entity];
          if (column)
            await recordVisitsLoaded(tx, runMark, idsIn(keep, [column]), deps.clock.now(), correlationId);
        }
        const newIds = loaded.ids ?? loaded.changed.map((c) => c.id);
        if (newIds.length > 0) {
          for (const child of children)
            await loading(child.entity, async () => child.loadInto?.(tx, newIds, ctx));
          const list = insertedIds.get(sink.entity) ?? [];
          list.push(...newIds);
          insertedIds.set(sink.entity, list);
        }
        for (const [code, a] of Object.entries(loaded.attention ?? {})) {
          const so = attention[code];
          attention[code] = {
            count: (so?.count ?? 0) + a.count,
            ids: [...new Set([...(so?.ids ?? []), ...a.ids])],
            ...(a.runs || so?.runs ? { runs: [...(so?.runs ?? []), ...(a.runs ?? [])].sort(byDue) } : {}),
            ...(a.roles || so?.roles
              ? { roles: mergeRoles([...(so?.roles ?? []), ...(a.roles ?? [])]) }
              : {}),
          };
        }
        const held = loaded.held ?? [];
        if (held.length > 0) heldForReview[sink.entity] = [...(heldForReview[sink.entity] ?? []), ...held];
        present += loaded.present;
        left += loaded.eligible - loaded.inserted - loaded.present;
        missing += keep.length - loaded.eligible - held.length;
        const entityType = sink.feed;
        if (entityType)
          await recordChanges(
            tx,
            deps.registry,
            deps.clock,
            loaded.changed.map((c) => ({
              entityType,
              entityId: c.id,
              entityVersion: c.version,
              op: 'created' as const,
              origin: 'restore' as const,
            })),
            correlationId,
          );
        // an export of an older schema: the modules' data steps over the rows just inserted (feed origin `migration`)
        for (const step of ownSteps) {
          const n = await loading(sink.entity, () =>
            applyStep(tx, deps, { step, ids: newIds, correlationId }),
          );
          migrated[step.name] = (migrated[step.name] ?? 0) + n;
        }
      });
    }
    perEntity[sink.entity] = written;
    leftOutErased[sink.entity] = erasedRows;
    alreadyPresent[sink.entity] = present;
    leftOut[sink.entity] = left;
    missingReferences[sink.entity] = missing;
  }

  for (const e of rows.keys())
    if (registeredNotRestored[e] !== undefined && notRestored[e] === undefined)
      notRestored[e] = registeredNotRestored[e];
  const loadedEntities = new Set(sinks.map((s) => s.entity));
  const notLoaded = [...rows.keys()]
    .filter((e) => !loadedEntities.has(e) && notRestored[e] === undefined)
    .sort();
  const rebuilt: string[] = [];
  let callList: BookingToCall[] | null = null;
  let marked = false;
  let carried: { entries: number; prints: number } | null = null;
  // counted again now: the old clinic's Page can bring a lead while the load runs
  const leftBehind = move ? await entriesLeft(db, r) : null;
  // M12-02d: read at the end, behind the mark, so a command that ran between the first look and the mark is named too
  const commands = move ? await db.withTenant(r.source, (tx) => commandsAfterExport(tx, r.exportId)) : null;
  if (runMark) {
    // a move: the source's ledger is read once more after the last batch (the source's ledger cannot be read inside the
    // target's transaction). An id erased in the source while the move ran, already loaded: refused, no marker.
    // M12-02f: the erasures are read before that look and copied after it, so an erasure is known here only when nothing of its
    // person was loaded. Copied before, a refused second run would leave a clinic that opens with the person inside.
    if (move) {
      const erasures = await erasuresOfSource(db, r, erasureKeys());
      const all = [...loadedRefs];
      for (let i = 0; i < all.length; i += 5000) {
        const chunk = all.slice(i, i + 5000);
        const late = await db.withTenant(r.source, (tx) => erasedRootsAmong(tx, chunk));
        if (late.size > 0) throw new RestoreRefused('source_erased_during_move');
      }
      if (await db.withTenant(r.source, (tx) => erasedSinceLoaded(tx, loadedSenders)))
        throw new RestoreRefused('source_erased_during_move');
      carried = await copyErasures(db, r, erasureKeys(), erasures, (tx) => holdMaintenance(tx, r.target));
      await refuseErasuresLeft(db, r);
    }
    // the derived data, once, after the last batch: in one target transaction under the maintenance check
    if (rebuilds.length > 0)
      await db.withTenant(r.target, async (tx) => {
        await holdMaintenance(tx, r.target);
        for (const rb of rebuilds) {
          await rb.run(tx, { registry: deps.registry, clock: deps.clock, correlationId, move });
          rebuilt.push(rb.name);
        }
      });
    // before the marker: a run that cannot make the list is not a finished restore, and is run again
    callList = await db.withTenant(r.target, (tx) =>
      bookingsToCall(tx, deps.clock, {
        bookingIds: insertedIds.get('bookings') ?? [],
        attendeeIds: insertedIds.get('booking_attendees') ?? [],
      }),
    );
    marked = await markRestored(db, {
      tenantId: r.target,
      exportId: r.exportId,
      sourceTenantId: r.source,
      mode: r.mode,
      ...(r.operator !== undefined ? { operator: r.operator } : {}),
      ...(r.ticket !== undefined ? { ticket: r.ticket } : {}),
      counts: {
        ...perEntity,
        erased_records_skipped: erasedRecords.size,
        bookings_to_call: callList.length,
        // rows, never people (PADR-042 amendment 1)
        ...(carried
          ? { erasure_entries_copied: carried.entries, erasure_fingerprint_rows_copied: carried.prints }
          : {}),
        // M12-04: what stayed behind unprocessed, and whether the operator accepted it (1) in a move
        ...(waiting
          ? Object.fromEntries(WAITING_CHANNELS.map((c) => [`waiting_${c}`, Number(waiting[c])]))
          : { waiting_not_counted: 1 }),
        ...(leftBehind
          ? { waiting_accepted: r.acceptWaiting ? 1 : 0, entries_left_behind: leftBehind.length }
          : {}),
      },
      run: runMark,
      clock: deps.clock,
    });
    // the marker is written only while the target is still active in maintenance
    if (!marked) {
      const now = await moveMarkOf(db, r.target);
      if (now?.movedTo) throw new RestoreRefused('move_cancelled');
      throw new RestoreRefused(now?.state === 'deleted' ? 'tenant_deleted' : 'not_in_maintenance');
    }
  }
  return {
    mode: r.mode,
    dryRun: !r.confirm,
    perEntity,
    waiting,
    entriesLeft: leftBehind,
    commandsAfterExport: commands,
    skippedErasedIds: erasedRecords.size,
    leftOutErased,
    alreadyPresent,
    leftOut,
    missingReferences,
    heldForReview,
    attention,
    notInExport: sinks.map((s) => s.entity).filter((e) => !rows.has(e)),
    notLoaded,
    notRestored,
    migrated,
    rebuilt,
    callList,
    sourceEnded,
    marked,
  };
}
