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
import { type AuditValue, audit } from '../audit/index.ts';
import type { TenantTx } from '../db/index.ts';

export const GAP_STARTED = 'tenant.connection_gap_started';
export const GAP_LEFT = 'tenant.connection_gap_left';
export const GAP_ENDED = 'tenant.connection_gap_ended';
export const GAP_CONFIRMED = 'tenant.connection_gap_confirmed';
type GapAction = typeof GAP_STARTED | typeof GAP_LEFT | typeof GAP_ENDED | typeof GAP_CONFIRMED;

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

/** Whether something was released for this tenant and nobody has confirmed the gap of all of it. */
export async function connectionGapOpen(tx: TenantTx): Promise<boolean> {
  const gap = await connectionGapIn(tx);
  return gap !== null && gap.confirmedAt === null;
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
