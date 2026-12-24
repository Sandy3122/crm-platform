// The one rule for a public key that more than one tenant holds (M12-05, shared since M16-03a by hosted forms and websites).
//
// A key is unique only inside one tenant. A business that is moved to another tenant has the same form or website (the same
// id) in both until the old one is deleted. The old tenant is unknown from the start of the move, the new one until it was
// opened after it: whatever either took in between could be lost. After a cancelled move the old tenant answers again.
// Any other second row (another id, or a tenant that belongs to no move with the other) is a stranger's: nobody is picked.
// Nothing here logs: a key is a credential.
import type { Database, TenantTx } from '../db/index.ts';
import { NEW_IN_MAINTENANCE } from '../tenancy/moved-out.ts';

/** more rows than a business moved a few times can have: ambiguous */
export const MAX_COPIES = 5;

export interface Standing {
  /** false: what this tenant accepts now may never be processed */
  takesEntries: boolean;
  /** the other tenant of its move, as its source or its target */
  others: (string | null)[];
}

/** The caller's own tenant row, inside its transaction (row level security shows no other). */
export async function standingOf(tx: TenantTx): Promise<Standing> {
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select(['moved_to', 'move_source', 'mode_changes'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  return {
    // marked: it never opens again, unless the move is cancelled. The target of a move: only once it was opened, because until
    // then the move can be cancelled and the target deleted. Ordinary maintenance changes nothing: the entry waits for the reopening
    takesEntries:
      t !== undefined &&
      t.moved_to === null &&
      (t.move_source === null || t.mode_changes > NEW_IN_MAINTENANCE),
    others: [t?.moved_to ?? null, t?.move_source ?? null],
  };
}

/**
 * What the copies of one record in several tenants are (M16-05 N2): `one` the copy whose tenant takes entries; `moving` copies
 * of one move of which none takes entries (a move in progress: try again later); `stranger` anything else (another id, too many
 * rows, a tenant that belongs to no move with the others, or more than one copy that takes entries). Read from the router rows
 * and each tenant's own standing only.
 */
export async function judgeCopies<T extends { id: string; tenant_id: string }>(
  db: Database,
  rows: readonly T[],
): Promise<{ kind: 'one'; row: T } | { kind: 'moving' } | { kind: 'stranger' }> {
  if (rows.length > MAX_COPIES || new Set(rows.map((r) => r.id)).size !== 1) return { kind: 'stranger' };
  const copies: { row: T; s: Standing }[] = [];
  // each tenant's own row, read as that tenant
  for (const row of rows) copies.push({ row, s: await db.withTenant(row.tenant_id, standingOf) });
  // a copy in a tenant that belongs to no move with another copy's tenant: a stranger's, so nobody is picked
  const names = (a: (typeof copies)[number], b: (typeof copies)[number]) =>
    a !== b && a.s.others.includes(b.row.tenant_id);
  if (!copies.every((a) => copies.some((b) => names(a, b) || names(b, a)))) return { kind: 'stranger' };
  const left = copies.filter((c) => c.s.takesEntries);
  const one = left[0];
  if (left.length === 1 && one) return { kind: 'one', row: one.row };
  return left.length === 0 ? { kind: 'moving' } : { kind: 'stranger' };
}

/** Of the copies of one record in the tenants of a move, the one whose tenant takes entries; undefined unless exactly one. */
export async function theOneThatTakesEntries<T extends { id: string; tenant_id: string }>(
  db: Database,
  rows: readonly T[],
): Promise<T | undefined> {
  const judged = await judgeCopies(db, rows);
  return judged.kind === 'one' ? judged.row : undefined;
}
