// The tenant side of the restore tool (M11-12; PADR-021, PADR-030): the tenant's state and mode for the tool's checks,
// and the restore marker. Both use the platform roles, so they live here (the provisioning and dispatcher transactions
// open only in src/platform/tenancy and src/platform/work).
//
// The marker is written by the provisioning role (column grant on last_restore_at and last_restore_export, migration
// 000069), with ONE audit row `tenant.restored` in the same transaction: ids, codes and counts only.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { lifecycleLock } from './lifecycle-lock.ts';

export type TenantStateName = 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';

/** The tenant's state and mode, read as the dispatcher (id, state and mode only); null when no such tenant exists. */
export async function tenantStateAndMode(
  db: Database,
  tenantId: string,
): Promise<{ state: TenantStateName; mode: 'normal' | 'maintenance' } | null> {
  if (!isUuid(tenantId)) return null;
  const row = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select(['state', 'mode']).where('id', '=', tenantId).executeTakeFirst(),
  );
  return row ? { state: row.state, mode: row.mode } : null;
}

export interface RestoreMarkerInput {
  /** the tenant the export was loaded into */
  tenantId: string;
  /** the export that was loaded (an id) */
  exportId: string;
  /** the tenant the export came from (the same id for a restore, the source for a move) */
  sourceTenantId: string;
  mode: 'restore' | 'move';
  /** the operator's handle and the ticket (short codes), when the operator tool gives them */
  operator?: string;
  ticket?: string;
  /** rows written per entity code, and the other counts of the run: numbers only */
  counts: Record<string, number>;
  /** M12-02b: the run and its last own start (`beginRestoreRun`), so the run counts as finished */
  run: RestoreRunMark;
  clock: Clock;
}

/**
 * Writes the restore marker on the tenant and ONE audit row, in one provisioning transaction. Answers false when the row
 * could not be written (the tenant is no longer active in maintenance, or its move was cancelled): the caller refuses.
 * For a move it also records that the whole load finished (M12-02a), which is what lets the target be opened.
 */
export async function markRestored(db: Database, input: RestoreMarkerInput): Promise<boolean> {
  const now = input.clock.now();
  return db.withProvisioner(input.tenantId, async (tx) => {
    await lifecycleLock(tx, input.tenantId, 'shared');
    const r = await sql`
      update platform.tenant set last_restore_at = ${now}, last_restore_export = ${input.exportId}::uuid
             ${input.mode === 'move' ? sql`, move_loaded_at = coalesce(move_loaded_at, ${now})` : sql``}
       where id = ${input.tenantId} and state = 'active' and mode = 'maintenance' and moved_out_at is null
         ${input.mode === 'move' ? sql`and move_source = ${input.sourceTenantId}::uuid` : sql``}
      returning id`.execute(tx.db);
    if (r.rows.length !== 1) return false;
    const data: Record<string, AuditValue> = {
      ...(input.operator !== undefined ? { operator: input.operator } : {}),
      ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
      mode: input.mode,
      export_id: input.exportId,
      source_tenant: input.sourceTenantId,
      run: input.run.runId,
      restores: input.run.restores,
      // the same time as `last_restore_at`: `loadsBegun` tells by it whether audit rows were lost
      finished_at: now.toISOString(),
    };
    for (const [k, v] of Object.entries(input.counts)) data[`n_${k}`.slice(0, 64)] = v;
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'tenant.restored',
      entityType: 'tenant',
      entityId: input.tenantId,
      correlationId: uuidv7(),
      data,
    });
    return true;
  });
}

// ---- M12-02b: a load that has begun -------------------------------------------------------------------------------------
// The marker above says that a load FINISHED. A comparison with Unite must also know that one BEGAN: from its first batch on,
// old visits can be in the tenant. Each run writes an audit row `tenant.restore_started` before its first batch, and once more
// when a batch of it writes after another run began. "How many began" is a count that only grows: compared for equality it
// answers "was anything loaded since", with no clock.

const STARTED = 'tenant.restore_started';
/** An operator gave a stopped run up. It counts as a load: what was compared before it is no longer valid. */
const ABANDONED = 'tenant.restore_abandoned';

export interface RestoreRunMark {
  runId: string;
  exportId: string;
  sourceTenantId: string;
  /** how many loads had begun in the tenant right after this run's own last start */
  restores: number;
  modeChanges: number;
}

/** How many loads began in this tenant, ever (a move copies audit rows: they name the old tenant and do not count). */
export async function restoresBegun(tx: TenantTx): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId}
       and action in (${STARTED}, ${ABANDONED})`.execute(tx.db);
  return r.rows[0]?.n ?? 0;
}

export interface LoadsBegun {
  loads: number;
  modeChanges: number;
  lastRestoreAt: Date | null;
  /** false: audit rows of loads are missing (the count, their numbers and the tenant's last restore do not fit) */
  agree: boolean;
}

export async function loadsBegun(tx: TenantTx): Promise<LoadsBegun> {
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select(['mode_changes', 'last_restore_at'])
    .executeTakeFirstOrThrow();
  const lastRestoreAt = t.last_restore_at ? new Date(t.last_restore_at) : null;
  const r = await sql<{ n: number; top: number; finished: boolean }>`
    select count(*) filter (where action in (${STARTED}, ${ABANDONED}))::int as n,
           coalesce(max((data ->> 'restores')::int) filter (where action in (${STARTED}, ${ABANDONED})), 0) as top,
           coalesce(bool_or(action = 'tenant.restored'
                            and data ->> 'finished_at' = ${lastRestoreAt?.toISOString() ?? ''}), false) as finished
      from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId}
       and action in (${STARTED}, ${ABANDONED}, 'tenant.restored')`.execute(tx.db);
  const { n = 0, top = 0, finished = false } = r.rows[0] ?? {};
  return {
    loads: n,
    modeChanges: t.mode_changes,
    lastRestoreAt,
    agree: n === top && (lastRestoreAt === null || finished),
  };
}

const modeChangesOf = async (tx: TenantTx): Promise<number> =>
  (await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow()).mode_changes;

/** Call it under the lifecycle lock and the maintenance check of a batch, before the run's first write. */
export async function beginRestoreRun(
  tx: TenantTx,
  run: Pick<RestoreRunMark, 'runId' | 'exportId' | 'sourceTenantId'>,
): Promise<RestoreRunMark> {
  const mark = { ...run, restores: (await restoresBegun(tx)) + 1, modeChanges: await modeChangesOf(tx) };
  await audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: STARTED,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: run.runId,
    data: {
      run: run.runId,
      export_id: run.exportId,
      source_tenant: run.sourceTenantId,
      restores: mark.restores,
      mode_changes: mark.modeChanges,
    },
  });
  return mark;
}

/**
 * After a batch that wrote rows, in its transaction: another run began meanwhile, or the clinic was opened and closed again,
 * so somebody may have compared the tenant with Unite without these rows. The run begins once more.
 */
export async function stillThisRun(tx: TenantTx, mark: RestoreRunMark): Promise<RestoreRunMark> {
  const same = (await restoresBegun(tx)) === mark.restores && (await modeChangesOf(tx)) === mark.modeChanges;
  return same ? mark : beginRestoreRun(tx, mark);
}

export interface UnfinishedRun {
  runId: string;
  exportId: string;
}

/** Row `f` ends the run that began with row `s`: a load of the same export finished, or an operator gave the run up. */
const ENDS_RUN = sql`f.entity_type = 'tenant' and f.entity_id = s.entity_id
            and (f.data ->> 'restores')::int >= (s.data ->> 'restores')::int
            and ((f.action = 'tenant.restored' and f.data ->> 'export_id' = s.data ->> 'export_id'
                  and f.data ->> 'source_tenant' = s.data ->> 'source_tenant')
                 or (f.action = ${ABANDONED} and f.data ->> 'run' = s.data ->> 'run'))`;

/**
 * The loads that began in this stay in maintenance and have not finished. A stopped run is finished by running the same export
 * again, or given up (`abandonRestoreRun`). Runs of an earlier stay do not count: they can write no more without beginning again.
 */
export async function unfinishedRuns(tx: TenantTx): Promise<UnfinishedRun[]> {
  const r = await sql<UnfinishedRun>`
    select s.data ->> 'run' as "runId", s.data ->> 'export_id' as "exportId" from platform.audit_log s
     where s.entity_type = 'tenant' and s.entity_id = ${tx.tenantId} and s.action = ${STARTED}
       and s.data ->> 'mode_changes' = ${String(await modeChangesOf(tx))}
       and not exists (
         select 1 from platform.audit_log f where ${ENDS_RUN})
     group by 1, 2 order by 1`.execute(tx.db);
  return r.rows;
}
export const restoreUnfinished = async (tx: TenantTx): Promise<boolean> =>
  (await unfinishedRuns(tx)).length > 0;

/** Give a stopped run up. If it is still alive after all, its next batch begins it again and it is unfinished once more. */
export async function abandonRestoreRun(
  tx: TenantTx,
  run: UnfinishedRun & { operator: string; ticket: string },
): Promise<void> {
  await audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: ABANDONED,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: run.runId,
    data: {
      operator: run.operator,
      ticket: run.ticket,
      run: run.runId,
      export_id: run.exportId,
      restores: (await restoresBegun(tx)) + 1,
      mode_changes: await modeChangesOf(tx),
    },
  });
}

/**
 * Between which ids each load wrote: from its first start to the first end after its last one, its own or that of the run that finished it.
 * The database makes the ids of audit rows and of feed entries, in the order of time, so a reader finds what a load wrote through the
 * primary key and not by reading the whole feed.
 */
export async function loadSpans(tx: TenantTx): Promise<{ from: string; to: string }[]> {
  // the last own start: a run that went on after another one had finished began again, in the batch that wrote (`stillThisRun`)
  const r = await sql<{ from: string; to: string }>`
    select s.first as "from", coalesce((
             select f.id from platform.audit_log f where f.id > s.id and ${ENDS_RUN}
              order by f.id limit 1), 'ffffffff-ffff-ffff-ffff-ffffffffffff') as "to"
      from (select distinct on (data ->> 'run') id, entity_id, data,
                   first_value(id) over (partition by data ->> 'run' order by id) as first
              from platform.audit_log
             where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${STARTED}
             order by data ->> 'run', id desc) s
     order by 1 desc`.execute(tx.db);
  return r.rows;
}

/** The stay in maintenance (`mode_changes`) in which something was last loaded; null: never. */
export async function lastRestoreStay(tx: TenantTx): Promise<number | null> {
  const r = await sql<{ stay: number | null }>`
    select max((data ->> 'mode_changes')::int) as stay from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${STARTED}`.execute(tx.db);
  return r.rows[0]?.stay ?? null;
}
