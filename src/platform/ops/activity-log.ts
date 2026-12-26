// M17-18 (PADR-102 point 7): reading our activity log, for owners. Filters (operator, action, business, dates), pages by a
// cursor (newest first), and a CSV download. Read only: nothing in the console can change or remove an entry (the grants
// and the add-only trigger refuse every role; no route writes anything but the one helper's inserts). Every column is a
// code, an id or a time, so the list and the CSV hold no personal data.
import type { Database, PlatformTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import type { OperatorActionResult, OperatorRole } from './operators.ts';

export const ACTIVITY_PAGE_DEFAULT = 50;
export const ACTIVITY_PAGE_MAX = 200;
/** The most rows one CSV download holds (newest first); narrow the filters for more. */
export const ACTIVITY_CSV_MAX = 10_000;

const ACTION = /^[a-z][a-z0-9_]{1,40}(\.[a-z][a-z0-9_]{1,40}){0,3}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface ActivityFilters {
  operatorId?: string;
  action?: string;
  businessId?: string;
  /** from this day (UTC, yyyy-mm-dd), inclusive */
  from?: string;
  /** to this day (UTC, yyyy-mm-dd), inclusive */
  to?: string;
}

export interface ActivityEntry {
  id: string;
  at: Date;
  operatorId: string;
  operatorRole: OperatorRole;
  action: string;
  businessId: string | null;
  reasonCode: string | null;
  ticket: string | null;
  result: OperatorActionResult;
  resultCode: string | null;
  correlationId: string | null;
  durationMinutes: number | null;
}

/** A filter or cursor the rules refuse: the field name only, never the value. */
export class ActivityFilterError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(`${field} is not valid`);
    this.field = field;
  }
}

const validDay = (d: string): boolean => DAY.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));

/** Checks the filters (each optional); throws ActivityFilterError naming the first bad field. */
export function checkActivityFilters(f: ActivityFilters): ActivityFilters {
  if (f.operatorId !== undefined && !isUuid(f.operatorId)) throw new ActivityFilterError('operatorId');
  if (f.businessId !== undefined && !isUuid(f.businessId)) throw new ActivityFilterError('businessId');
  if (f.action !== undefined && !ACTION.test(f.action)) throw new ActivityFilterError('action');
  if (f.from !== undefined && !validDay(f.from)) throw new ActivityFilterError('from');
  if (f.to !== undefined && !validDay(f.to)) throw new ActivityFilterError('to');
  if (f.from !== undefined && f.to !== undefined && f.from > f.to) throw new ActivityFilterError('to');
  return f;
}

/** The cursor of the next page: the last entry's time and id (opaque to the client). */
export const encodeCursor = (e: { at: Date; id: string }): string =>
  Buffer.from(`${e.at.toISOString()}|${e.id}`, 'utf8').toString('base64url');

export function decodeCursor(cursor: string): { at: Date; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const [at, id, extra] = raw.split('|');
  const when = at ? new Date(at) : new Date(Number.NaN);
  if (extra !== undefined || !id || !isUuid(id) || Number.isNaN(when.getTime()))
    throw new ActivityFilterError('cursor');
  return { at: when, id };
}

function query(tx: PlatformTx, f: ActivityFilters) {
  let q = tx.db
    .selectFrom('platform.operator_action')
    .select([
      'id',
      'at',
      'operator_id',
      'operator_role',
      'action',
      'business_id',
      'reason_code',
      'ticket',
      'result',
      'result_code',
      'correlation_id',
      'duration_minutes',
    ]);
  if (f.operatorId !== undefined) q = q.where('operator_id', '=', f.operatorId);
  if (f.businessId !== undefined) q = q.where('business_id', '=', f.businessId);
  if (f.action !== undefined) q = q.where('action', '=', f.action);
  if (f.from !== undefined) q = q.where('at', '>=', new Date(`${f.from}T00:00:00Z`));
  if (f.to !== undefined) q = q.where('at', '<', new Date(Date.parse(`${f.to}T00:00:00Z`) + 86_400_000));
  return q.orderBy('at', 'desc').orderBy('id', 'desc');
}

type Row = Awaited<ReturnType<ReturnType<typeof query>['execute']>>[number];

const entryOf = (r: Row): ActivityEntry => ({
  id: r.id,
  at: new Date(r.at),
  operatorId: r.operator_id,
  operatorRole: r.operator_role,
  action: r.action,
  businessId: r.business_id,
  reasonCode: r.reason_code,
  ticket: r.ticket,
  result: r.result,
  resultCode: r.result_code,
  correlationId: r.correlation_id,
  durationMinutes: r.duration_minutes,
});

/** One page of entries, newest first, and the cursor of the next page (null on the last one). */
export async function listOperatorActions(
  tx: PlatformTx,
  filters: ActivityFilters,
  page: { cursor?: string; limit?: number } = {},
): Promise<{ items: ActivityEntry[]; nextCursor: string | null }> {
  const f = checkActivityFilters(filters);
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? ACTIVITY_PAGE_DEFAULT), 1), ACTIVITY_PAGE_MAX);
  let q = query(tx, f);
  if (page.cursor !== undefined) {
    const c = decodeCursor(page.cursor);
    q = q.where((eb) => eb.or([eb('at', '<', c.at), eb.and([eb('at', '=', c.at), eb('id', '<', c.id)])]));
  }
  const rows = await q.limit(limit + 1).execute();
  const items = rows.slice(0, limit).map(entryOf);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}

/** The columns of the CSV download, in order: codes, ids and times only. */
export const ACTIVITY_CSV_COLUMNS = [
  'at',
  'operator_id',
  'operator_role',
  'action',
  'business_id',
  'reason_code',
  'ticket',
  'result',
  'result_code',
  'correlation_id',
  'duration_minutes',
] as const;

/**
 * One CSV field: a value a spreadsheet would run as a formula (starting with = + - @, a tab or a carriage return) gets a
 * leading apostrophe; a value with a comma, a quote or a line break is quoted, quotes doubled. Every column is a code, id or
 * time today, so neither happens; this holds if a later column is not.
 */
export function csvField(value: string | number | null): string {
  if (value === null) return '';
  let v = String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** The CSV of the filtered log, newest first, at most ACTIVITY_CSV_MAX rows; `truncated` when there were more. */
export async function operatorActionsCsv(
  tx: PlatformTx,
  filters: ActivityFilters,
): Promise<{ csv: string; rows: number; truncated: boolean }> {
  const f = checkActivityFilters(filters);
  const rows = await query(tx, f)
    .limit(ACTIVITY_CSV_MAX + 1)
    .execute();
  const kept = rows.slice(0, ACTIVITY_CSV_MAX).map(entryOf);
  const lines = [ACTIVITY_CSV_COLUMNS.join(',')];
  for (const e of kept)
    lines.push(
      [
        e.at.toISOString(),
        e.operatorId,
        e.operatorRole,
        e.action,
        e.businessId,
        e.reasonCode,
        e.ticket,
        e.result,
        e.resultCode,
        e.correlationId,
        e.durationMinutes,
      ]
        .map(csvField)
        .join(','),
    );
  return { csv: `${lines.join('\r\n')}\r\n`, rows: kept.length, truncated: rows.length > ACTIVITY_CSV_MAX };
}

/**
 * The names of the businesses a page of entries names, for the list on screen (never the CSV, which keeps ids). Each name is
 * read inside that business's own transaction (row level security shows only it), so at most one short transaction per
 * distinct business on the page. A business that cannot be read (deleted, or its transaction failed) has no name (null).
 */
export async function businessNames(
  db: Database,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const id of new Set(ids)) {
    if (!isUuid(id)) continue;
    try {
      const row = await db.withTenant(id, (tx) =>
        tx.db.selectFrom('platform.tenant').select('name').where('id', '=', id).executeTakeFirst(),
      );
      out.set(id, row?.name ?? null);
    } catch {
      out.set(id, null);
    }
  }
  return out;
}
