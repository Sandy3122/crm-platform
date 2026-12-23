// The request of an export: its row and its work item, in the caller's transaction. Two ways in, one function that writes.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { checkCap, enforce } from '../limits/index.ts';
import { limitsIn } from '../limits/resolver.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import { countExportsToday, TENANT_EXPORT_KIND } from './core.ts';

interface Deps {
  registry: WorkRegistry;
  clock: Clock;
}
interface Requested {
  id: string;
  requestedAt: Date;
}

/** One request at a time in the caller's tenant, to the end of the transaction. Taking it again in the same one is free. */
export async function exportRequestLock(tx: TenantTx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('tenant-export:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
}

async function insertExport(
  tx: TenantTx,
  deps: Deps,
  input: { membershipId: string; correlationId: string; requestedAt: Date },
  forMove: boolean,
): Promise<Requested> {
  const row = await tx.db
    .insertInto('platform.tenant_export')
    .values({ requested_by: input.membershipId, requested_at: input.requestedAt })
    .returning('id')
    .executeTakeFirstOrThrow();
  await enqueue(tx, deps.registry, deps.clock, {
    kind: TENANT_EXPORT_KIND,
    correlationId: input.correlationId,
    refType: 'tenant_export',
    refId: row.id,
    // the delivery fence re-checks this person's Membership and export.run when the result is handed over
    membershipId: input.membershipId,
    ...(forMove ? { runsInMaintenance: true } : {}),
  });
  return { id: row.id, requestedAt: input.requestedAt };
}

/**
 * Queues an export for `membershipId`, inside the request's transaction. The plan's `exports_per_day` is checked first,
 * under a per-tenant lock held to the end of the transaction, so two requests at once cannot both take the last one
 * (the later waits, then counts the earlier). Refused: 403 plan_limit_reached (field exports_per_day), nothing written.
 */
export async function requestExport(
  tx: TenantTx,
  deps: Deps,
  input: { membershipId: string; correlationId: string },
): Promise<Requested> {
  const now = deps.clock.now();
  await exportRequestLock(tx);
  enforce(checkCap(await limitsIn(tx), 'exports_per_day', await countExportsToday(tx, now), 1));
  return insertExport(tx, deps, { ...input, requestedAt: now }, false);
}

/**
 * The export a move needs, made while the clinic is in maintenance (M12-02d, PADR-100). Only `restore/move-export.ts` calls it, and it
 * is not in this module's index: its work item runs in maintenance, and the plan's `exports_per_day` counts it but never refuses it,
 * because a clinic must not stay closed for a plan limit.
 */
export async function requestExportForMove(
  tx: TenantTx,
  deps: Deps,
  input: { membershipId: string; correlationId: string; requestedAt: Date },
): Promise<Requested> {
  await exportRequestLock(tx);
  return insertExport(tx, deps, input, true);
}
