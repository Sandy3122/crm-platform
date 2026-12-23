// Which Locations are run by Unite, for the read before a clinic reopens (src/platform/restore/unite-read.ts) and for the opening
// itself (reminders-gate.ts). In its own small file, because the opening may import nothing that imports the lifecycle.
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';

/** Audit actions of that read: per Location, and for the whole run. */
export const UNITE_RESTORE_READ = 'unite.restore_read';
export const TENANT_UNITE_READ = 'tenant.unite_read';
/** A restore in place: the export says that Unite ran this Location, and what connected it is lost here (M12-06b). */
const WAS_ON_UNITE = 'unite.restore_was_connected';

/** It counts for this stay in maintenance: a later opening asked about it, and a later restore writes its own. */
const wasNoted = (tx: TenantTx, location = sql.ref('l.id')) => sql<boolean>`exists (
  select 1 from platform.audit_log a join platform.tenant t on t.id = a.tenant_id
   where a.entity_type = 'location' and a.entity_id = ${location} and a.action = ${WAS_ON_UNITE}
     and a.data ->> 'tenant' = ${tx.tenantId} and a.data ->> 'mode_changes' = t.mode_changes::text)`;

/** In the load's own transaction. Without it a clinic whose connection and links are lost looks like one with its own calendar. */
export async function noteWasOnUnite(
  tx: TenantTx,
  locationIds: readonly string[],
  correlationId: string,
): Promise<void> {
  const r = await sql<{ id: string; mode_changes: number }>`
    select l.id, t.mode_changes from platform.location l join platform.tenant t on t.id = l.tenant_id
     where l.id = any(${[...locationIds]}::uuid[]) and not ${wasNoted(tx)} order by l.id`.execute(tx.db);
  for (const { id, mode_changes } of r.rows)
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: WAS_ON_UNITE,
      entityType: 'location',
      entityId: id,
      correlationId,
      data: { tenant: tx.tenantId, mode_changes },
    });
}

/** The Locations noted in this stay that are still not connected. */
export async function lostFromUnite(tx: TenantTx): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select l.id from platform.location l where ${wasNoted(tx)} and ${NOT_CONNECTED} order by l.id`.execute(
    tx.db,
  );
  return r.rows.map((x) => x.id);
}

const NOT_CONNECTED = sql<boolean>`not exists (
  select 1 from platform.location_booking_connection b
   where b.location_id = l.id and b.state = 'active' and b.unite_connection_id is not null)`;

/** The Locations of the transaction's tenant that are connected to Unite. */
export async function boundToUnite(tx: TenantTx): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select location_id as id from platform.location_booking_connection
     where state = 'active' and unite_connection_id is not null
     order by location_id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/**
 * Locations that are not on Unite now although their visits come from there: one of `known`, one that a restore in place found
 * to have lost its connection, or one with a visit still to come that is linked to a Unite appointment. Nothing can compare them, and staff could book over a visit made in Unite.
 */
export async function notOnUnite(tx: TenantTx, now: Date, known: readonly string[]): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select l.id from platform.location l
     where ${NOT_CONNECTED}
       and (l.id = any(${[...known]}::uuid[])
            or ${wasNoted(tx)}
            or exists (select 1 from platform.booking k join platform.booking_external_link x on x.booking_id = k.id
                        where k.location_id = l.id and k.status = 'booked' and k.ends_at > ${now}))
     order by l.id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}
