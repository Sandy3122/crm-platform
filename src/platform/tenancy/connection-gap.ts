// The gap of a move (M12-02e; PADR-021, 048): between the release of the old clinic's WhatsApp numbers and Meta Pages and their
// connection in the new tenant, nobody receives what patients write. The new tenant stays closed until an operator has confirmed
// that somebody looked for those messages.
//
// There is no table for it: the facts are audit rows of the TARGET tenant (append-only, ids, counts and times only), written by
// src/platform/restore. A move can copy audit rows of the old clinic into the new one: those name the old tenant as their
// entity, so only rows about this very tenant count.
//
// "Open" compares what was released with what was confirmed, never the order of two rows: a release that goes on after a
// confirmation names more connections than were confirmed, and the gap is open again.
//
// The target of a move opens for the first time only when one of three things is recorded here: everything was released and the gap
// was confirmed; everything was given up by name; or the old clinic had nothing to release. What was given up and is still
// connected in the old clinic must be named once more. Later maintenance of the same tenant is not concerned. No row at all means that nobody ran the release,
// and an opened target could never get the number any more: it would stay with the closed old clinic until its deletion.
import { type AuditValue, audit } from '../audit/index.ts';
import type { TenantTx } from '../db/index.ts';

export const GAP_STARTED = 'tenant.connection_gap_started';
export const GAP_LEFT = 'tenant.connection_gap_left';
export const GAP_ENDED = 'tenant.connection_gap_ended';
export const GAP_CONFIRMED = 'tenant.connection_gap_confirmed';
/** release-connections looked and the old clinic had no number and no Page */
export const GAP_NONE = 'tenant.connection_gap_none';
/** somebody began to open this tenant: no release may start any more (see `startOpening`) */
export const OPENING = 'tenant.move_target_opening';
/** the same for any other clinic whose reminders were set up in this maintenance (reminders-gate.ts) */
export const REOPENING = 'tenant.reopening';
type GapAction =
  | typeof GAP_STARTED
  | typeof GAP_LEFT
  | typeof GAP_ENDED
  | typeof GAP_CONFIRMED
  | typeof GAP_NONE
  | typeof OPENING
  | typeof REOPENING;

export interface ConnectionGap {
  startedAt: Date;
  /** ids of the OLD clinic's connections that were released */
  whatsapp: string[];
  pages: string[];
  /** of those, the ones that were paused in the old clinic */
  paused: string[];
  /** of those, the ones the operator gave up by name: they are not connected in this tenant */
  left: string[];
  /** when all of them were connected or given up; null while one is missing */
  endedAt: Date | null;
  confirmedAt: Date | null;
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const time = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : Number.NaN);

/** The gap of the transaction's tenant, or null when nothing was ever released for it. */
export async function connectionGapIn(tx: TenantTx): Promise<ConnectionGap | null> {
  const rows = await tx.db
    .selectFrom('platform.audit_log')
    .select(['action', 'data'])
    .where('entity_type', '=', 'tenant')
    .where('entity_id', '=', tx.tenantId)
    .where('action', 'in', [GAP_STARTED, GAP_LEFT, GAP_ENDED, GAP_CONFIRMED])
    .execute();
  const of = (action: GapAction) => rows.filter((r) => r.action === action).map((r) => r.data);
  const started = of(GAP_STARTED);
  if (started.length === 0) return null;
  const all = (key: string, from = started) => [...new Set(from.flatMap((d) => ids(d[key])))].sort();
  const whatsapp = all('whatsapp');
  const pages = all('pages');
  const total = whatsapp.length + pages.length;
  /** the latest row of this kind that speaks about every released connection */
  const whole = (action: GapAction): Date | null => {
    const at = of(action)
      .filter((d) => d.n_released === total)
      .map((d) => time(d.at));
    return at.length > 0 ? new Date(Math.max(...at)) : null;
  };
  return {
    startedAt: new Date(Math.min(...started.map((d) => time(d.at)))),
    whatsapp,
    pages,
    paused: all('paused'),
    left: all('left', [...started, ...of(GAP_LEFT)]),
    endedAt: whole(GAP_ENDED),
    confirmedAt: whole(GAP_CONFIRMED),
  };
}

export type OpeningRefusal =
  /** something was released for this tenant, and nobody has confirmed the gap of all of it */
  | 'connection_gap_open'
  /** nobody has run release-connections: the old clinic may still hold its number and its Page */
  | 'connections_not_released'
  /** given up by name, but the old clinic still has it: opened now, it stays there until the old clinic's offboarding (ids: which) */
  | 'given_up_still_connected';

/** The numbers and Pages the transaction's tenant has now. */
export async function liveConnectionsIn(tx: TenantTx): Promise<Set<string>> {
  const whatsapp = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select('id')
    .where('status', '<>', 'removed')
    .execute();
  const pages = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select('id')
    .where('status', 'in', ['active', 'paused'])
    .execute();
  return new Set([...whatsapp, ...pages].map((r) => r.id));
}

/** What the opening knows about the old clinic: read before, because one transaction sees one tenant. It can only get less. */
export interface OldClinic {
  live: ReadonlySet<string>;
  /** connections the operator named: they may stay with the old clinic */
  accepted: readonly string[];
}

/** Why the transaction's tenant, the target of a move that was never opened since, may not be opened yet; or null. */
export async function openingRefusal(
  tx: TenantTx,
  old: OldClinic,
): Promise<{ code: OpeningRefusal; ids: string[] } | null> {
  const gap = await connectionGapIn(tx);
  if (gap === null)
    return (await nothingToRelease(tx)) ? null : { code: 'connections_not_released', ids: [] };
  const givenUp = [...gap.whatsapp, ...gap.pages].every((id) => gap.left.includes(id));
  if (!givenUp && gap.confirmedAt === null) return { code: 'connection_gap_open', ids: [] };
  const behind = gap.left.filter((id) => old.live.has(id) && !old.accepted.includes(id));
  return behind.length > 0 ? { code: 'given_up_still_connected', ids: behind } : null;
}

/** The accepted connections that really stay behind: given up in this move and still connected in the old clinic. */
export async function stayingBehind(tx: TenantTx, old: OldClinic): Promise<string[]> {
  const left = (await connectionGapIn(tx))?.left ?? [];
  return old.accepted.filter((id) => old.live.has(id) && left.includes(id));
}

/** Whether a release looked and found that the old clinic had no number and no Page. */
export const nothingToRelease = async (tx: TenantTx): Promise<boolean> =>
  (await rowsOf(tx, GAP_NONE)).length > 0;

async function rowsOf(tx: TenantTx, action: GapAction): Promise<Record<string, unknown>[]> {
  const rows = await tx.db
    .selectFrom('platform.audit_log')
    .select('data')
    .where('entity_type', '=', 'tenant')
    .where('entity_id', '=', tx.tenantId)
    .where('action', '=', action)
    .execute();
  return rows.map((r) => r.data as Record<string, unknown>);
}
/** counted by the database at every change of the mode, so "still the same maintenance" compares two counts, never two clocks */
const modeChanges = async (tx: TenantTx): Promise<number> =>
  (await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow()).mode_changes;

/**
 * The first half of an opening. The role that writes the tenant row may not read the audit log, so the opening cannot look at
 * the gap in its own transaction. Instead, under the exclusive lifecycle lock, this one looks and leaves a row; a release takes
 * the same lock before it writes its start and stops when it finds that row (`openingBegun`). So whichever is first wins. An
 * opening that stopped in between is simply run again: whatever let it through is still recorded.
 */
export async function startOpening(
  tx: TenantTx,
  i: { at: Date; operator: string; ticket: string; correlationId: string },
  move: { source: string; modeChanges: number },
  old: OldClinic,
  data: Record<string, AuditValue[]> = {},
): Promise<{ code: OpeningRefusal; ids: string[] } | null> {
  // opened by somebody else since the move was looked at: this is no first opening any more
  if ((await modeChanges(tx)) !== move.modeChanges) return null;
  const refused = await openingRefusal(tx, old);
  if (refused === null)
    await recordGap(
      tx,
      OPENING,
      { ...i, source: move.source },
      { mode_changes: move.modeChanges, left_behind: await stayingBehind(tx, old), ...data },
    );
  return refused;
}

/**
 * M12-02c: the first half of every opening that is no first opening of a move, also of a clinic where nothing was loaded: without
 * the row, a load or a read of Unite that waits for the lock would run between the look and the write.
 */
export const startReopening = async (
  tx: TenantTx,
  i: { at: Date; operator: string; ticket: string; correlationId: string },
  data: Record<string, AuditValue[]>,
): Promise<void> =>
  audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: REOPENING,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: i.correlationId,
    data: {
      operator: i.operator,
      ticket: i.ticket,
      at: i.at.toISOString(),
      mode_changes: await modeChanges(tx),
      ...data,
    },
  });

/**
 * Whether an opening of this tenant was begun in this very maintenance. The caller holds the lifecycle lock. From then on no
 * release, no load and no read of Unite may start: the opening has looked at them already.
 */
export async function openingBegun(tx: TenantTx): Promise<boolean> {
  const n = await modeChanges(tx);
  return [...(await rowsOf(tx, OPENING)), ...(await rowsOf(tx, REOPENING))].some((d) => d.mode_changes === n);
}

/** One fact about the gap, in the target's own transaction. */
export const recordGap = (
  tx: TenantTx,
  action: GapAction,
  i: { at: Date; operator: string; ticket: string; source: string; correlationId: string },
  data: Record<string, AuditValue | AuditValue[]>,
): Promise<void> =>
  audit(tx, {
    actorType: 'operator',
    actorId: null,
    action,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: i.correlationId,
    data: {
      operator: i.operator,
      ticket: i.ticket,
      other_tenant: i.source,
      at: i.at.toISOString(),
      ...data,
    },
  });
