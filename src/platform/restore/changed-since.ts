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

export interface ListChanges {
  /** the newest change left the list without an entry: it is empty on purpose */
  emptied: boolean;
  /** entries added since and not taken off again */
  added: string[];
  /** entries taken off since: these, or every entry the export holds */
  removed: { ids: string[]; all: boolean };
}

/**
 * What happened since to a list of the whole tenant whose changes are audited one entry at a time: `<prefix>added` and
 * `<prefix>removed` with `entries_after`, and `<prefix>cleared_by_operator`. An addition alone never says that a list is
 * empty on purpose (isolation audit of M12-06a).
 */
export async function listChangesSince(tx: TenantTx, ctx: LoadCtx, prefix: string): Promise<ListChanges> {
  const known = exportedIds(
    ctx,
    `${prefix}*`,
    (a) => typeof a.action === 'string' && a.action.startsWith(prefix),
  );
  const r = await sql<{ what: string; id: string | null; after: string | null }>`
    select substr(l.action, ${prefix.length + 1}::int) as what, l.entity_id::text as id, l.data ->> 'entries_after' as after
      from platform.audit_log l
     where starts_with(l.action, ${prefix}) and ${notExported(ctx, known)}
     order by l.at, l.id`.execute(tx.db);
  const added = new Set<string>();
  const removed = new Set<string>();
  let all = false;
  let emptied = false;
  for (const c of r.rows) {
    if (c.what === 'cleared_by_operator') {
      added.clear();
      all = true;
    } else if (c.id !== null && c.what === 'added') added.add(c.id);
    else if (c.id !== null && c.what === 'removed') {
      added.delete(c.id);
      removed.add(c.id);
    }
    emptied = c.what === 'cleared_by_operator' || (c.what === 'removed' && c.after === '0');
  }
  return { emptied, added: [...added], removed: { ids: [...removed], all } };
}
