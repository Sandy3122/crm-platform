// The migration-origin writer (M11-13; PADR-021 step 4, A5 (1), PADR-043 origins). A tenant export written by an older
// schema than the target database's is loaded as it was written, then upgraded by the data steps the modules declare for
// the schema versions in between. Each step changes the loaded rows of ONE entity type inside the target tenant's
// transaction, and every row it changed gets one change-feed entry with origin `migration` (op `updated`). No business
// event, no send, no automation item: `migration` is one of the origins the event bus refuses (NON_EVENT_ORIGINS).
//
// No module declares a step today (the export format has not changed since M11-11). The seam is real and tested: the
// composition root hands the steps over with useDataMigrations, the way it hands over the sinks; a test registers a
// test-only step through the same call.
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { type FeedEntityType, recordChanges } from '../feed/index.ts';
import { isUuid } from '../ids.ts';
import type { WorkRegistry } from '../work/index.ts';
import type { RestoreSink } from './core.ts';

const CODE = /^[a-z][a-z0-9_.]{0,63}$/;
const BATCH = 500;

export interface DataMigrationStep {
  /** a short code (lowercase letters, digits, `_` and `.`): it names the step in the restore report */
  name: string;
  /** the schema version that needs the step: an export written by a LOWER schema version gets it */
  since: number;
  /** the entity code of the loaded rows it upgrades (an entity type with a change-feed type) */
  entity: string;
  feed: FeedEntityType;
  /**
   * The OTHER entity codes whose rows `apply` reads; [] when it reads only the rows it is given. Each must load in an
   * earlier stage: a later one is not there yet, and the step would upgrade by half the data without an error.
   */
  reads: readonly string[];
  /**
   * Upgrades the given rows in the caller's tenant transaction and returns the id and NEW version of every row it
   * changed (a row it leaves alone is not returned, so it gets no feed entry). It runs in the transaction that inserted
   * the rows (M12-02h): it sees these rows and what loaded before them, never rows of a later stage.
   */
  apply(tx: TenantTx, ids: readonly string[]): Promise<{ id: string; version: number }[]>;
}

let registeredSteps: DataMigrationStep[] = [];

function check(steps: readonly DataMigrationStep[]): DataMigrationStep[] {
  const seen = new Set<string>();
  for (const s of steps) {
    if (!CODE.test(s.name)) throw new Error(`data migration step: bad name ${JSON.stringify(s.name)}`);
    if (!Number.isSafeInteger(s.since) || s.since < 1)
      throw new Error(`data migration step ${s.name}: bad since`);
    if (seen.has(s.name)) throw new Error(`data migration step ${s.name} declared twice`);
    seen.add(s.name);
  }
  return [...steps].sort((a, b) => a.since - b.since || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The composition root hands over every module's data steps (none today). Called again: the list is replaced. */
export function useDataMigrations(steps: readonly DataMigrationStep[]): void {
  registeredSteps = check(steps);
}

/** The steps an export of `exportSchema` needs on a database of `targetSchema`, oldest first. */
export function dataMigrationsFor(
  exportSchema: number,
  targetSchema: number,
  steps: readonly DataMigrationStep[] = registeredSteps,
): DataMigrationStep[] {
  return check(steps).filter((s) => exportSchema < s.since && s.since <= targetSchema);
}

/** Before the first write: each step upgrades an entity type that is loaded, and reads only what is loaded before it. */
export function checkStepOrder(steps: readonly DataMigrationStep[], sinks: readonly RestoreSink[]): void {
  for (const step of steps) {
    const own = sinks.find((s) => s.entity === step.entity);
    if (!own?.feed || own.feed !== step.feed) throw new Error(`data step ${step.name}: entity not loaded`);
    for (const entity of step.reads) {
      const read = sinks.find((s) => s.entity === entity);
      if (!read || read.stage >= own.stage)
        throw new Error(
          `data step ${step.name}: ${entity} must load in an earlier stage than ${step.entity}`,
        );
    }
  }
}

export interface DataMigrationDeps {
  db: Database;
  clock: Clock;
  /** a registry holding the feed sequencer kind */
  registry: WorkRegistry;
}

/**
 * Runs one data step over at most 500 rows in the caller's tenant transaction (the restore: the one that inserted them, so
 * a load that stops never leaves a row without its steps, M12-02h). Every changed row gets one feed entry with origin
 * `migration`. Returns how many rows the step changed.
 */
export async function applyStep(
  tx: TenantTx,
  deps: Omit<DataMigrationDeps, 'db'>,
  input: { step: DataMigrationStep; ids: readonly string[]; correlationId: string },
): Promise<number> {
  const { step } = input;
  if (input.ids.length === 0) return 0;
  const rows = await step.apply(tx, input.ids);
  const asked = new Set(input.ids);
  // a step may only report rows it was given: anything else would put a stranger's id in the feed
  for (const r of rows)
    if (!asked.has(r.id)) throw new Error(`data migration step ${step.name}: unknown row`);
  await recordChanges(
    tx,
    deps.registry,
    deps.clock,
    rows.map((r) => ({
      entityType: step.feed,
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated' as const,
      origin: 'migration' as const,
    })),
    input.correlationId,
  );
  return rows.length;
}

/** Runs one data step over the given rows of tenant `tenantId`, in batches of 500, each in its own tenant transaction. */
export async function applyDataMigration(
  deps: DataMigrationDeps,
  input: { tenantId: string; step: DataMigrationStep; ids: readonly string[]; correlationId: string },
): Promise<number> {
  const { step, correlationId } = input;
  check([step]);
  if (!isUuid(input.tenantId)) throw new Error('data migration: tenant id must be a uuid');
  const ids = input.ids.filter((id) => isUuid(id));
  let changed = 0;
  for (let i = 0; i < ids.length; i += BATCH)
    changed += await deps.db.withTenant(input.tenantId, (tx) =>
      applyStep(tx, deps, { step, ids: ids.slice(i, i + BATCH), correlationId }),
    );
  return changed;
}
