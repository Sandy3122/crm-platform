// What the other tenant of a move received and this one does not have (M12-05): website form entries and Meta leads. Three
// moments, each time by id, because nothing brings them over by itself:
//   * the move: what the old clinic received after its export was asked for, or had not finished by then, processed or not;
//   * the opening of the new tenant: the same again, for what came in the meantime;
//   * a cancel: what the new tenant received and never processed; it can only be offboarded after it.
// The operator says that they are left behind, as for `messages_waiting`. Ids, times and codes only, read under each tenant's own
// row level security. An entry that was processed while the export was being written may be in it all the same: one too many is
// listed rather than one too few.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { moveMarkOf, NEW_IN_MAINTENANCE } from './moved-out.ts';

export interface EntryLeft {
  /** the inbox id, in the tenant that received it */
  id: string;
  channel: 'meta_leads' | 'website_forms';
  receivedAt: Date;
  /** processed there: it is a Lead in that tenant. Otherwise it waits there and nothing happens with it */
  processed: boolean;
}

const COLUMNS = sql`e.id, e.received_at as "receivedAt", e.processed,
  case e.system when 'meta_leadgen' then 'meta_leads' else 'website_forms' end as channel`;
// an entry with the event type `history` was made by a load to carry its answers (src/platform/inbound/export-sources.ts)
const RECEIVED = sql<boolean>`e.system in ('meta_leadgen', 'hosted_form') and e.event_type <> 'history'`;

/** What the caller's tenant received or finished after this export of its own was asked for, and what still waits. */
export async function entriesSinceExport(tx: TenantTx, exportId: string): Promise<EntryLeft[]> {
  const r = await sql<EntryLeft>`
    select ${COLUMNS}
      from inbound.inbox e
     where ${RECEIVED}
       and (not e.processed or exists (
         select 1 from platform.tenant_export x
          where x.id = ${exportId}::uuid and greatest(e.received_at, e.processed_at) >= x.requested_at))
     order by e.received_at, e.id`.execute(tx.db);
  return r.rows;
}

/** What the caller's tenant received and never processed. */
export async function entriesHeld(tx: TenantTx): Promise<EntryLeft[]> {
  const r = await sql<EntryLeft>`
    select ${COLUMNS} from inbound.inbox e where ${RECEIVED} and not e.processed order by e.received_at, e.id`.execute(
    tx.db,
  );
  return r.rows;
}

/** For the target of a move that was never opened: what its old clinic has and it does not. Empty for any other tenant. */
export async function entriesLeftAtOpening(db: Database, tenantId: string): Promise<EntryLeft[]> {
  const mark = await moveMarkOf(db, tenantId);
  const source = mark?.moveSource;
  if (!mark || !source || mark.movedTo !== null || mark.modeChanges !== NEW_IN_MAINTENANCE) return [];
  const loaded = await db.withTenant(tenantId, (tx) =>
    tx.db.selectFrom('platform.tenant').select('last_restore_export').executeTakeFirst(),
  );
  const exportId = loaded?.last_restore_export;
  return exportId ? db.withTenant(source, (tx) => entriesSinceExport(tx, exportId)) : [];
}

/** For the operator's screen. */
export function entryLines(entries: readonly EntryLeft[], where: string): string[] {
  if (entries.length === 0) return [`website form entries and Meta leads left behind in ${where}: none`];
  return [
    `CHECK: ${entries.length} website form entries and Meta leads are only in ${where} and do NOT come over (runbook, "Entries left behind"):`,
    ...entries.map(
      (e) =>
        `  ${e.id}  ${e.channel === 'meta_leads' ? 'Meta lead' : 'website form'}  received ${e.receivedAt.toISOString()}  ${e.processed ? 'processed there: a Lead in that tenant' : 'NOT processed'}`,
    ),
  ];
}
