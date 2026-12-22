// The restore and the move of a tenant export (M11-12; PADR-021 steps 1, 4 and 6, PADR-030, PADR-029).
//
//   restoreTenant: tenant T's own export back into T, which must be in maintenance (an operator put it there, M11-08).
//   moveTenant:    tenant S's export into tenant N, a NEW tenant made by the one provisioning command and put in
//                  maintenance; never S itself. S must be in maintenance or suspended (source_live), and its erasure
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
//   5. the restore marker on the target tenant and one audit row (`tenant.restored`, ids and counts only).
// A dry run (confirm false) does 1-3 and counts the rows each entity would load (less the erased ones); it writes nothing.
//
// Derived data (search rows, the typed index, rollups, the service relationship projection) is not rebuilt here: part 2
// (M11-13) rebuilds it.
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import {
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSION,
  type ExportManifest,
  exportPrefix,
  MANIFEST_NAME,
  readExport,
} from '../export/core.ts';
import { recordChanges } from '../feed/index.ts';
import { type Files, FilesError } from '../files/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { erasedRootsAmong } from '../retention/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { markRestored, tenantStateAndMode } from '../tenancy/restore-marker.ts';
import type { WorkRegistry } from '../work/index.ts';
import { checkSinks, type LoadResult, RestoreRefused, type RestoreSink } from './core.ts';

export const RESTORE_BATCH_SIZE = 500;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ENTITY = /^[a-z][a-z0-9_]{0,62}$/;

let registeredSinks: RestoreSink[] = [];

/**
 * The composition root hands the restore every entity type it loads (the platform's and each module's sinks), the same
 * way it hands the export its sources; the platform never imports a module. Called again with the same list: no change.
 */
export function useRestoreSinks(sinks: readonly RestoreSink[]): void {
  registeredSinks = checkSinks(sinks);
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
}

interface Actor {
  /** false: a dry run (checks and counts only) */
  confirm: boolean;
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
  /** per entity code: rows already in the target (same id), left as they are */
  alreadyPresent: Record<string, number>;
  /** per entity code: rows not loaded because a record they reference is not in the target */
  missingReferences: Record<string, number>;
  /** entity types in the export that this part does not load (M11-13) */
  notLoaded: string[];
  /** the restore marker was written (false on a dry run) */
  marked: boolean;
}

/** Loads tenant `tenantId`'s own export back into it (the tenant must be in maintenance). */
export function restoreTenant(
  deps: RestoreDeps,
  input: Actor & { tenantId: string; exportId: string },
): Promise<RestoreReport> {
  return run(deps, { ...input, mode: 'restore', source: input.tenantId, target: input.tenantId });
}

/** Loads tenant `fromTenantId`'s export into the new tenant `toTenantId` (in maintenance; never the source itself). */
export function moveTenant(
  deps: RestoreDeps,
  input: Actor & { fromTenantId: string; exportId: string; toTenantId: string },
): Promise<RestoreReport> {
  return run(deps, { ...input, mode: 'move', source: input.fromTenantId, target: input.toTenantId });
}

interface Run extends Actor {
  mode: 'restore' | 'move';
  source: string;
  target: string;
  exportId: string;
}

async function checkTenants(db: Database, r: Run): Promise<void> {
  if (r.mode === 'move' && r.source === r.target) throw new RestoreRefused('same_tenant');
  const source = await tenantStateAndMode(db, r.source);
  const target = r.mode === 'move' ? await tenantStateAndMode(db, r.target) : source;
  if (!source || !target) throw new RestoreRefused('unknown_tenant');
  if (source.state === 'deleted' || target.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  // maintenance exists only while active (M11-08), and the provisioning role marks only an active tenant
  if (target.state !== 'active' || target.mode !== 'maintenance')
    throw new RestoreRefused('not_in_maintenance');
  // a move reads a source nobody changes meanwhile: in maintenance (writes refused) or suspended (isolation review)
  if (r.mode === 'move' && !(source.state === 'suspended' || source.mode === 'maintenance'))
    throw new RestoreRefused('source_live');
}

/**
 * In every target batch transaction, before it writes: the lifecycle lock (shared; a lifecycle command takes it
 * exclusive), then the target's state and mode once more. Maintenance cannot end while the batch writes.
 */
async function holdMaintenance(tx: TenantTx, tenantId: string): Promise<void> {
  await lifecycleLock(tx, tenantId, 'shared');
  const now = await tx.db.selectFrom('platform.tenant').select(['state', 'mode']).executeTakeFirst();
  if (!now || now.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  if (now.state !== 'active' || now.mode !== 'maintenance') throw new RestoreRefused('not_in_maintenance');
}

/** A database error's SQLSTATE (five characters), or undefined for anything else. */
const sqlstateOf = (e: unknown): string | undefined => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c) ? c : undefined;
};

/** Reads and verifies the whole export before anything is written: the rows of each entity type. */
async function checkExport(
  db: Database,
  files: Files,
  r: Run,
): Promise<Map<string, Record<string, unknown>[]>> {
  const record = isUuid(r.exportId)
    ? await db.withTenant(r.source, (tx) => readExport(tx, r.exportId))
    : undefined;
  if (record?.state !== 'done' || !record.manifest) throw new RestoreRefused('export_not_found');
  const manifest: ExportManifest = record.manifest;
  const prefix = exportPrefix(r.exportId);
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
    manifest.format_version !== EXPORT_FORMAT_VERSION ||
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
  return rows;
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

const idsIn = (rows: readonly Record<string, unknown>[], columns: readonly string[]): string[] => {
  const ids = new Set<string>();
  for (const r of rows)
    for (const c of columns) {
      const v = r[c];
      if (typeof v === 'string' && isUuid(v)) ids.add(v);
    }
  return [...ids];
};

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

  await checkTenants(db, r);
  if (!deps.files) throw new RestoreRefused('files_unavailable');
  const rows = await checkExport(db, deps.files, r);
  // a row may carry only its entity's exported columns (never tenant_id or anything else): checked before any write
  for (const sink of sinks) {
    if (!sink.columns) continue;
    const allowed = new Set(sink.columns);
    for (const row of rows.get(sink.entity) ?? [])
      for (const k of Object.keys(row)) if (!allowed.has(k)) throw new RestoreRefused('export_mismatch');
  }

  const move = r.mode === 'move';
  const correlationId = uuidv7();
  /** the erased records met (ledger record ids); counted, never reported */
  const erasedRecords = new Set<string>();
  /** every id a loaded row names in an erasure-checked column (a move re-checks them against the source at the end) */
  const loadedRefs = new Set<string>();
  const perEntity: Record<string, number> = {};
  const alreadyPresent: Record<string, number> = {};
  const missingReferences: Record<string, number> = {};
  for (const sink of sinks) {
    let all = rows.get(sink.entity) ?? [];
    if (sink.selfRef) all = parentFirst(all, sink.selfRef);
    let written = 0;
    let present = 0;
    let missing = 0;
    for (let i = 0; i < all.length; i += batchSize) {
      const batch = all.slice(i, i + batchSize);
      const ids = idsIn(batch, sink.erasedRefs);
      // the source's ledger first, in its own transaction (never one inside another)
      const sourceErased =
        move && ids.length > 0
          ? await db.withTenant(r.source, (tx) => erasedRootsAmong(tx, ids))
          : new Map<string, string>();
      await db.withTenant(r.target, async (tx) => {
        const erased = ids.length > 0 ? await erasedRootsAmong(tx, ids) : new Map<string, string>();
        for (const [id, root] of sourceErased) if (!erased.has(id)) erased.set(id, root);
        const keep: Record<string, unknown>[] = [];
        for (const row of batch) {
          let hit = false;
          for (const c of sink.erasedRefs) {
            const v = row[c];
            const root = typeof v === 'string' ? erased.get(v) : undefined;
            if (root !== undefined) {
              hit = true;
              erasedRecords.add(root);
            }
          }
          if (!hit) keep.push(row);
        }
        if (!r.confirm) {
          written += keep.length;
          return;
        }
        await holdMaintenance(tx, r.target);
        let loaded: LoadResult;
        try {
          loaded = await sink.load(tx, keep, { move });
        } catch (e) {
          // the database refused the batch: the SQLSTATE and the entity code only, never its message, detail or row
          const state = sqlstateOf(e);
          if (state) throw new RestoreRefused('load_failed', sink.entity, state);
          throw e;
        }
        if (move) for (const id of idsIn(keep, sink.erasedRefs)) loadedRefs.add(id);
        written += loaded.inserted;
        present += loaded.eligible - loaded.inserted;
        missing += keep.length - loaded.eligible;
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
      });
    }
    perEntity[sink.entity] = written;
    alreadyPresent[sink.entity] = present;
    missingReferences[sink.entity] = missing;
  }

  const loadedEntities = new Set(sinks.map((s) => s.entity));
  const notLoaded = [...rows.keys()].filter((e) => !loadedEntities.has(e)).sort();
  let marked = false;
  if (r.confirm) {
    // a move: the source's ledger is read once more after the last batch (the source's ledger cannot be read inside the
    // target's transaction). An id erased in the source while the move ran, already loaded: refused, no marker.
    if (move) {
      const all = [...loadedRefs];
      for (let i = 0; i < all.length; i += 5000) {
        const chunk = all.slice(i, i + 5000);
        const late = await db.withTenant(r.source, (tx) => erasedRootsAmong(tx, chunk));
        if (late.size > 0) throw new RestoreRefused('source_erased_during_move');
      }
    }
    marked = await markRestored(db, {
      tenantId: r.target,
      exportId: r.exportId,
      sourceTenantId: r.source,
      mode: r.mode,
      ...(r.operator !== undefined ? { operator: r.operator } : {}),
      ...(r.ticket !== undefined ? { ticket: r.ticket } : {}),
      counts: { ...perEntity, erased_records_skipped: erasedRecords.size },
      clock: deps.clock,
    });
    // the marker is written only while the target is still active in maintenance
    if (!marked) {
      const now = await tenantStateAndMode(db, r.target);
      throw new RestoreRefused(now?.state === 'deleted' ? 'tenant_deleted' : 'not_in_maintenance');
    }
  }
  return {
    mode: r.mode,
    dryRun: !r.confirm,
    perEntity,
    skippedErasedIds: erasedRecords.size,
    alreadyPresent,
    missingReferences,
    notLoaded,
    marked,
  };
}
