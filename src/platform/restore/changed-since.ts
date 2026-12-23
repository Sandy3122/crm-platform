// "Changed since the export" (M11-13, M12-06a): the target has an audit row about it that the export does not hold. By audit id,
// so no clock is compared. A move writes the export's audit rows under a derived id (auditSink), so those are not new either.
import { type RawBuilder, sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import type { LoadCtx } from './core.ts';

type AuditRow = Record<string, unknown>;
/** ids per export and question: a load asks the same for every batch, and the audit file is the largest one */
const asked = new WeakMap<readonly AuditRow[], Map<string, string[]>>();

function exportedIds(ctx: LoadCtx, name: string, about: (a: AuditRow) => boolean): string[] {
  const rows = ctx.exportRows.get('audit_entries');
  if (!rows) return [];
  const seen = asked.get(rows) ?? new Map<string, string[]>();
  asked.set(rows, seen);
  let ids = seen.get(name);
  if (!ids) {
    ids = rows.filter((a) => typeof a.id === 'string' && isUuid(a.id) && about(a)).map((a) => a.id as string);
    seen.set(name, ids);
  }
  return ids;
}

const notExported = (ctx: LoadCtx, ids: string[]): RawBuilder<boolean> =>
  sql<boolean>`not exists (select 1 from unnest(${ids}::uuid[]) as e(id) where l.id = ${
    ctx.move ? sql`md5(platform.current_tenant_id()::text || ':' || e.id::text)::uuid` : sql`e.id`
  })`;

/** Which of these things changed since; `action`: only by this one. */
export async function changedSince(
  tx: TenantTx,
  ctx: LoadCtx,
  entityType: string,
  ids: readonly string[],
  action?: string,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const known = exportedIds(
    ctx,
    `${entityType} ${action ?? ''}`,
    (a) => a.entity_type === entityType && (action === undefined || a.action === action),
  );
  const r = await sql<{ id: string }>`
    select distinct l.entity_id::text as id from platform.audit_log l
     where l.entity_type = ${entityType} and l.entity_id = any(${[...new Set(ids)]}::uuid[])
       and (${action ?? null}::text is null or l.action = ${action ?? null}) and ${notExported(ctx, known)}`.execute(
    tx.db,
  );
  return new Set(r.rows.map((x) => x.id));
}

/** Whether any change whose action starts so was made since (a list of the whole tenant). */
export async function anyChangeSince(tx: TenantTx, ctx: LoadCtx, prefix: string): Promise<boolean> {
  const known = exportedIds(
    ctx,
    `${prefix}*`,
    (a) => typeof a.action === 'string' && a.action.startsWith(prefix),
  );
  const r = await sql`
    select 1 from platform.audit_log l
     where starts_with(l.action, ${prefix}) and ${notExported(ctx, known)} limit 1`.execute(tx.db);
  return r.rows.length > 0;
}
