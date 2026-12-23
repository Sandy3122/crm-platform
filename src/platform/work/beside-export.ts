// Did anything a clinic's export holds change while the export of a move was written (M12-02d, PADR-100 point 6)? The clinic is in
// maintenance, so staff write nothing and no held work is claimed. Two things are left: work a worker took before the maintenance, and
// a claim that was being made at that very moment. Every claim adds 1 to the item's `attempt`, so the export remembers each item with
// its `attempt` at the start and compares them one by one at the end. No clocks: a finished item says nothing about when it was taken.
//
// Counted: every item maintenance holds, and every item that runs in maintenance unless its kind says it is harmless beside an
// export. A kind this process does not know counts.
//
// M12-28: the export of an offboarding asks the same (`closing`). Its own item, and any other export, runs while offboarding without
// running in maintenance, so there every kind counts unless it says it is harmless.
import { sql, type TenantTx } from '../db/index.ts';
import type { WorkRegistry } from './registry.ts';

/** How long after its lease ended an item still counts as held: a move runs on an operator's host, whose clock may be wrong. */
export const LEASE_MARGIN_MS = 15 * 60_000;

export interface FirstLook {
  /** a worker may still hold counted work: wait, and look again */
  held: boolean;
  /** the counted items, and how often each was claimed */
  ids: string[];
  attempts: number[];
}

/** `move`: the clinic is in maintenance; `closing`: it is being offboarded */
export type BesideExport = 'move' | 'closing';

const counted = (registry: WorkRegistry, beside: BesideExport) => {
  const harmless = registry
    .all()
    .filter((k) => k.pause.besideExport === 'harmless')
    .map((k) => k.name);
  return beside === 'closing'
    ? sql<boolean>`(w.kind <> all(${harmless}::text[]))`
    : sql<boolean>`(not w.runs_in_maintenance or w.kind <> all(${harmless}::text[]))`;
};
/** the items that can still be claimed while the export is written */
const runsMeanwhile = (beside: BesideExport) =>
  beside === 'closing' ? sql<boolean>`w.runs_when_offboarding` : sql<boolean>`w.runs_in_maintenance`;
const inAWorkersHands = (now: Date) =>
  sql<boolean>`(w.state = 'claimed' and w.lease_until > ${new Date(now.getTime() - LEASE_MARGIN_MS)})`;

/** One statement, so one moment: what is held, and what the end is compared with. */
export async function firstLook(
  tx: TenantTx,
  registry: WorkRegistry,
  now: Date,
  beside: BesideExport = 'move',
): Promise<FirstLook> {
  const r = await sql<{ id: string; attempt: number; held: boolean }>`
    select w.id, w.attempt, ${inAWorkersHands(now)} as held
      from platform.work_item w
     where ${counted(registry, beside)} and (w.state in ('ready', 'claimed') or ${runsMeanwhile(beside)})`.execute(
    tx.db,
  );
  return {
    held: r.rows.some((x) => x.held),
    ids: r.rows.map((x) => x.id),
    attempts: r.rows.map((x) => x.attempt),
  };
}

/**
 * For the operator's screen: a worker still holds work that maintenance holds back. Needs no list of kinds: an operator's program knows few
 * of them, and would count the harmless ones it does not know.
 */
export async function heldWorkInHands(tx: TenantTx, now: Date): Promise<boolean> {
  const r = await sql<{ held: boolean }>`
    select exists (select 1 from platform.work_item w
                    where not w.runs_in_maintenance and ${inAWorkersHands(now)}) as held`.execute(tx.db);
  return r.rows[0]?.held === true;
}

/**
 * Whether no counted work ran since `first`: each item is still there with the same `attempt` (a missing one counts as changed), none
 * is in a worker's hands, and no new item that may run meanwhile (in maintenance; while offboarding for `closing`) was taken. A new item that is held was never taken.
 */
export async function sameSince(
  tx: TenantTx,
  registry: WorkRegistry,
  first: FirstLook,
  now: Date,
  beside: BesideExport = 'move',
): Promise<boolean> {
  const before = sql`unnest(${first.ids}::uuid[], ${first.attempts}::int[]) as b(id, attempt)`;
  const r = await sql<{ changed: boolean }>`
    select exists (select 1 from ${before} left join platform.work_item w on w.id = b.id
                    where w.id is null or w.attempt <> b.attempt)
        or exists (select 1 from platform.work_item w where ${counted(registry, beside)} and ${inAWorkersHands(now)})
        or exists (select 1 from platform.work_item w
                    where ${counted(registry, beside)} and ${runsMeanwhile(beside)} and w.attempt > 0
                      and w.id not in (select b.id from ${before})) as changed`.execute(tx.db);
  return r.rows[0]?.changed === false;
}
