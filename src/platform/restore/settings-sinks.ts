// The settings and the operators' places (M12-06a; PADR-021 step 4, 031). What is live wins, and nothing here ever makes the
// clinic easier to get into:
//  - sign-in policy and default class of new fields: one row per tenant. A live row stays; only a missing one is written;
//  - IP list and the places operators may ask from: EMPTY means "from anywhere", so one more entry in a list that is not empty
//    opens the clinic wider. A list is loaded whole, in one transaction, into a tenant that has none and never changed it
//    since the export; otherwise nothing is added.
// What differs is listed: codes and ids only, never an address or a label.
import { sql, type TenantTx } from '../db/index.ts';
import { accessSources } from '../export/access-sources.ts';
import type { ExportSource } from '../export/core.ts';
import { settingsSources } from '../export/settings-sources.ts';
import { anyChangeSince, changedSince } from './changed-since.ts';
import { type LoadCtx, type RestoreAttention, type RestoreSink, sourceOf, tableSink } from './core.ts';
import { keepingOut } from './keep-out.ts';

type Row = Record<string, unknown>;
const src = (entity: string) => sourceOf(settingsSources, entity);
const MEMBERSHIP = 'iam.membership';

/** A table with one row per tenant: written only when the tenant has none. `differs` compares the live row `h` with `r`. */
function oneRowSink(
  entity: string,
  code: string,
  differs: ReturnType<typeof sql<boolean>>,
  clearOnMove: readonly string[] = [],
  personColumn?: string,
): RestoreSink {
  const source = src(entity);
  const base = tableSink(source, { stage: 1, clearOnMove });
  return {
    ...base,
    async load(tx, rows, ctx) {
      const ready = personColumn ? await withoutUnknownPerson(tx, rows, personColumn) : rows;
      const loaded = await base.load(tx, ready, ctx);
      const r = await sql`
        select 1 from ${sql.table(source.table as string)} h,
               jsonb_populate_recordset(null::${sql.table(source.table as string)}, ${JSON.stringify(rows)}::jsonb) r
         where ${differs}`.execute(tx.db);
      return r.rows.length > 0 ? { ...loaded, attention: { [code]: { count: 1, ids: [] } } } : loaded;
    },
  };
}

/** Who changed it is not worth losing the rule for: a Membership that is not here is left empty. */
async function withoutUnknownPerson(tx: TenantTx, rows: readonly Row[], column: string): Promise<Row[]> {
  const ids = rows.map((r) => r[column]).filter((v): v is string => typeof v === 'string');
  const known = await sql<{ id: string }>`
    select id from iam.membership where id = any(${ids}::uuid[])`.execute(tx.db);
  const here = new Set(known.rows.map((m) => m.id));
  return rows.map((r) => (here.has(String(r[column])) ? r : { ...r, [column]: null }));
}

function wholeListSink(
  source: ExportSource,
  o: { value: string; auditPrefix: string; code: string },
): RestoreSink {
  const base = tableSink(source, { stage: 1 });
  const table = sql.table(source.table as string);
  return {
    ...base,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return base.load(tx, rows, ctx);
      const all = ctx.exportRows.get(source.entity) ?? rows;
      const live = async () =>
        new Set((await sql<{ id: string }>`select id from ${table}`.execute(tx.db)).rows.map((x) => x.id));
      const before = await live();
      // never half a list: that would lock out the staff behind the other half
      const added =
        before.size === 0 && !(await anyChangeSince(tx, ctx, o.auditPrefix))
          ? ((await base.load(tx, all, ctx)).ids ?? [])
          : [];
      const ours = new Set([...(ctx.inserted.get(source.entity) ?? []), ...added]);
      const now = added.length > 0 ? await live() : before;
      const here = rows.filter((r) => now.has(String(r.id)));
      const inserted = here.filter((r) => ours.has(String(r.id))).length;
      return {
        eligible: rows.length,
        inserted,
        present: here.length - inserted,
        changed: [],
        ids: added,
        // once for the whole list, with its first row
        ...(rows.includes(all[0] as Row) ? { attention: await difference(tx, all) } : {}),
      };
    },
  };

  async function difference(tx: TenantTx, all: readonly Row[]): Promise<Record<string, RestoreAttention>> {
    const value = (of: string) => sql.ref(`${of}.${o.value}`);
    const r = await sql<{ id: string }>`
      with e as (select * from jsonb_populate_recordset(null::${table}, ${JSON.stringify(all)}::jsonb))
      select e.id from e where not exists (select 1 from ${table} h where ${value('h')} = ${value('e')})
      union all
      select h.id from ${table} h where not exists (select 1 from e where ${value('e')} = ${value('h')})
      order by 1`.execute(tx.db);
    const ids = r.rows.map((x) => x.id);
    return ids.length > 0 ? { [o.code]: { count: ids.length, ids } } : {};
  }
}

/** The highest version of each of these keys in the target. */
async function highestParameters(tx: TenantTx, keys: readonly string[], exported: readonly Row[]) {
  const r = await sql<{ key: string; version: number; value: number; seeded: boolean; same: boolean }>`
    select distinct on (p.key) p.key, p.version, p.value, p.set_by_membership is null as seeded,
           exists (select 1 from jsonb_populate_recordset(null::platform.parameter_version, ${JSON.stringify(exported)}::jsonb) e
                    where e.key = p.key and e.version = p.version and e.value = p.value and e.set_at = p.set_at) as same
      from platform.parameter_version p where p.key = any(${[...new Set(keys)]}::text[])
     order by p.key, p.version desc`.execute(tx.db);
  return new Map(r.rows.map((x) => [x.key, x]));
}

/**
 * Business parameters: the highest version is the one that counts. So a version above the live highest is written only when it
 * overrules nobody: the live highest is the same row as in the export, or a starting value no person chose, or there is none.
 */
function parameterSink(): RestoreSink {
  const source = src('parameter_versions');
  const base = tableSink(source, { stage: 1, clearOnMove: ['set_by_membership'] });
  const ofKeys = (rows: readonly Row[], ctx: LoadCtx) => {
    const keys = new Set(rows.map((r) => String(r.key)));
    return (ctx.exportRows.get(source.entity) ?? rows).filter((r) => keys.has(String(r.key)));
  };
  return keepingOut(base, source, {
    async keepOut(tx, rows, ctx) {
      const live = await highestParameters(
        tx,
        rows.map((r) => String(r.key)),
        ofKeys(rows, ctx),
      );
      return (r) => {
        const top = live.get(String(r.key));
        return top !== undefined && Number(r.version) > top.version && !top.seeded && !top.same;
      };
    },
    async attention(tx, _out, rows, ctx): Promise<Record<string, RestoreAttention>> {
      const all = ofKeys(rows, ctx);
      const last = new Map<string, Row>();
      for (const r of all)
        if (Number(r.version) > Number(last.get(String(r.key))?.version ?? 0)) last.set(String(r.key), r);
      const live = await highestParameters(tx, [...last.keys()], all);
      // once per parameter: with its last version, after which nothing more of it is written
      const ids = [...last]
        .filter(([key, r]) => rows.includes(r) && live.get(key)?.value !== Number(r.value))
        .map(([key]) => key);
      return ids.length > 0 ? { parameter_differs: { count: ids.length, ids } } : {};
    },
  });
}

/** Saved views need an owner, so they stay behind in a move. A view somebody deleted since the export stays deleted. */
function savedViewSink(): RestoreSink {
  const source = src('saved_views');
  return keepingOut(
    tableSink(source, {
      stage: 1,
      inPlaceOnly: true,
      skipAnyConflict: true,
      requires: [{ column: 'owner_member_id', table: MEMBERSHIP }],
    }),
    source,
    {
      async keepOut(tx, rows, ctx) {
        const deleted = await changedSince(
          tx,
          ctx,
          'saved_view',
          rows.map((r) => String(r.id)),
          'saved_view.deleted',
        );
        return (r) => deleted.has(String(r.id));
      },
    },
  );
}

export const settingsSinks: readonly RestoreSink[] = [
  tableSink(src('location_locales'), {
    stage: 1,
    requires: [{ column: 'location_id', table: 'platform.location' }],
  }),
  parameterSink(),
  savedViewSink(),
  // `health` is the careful value: listed only when the live one is less careful
  oneRowSink(
    'field_settings',
    'field_default_differs',
    sql<boolean>`h.free_text_default <> 'health' and r.free_text_default = 'health'`,
  ),
  oneRowSink(
    'sign_in_policy',
    'sign_in_policy_differs',
    sql<boolean>`not (h.required_methods @> r.required_methods and h.required_methods <@ r.required_methods)`,
    ['updated_by_membership_id'],
    'updated_by_membership_id',
  ),
  wholeListSink(src('ip_allowlist'), {
    value: 'cidr',
    auditPrefix: 'security.ip_allowlist.',
    code: 'ip_list_differs',
  }),
  wholeListSink(sourceOf(accessSources, 'operator_access_locations'), {
    value: 'label',
    auditPrefix: 'operator_access.location_',
    code: 'operator_locations_differ',
  }),
];
