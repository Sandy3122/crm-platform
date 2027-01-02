// "Changed since the export" (M11-13, M12-06a): the target has an audit row about it that the export does not hold. By audit id,
// so no clock is compared. A move writes the export's audit rows under a derived id (auditSink), so those are not new either.
import { type RawBuilder, sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import type { AuditChange, LoadCtx } from './core.ts';

type AuditRow = Record<string, unknown>;
/** ids per export and question: a load asks the same for every batch, and the audit file is the largest one */
const asked = new WeakMap<readonly AuditRow[], Map<string, string[]>>();

function exportedIds(
  ctx: Pick<LoadCtx, 'exportRows'>,
  name: string,
  about: (a: AuditRow) => boolean,
): string[] {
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

const notExported = (ctx: Pick<LoadCtx, 'move'>, ids: string[]): RawBuilder<boolean> =>
  sql<boolean>`not exists (select 1 from unnest(${ids}::uuid[]) as e(id) where l.id = ${
    ctx.move ? sql`md5(platform.current_tenant_id()::text || ':' || e.id::text)::uuid` : sql`e.id`
  })`;

/**
 * The audit action a restore itself writes about a Membership (a role assignment given back, roleAssignmentSink). It says
 * nothing about a change the business made, so `changedSince` can be told to pass over it.
 */
export const ROLE_RESTORED_ACTION = 'access.role_restored';

/** Which of these things changed since; `action`: only by this one; `except`: never by these (what the restore writes itself). */
export async function changedSince(
  tx: TenantTx,
  ctx: LoadCtx,
  entityType: string,
  ids: readonly string[],
  action?: string,
  except: readonly string[] = [],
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
       and (${action ?? null}::text is null or l.action = ${action ?? null})
       and l.action <> all(${[...except]}::text[]) and ${notExported(ctx, known)}`.execute(tx.db);
  return new Set(r.rows.map((x) => x.id));
}

/** The audit rows whose action starts with `prefix` and that the export does not hold. */
export async function changesSince(
  tx: TenantTx,
  ctx: Pick<LoadCtx, 'move' | 'exportRows'>,
  prefix: string,
): Promise<AuditChange[]> {
  const known = exportedIds(
    ctx,
    `${prefix}*`,
    (a) => typeof a.action === 'string' && a.action.startsWith(prefix),
  );
  const r = await sql<AuditChange>`
    select l.id, l.at, l.action, l.entity_id::text as "entityId", coalesce(l.data, '{}'::jsonb) as data
      from platform.audit_log l
     where starts_with(l.action, ${prefix}) and ${notExported(ctx, known)}`.execute(tx.db);
  return r.rows;
}

/**
 * All that is known about a setting beyond what the export holds of it, the oldest first: the audit rows written since, here
 * and (in a move) in the old clinic. An export of format 1 to 4 has no file of the setting, so there the export's own audit
 * rows count too: from the file, because the load writes them into the target only later, and a second run must say the same.
 */
export async function settingChanges(
  tx: TenantTx,
  ctx: LoadCtx,
  entity: string,
  prefix: string,
): Promise<AuditChange[]> {
  const old = ctx.exportRows.has(entity)
    ? []
    : (ctx.exportRows.get('audit_entries') ?? [])
        .filter((a) => typeof a.action === 'string' && a.action.startsWith(prefix))
        .map((a) => ({
          id: String(a.id),
          at: new Date(String(a.at)),
          action: String(a.action),
          entityId: typeof a.entity_id === 'string' ? a.entity_id : null,
          data: (a.data ?? {}) as Record<string, unknown>,
        }));
  return [...old, ...(ctx.sourceChanges ?? []), ...(await changesSince(tx, ctx, prefix))].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export interface ListChanges {
  /** something happened to the list */
  any: boolean;
  /** the newest change left the list without an entry: it is empty on purpose */
  emptied: boolean;
  /** entries added and not taken off again */
  added: string[];
  /** entries taken off and not added again */
  removed: Set<string>;
}

/**
 * What the changes made of a list of the whole tenant whose changes are audited one entry at a time: `<prefix>added` and
 * `<prefix>removed` with `entries_after`, and `<prefix>cleared_by_operator`, which takes off every entry. The newest row about an
 * entry decides. An addition alone never says that a list is empty on purpose (isolation audit of M12-06a).
 */
export function listChanges(
  changes: readonly AuditChange[],
  prefix: string,
  exported: readonly string[],
): ListChanges {
  const added = new Set<string>();
  const removed = new Set<string>();
  let emptied = false;
  for (const c of changes) {
    const what = c.action.slice(prefix.length);
    if (what === 'cleared_by_operator') {
      for (const id of [...exported, ...added]) removed.add(id);
      added.clear();
    } else if (c.entityId !== null && what === 'added') {
      added.add(c.entityId);
      removed.delete(c.entityId);
    } else if (c.entityId !== null && what === 'removed') {
      added.delete(c.entityId);
      removed.add(c.entityId);
    }
    emptied = what === 'cleared_by_operator' || (what === 'removed' && Number(c.data.entries_after) === 0);
  }
  return { any: changes.length > 0, emptied, added: [...added], removed };
}
