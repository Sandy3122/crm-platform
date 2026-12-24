// What the other tenant of a move received and this one does not have (M12-05): website form entries and Meta leads. Three
// moments, each time by id:
//   * the move: what the old clinic received after its export was asked for, or had not finished by then, processed or not;
//   * the first opening of the new tenant: the one list, each entry once, with what happens to it. A Meta lead mostly comes by
//     itself, with the first sweep (`LeadFates`, src/platform/restore/leads-left.ts). Whoever types such a lead in makes a second one
//     that nothing can recognise, so only what nothing brings is asked about;
//   * a cancel: what the new tenant received and never processed; it can only be offboarded after it.
// The operator says that they are left behind, as for `messages_waiting`. Ids, times and codes only, read under each tenant's own
// row level security. An entry that was processed while the export was being written may be in it all the same: one too many is
// listed rather than one too few.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { moveBeingOpened } from './moved-out.ts';

export interface EntryLeft {
  /** the inbox id, in the tenant that received it */
  id: string;
  /** M16-05a: `lead_webhooks`, deliveries to a lead source (incoming webhook) */
  channel: 'meta_leads' | 'website_forms' | 'lead_webhooks';
  receivedAt: Date;
  /** processed there: it is a Lead in that tenant. Otherwise it waits there and nothing happens with it */
  processed: boolean;
}

/** `sweep`: comes by itself; `maybe_erased`: may come, but its person may have been erased; `by_hand`: nothing brings it */
export type EntryNext = 'sweep' | 'maybe_erased' | 'by_hand';
export interface EntryAtOpening extends EntryLeft {
  next: EntryNext;
}
/** Of every Meta lead the old clinic stored, by inbox id; `none`: it is here, or its person is gone and nothing brings it back. */
export type LeadFates = (
  move: { from: string; to: string },
  opening: Date,
) => Promise<ReadonlyMap<string, Pick<EntryLeft, 'receivedAt' | 'processed'> & { next: EntryNext | 'none' }>>;

const COLUMNS = sql`e.id, e.received_at as "receivedAt", e.processed,
  case e.system when 'meta_leadgen' then 'meta_leads' when 'lead_webhook' then 'lead_webhooks' else 'website_forms' end as channel`;
// an entry with the event type `history` was made by a load to carry its answers (src/platform/inbound/export-sources.ts)
const RECEIVED = sql<boolean>`e.system in ('meta_leadgen', 'hosted_form', 'lead_webhook') and e.event_type <> 'history'`;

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

/**
 * For the target of a move that was never opened: what its old clinic has and it does not. Null for any other tenant. Without
 * `fates` every Meta lead counts as one that nothing brings.
 */
export async function entriesLeftAtOpening(
  db: Database,
  tenantId: string,
  opening: Date,
  fates?: LeadFates,
): Promise<EntryAtOpening[] | null> {
  const from = (await moveBeingOpened(db, tenantId))?.source;
  if (from === undefined) return null;
  const loaded = await db.withTenant(tenantId, (tx) =>
    tx.db.selectFrom('platform.tenant').select('last_restore_export').executeTakeFirst(),
  );
  const exportId = loaded?.last_restore_export;
  const since = exportId ? await db.withTenant(from, (tx) => entriesSinceExport(tx, exportId)) : [];
  const leads = await fates?.({ from, to: tenantId }, opening);
  const out = new Map<string, EntryAtOpening>();
  for (const e of since) {
    const next = leads?.get(e.id)?.next ?? 'by_hand';
    if (next !== 'none') out.set(e.id, { ...e, next });
  }
  // older than the export, and its Lead did not come across all the same
  for (const [id, { next, receivedAt, processed }] of leads ?? [])
    if (next !== 'none') out.set(id, { id, channel: 'meta_leads', receivedAt, processed, next });
  return [...out.values()].sort(
    (a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || (a.id < b.id ? -1 : 1),
  );
}

const CHANNEL_NAME: Readonly<Record<EntryLeft['channel'], string>> = {
  meta_leads: 'Meta lead',
  website_forms: 'website form',
  lead_webhooks: 'incoming webhook',
};
const named = (e: EntryLeft): string =>
  `  ${e.id}  ${CHANNEL_NAME[e.channel]}  received ${e.receivedAt.toISOString()}  ${e.processed ? 'processed there: a Lead in that tenant' : 'NOT processed'}`;

/** For the operator's screen, at the move (`the old clinic`) and at a cancel (`the new tenant`). */
export function entryLines(
  entries: readonly EntryLeft[],
  where: 'the old clinic' | 'the new tenant',
): string[] {
  if (entries.length === 0) return [`website form entries and Meta leads left behind in ${where}: none`];
  const out = [
    `CHECK: ${entries.length} website form entries and Meta leads are only in ${where} (runbook, "Entries left behind"):`,
    ...entries.map(named),
  ];
  if (entries.some((e) => e.channel === 'meta_leads'))
    out.push(
      where === 'the old clinic'
        ? 'Type NO Meta lead in now: the opening of the new tenant (end-maintenance) says which ones come by themselves.'
        : 'Type NO Meta lead in now: when the Page is connected in the old clinic again, its first sweep brings those of the last 48 hours.',
    );
  return out;
}

const NEXT: Readonly<Record<EntryNext, string>> = {
  sweep: 'COMES BY ITSELF with the first sweep after the opening: do not type it in',
  maybe_erased:
    'maybe a person who was erased: the first sweep leaves it out only when their number or e-mail is on record as erased; any other it brings: check the new Leads after the opening',
  by_hand: 'BY HAND: nothing brings it',
};
/** For the operator's screen, at the first opening. */
export function openingLines(entries: readonly EntryAtOpening[]): string[] {
  if (entries.length === 0)
    return ['website form entries and Meta leads of the old clinic that are not here: none'];
  const n = (next: EntryNext) => entries.filter((e) => e.next === next).length;
  return [
    `website form entries and Meta leads of the old clinic that are not here: ${n('by_hand')} by hand, ${n('sweep')} come by themselves, ${n('maybe_erased')} to check (runbook, "Entries left behind")`,
    ...entries.map((e) => `${named(e)}  -> ${NEXT[e.next]}`),
    ...(n('by_hand') > 0
      ? [
          'Copy the list into the ticket. By hand means: after the opening, a Meta lead only when the first sweep has run (one hour) and it is still not there.',
        ]
      : []),
  ];
}
