// The settings and the operators' places (M12-06a; PADR-021 step 4, 031). What is live wins, and nothing here ever makes the
// clinic easier to get into:
//  - sign-in policy and default class of new fields: one row per tenant. A live row stays; only a missing one is written;
//  - IP list and the places operators may ask from: EMPTY means "from anywhere", so one more entry in a list that is not empty
//    opens the clinic wider. A list is loaded in one transaction, into a tenant that has none, unless the audit log says that
//    the clinic emptied it since the export; otherwise nothing is added. Entries the clinic took off since stay off;
//  - a rule or a list that is missing here and that the export does not hold is named, from the audit log.
// What differs is listed: codes and ids only, never an address or a label.
import { sql, type TenantTx } from '../db/index.ts';
import { accessSources } from '../export/access-sources.ts';
import type { ExportSource } from '../export/core.ts';
import { settingsSources } from '../export/settings-sources.ts';
import { ProblemError } from '../http/problems.ts';
import { assertInBounds, type ParameterCatalogue, type ParameterTemplate } from '../parameters/index.ts';
import {
  changedSince,
  changesSince,
  type ListChanges,
  listChanges,
  settingChanges,
} from './changed-since.ts';
import { type LoadCtx, type RestoreAttention, type RestoreSink, sourceOf, tableSink } from './core.ts';
import { keepingOut } from './keep-out.ts';

type Row = Record<string, unknown>;
const src = (entity: string) => sourceOf(settingsSources, entity);
const MEMBERSHIP = 'iam.membership';

/** A table with one row per tenant: written only when the tenant has none. */
function oneRowSink(
  entity: string,
  /** what is listed: `when` compares the live row `h` with the exported row `r` */
  differs: readonly { code: string; when: ReturnType<typeof sql<boolean>>; moveOnly?: boolean }[],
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
      const attention: Record<string, RestoreAttention> = {};
      for (const d of differs) {
        if (d.moveOnly && !ctx.move) continue;
        const r = await sql`
          select 1 from ${sql.table(source.table as string)} h,
                 jsonb_populate_recordset(null::${sql.table(source.table as string)}, ${JSON.stringify(rows)}::jsonb) r
           where ${d.when}`.execute(tx.db);
        if (r.rows.length > 0) attention[d.code] = { count: 1, ids: [] };
      }
      return { ...loaded, attention };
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

/** The sink is asked also when the export has no row, and gets the changes the old clinic of a move made after the export. */
const watching = (prefix: string): Pick<RestoreSink, 'evenWithoutRows' | 'readSource'> => ({
  evenWithoutRows: true,
  readSource: (tx, exportRows) => changesSince(tx, { move: false, exportRows }, prefix),
});

/** what a tenant without a row asks for: the code by e-mail (platform.tenant_sign_in_policy) */
const NO_SIGN_IN_RULE: readonly string[] = ['email_otp'];

/**
 * The sign-in rule. The audit log says which rule the clinic chose last. When that one is not here (it was lost, and the export
 * holds none or an older one), it is listed: nothing writes a rule from the audit log.
 */
function signInPolicySink(): RestoreSink {
  const PREFIX = 'sign_in_policy.changed';
  const base = oneRowSink(
    'sign_in_policy',
    [
      {
        code: 'sign_in_policy_differs',
        when: sql<boolean>`not (h.required_methods @> r.required_methods and h.required_methods <@ r.required_methods)`,
      },
    ],
    ['updated_by_membership_id'],
    'updated_by_membership_id',
  );
  return {
    ...base,
    ...watching(PREFIX),
    async load(tx, rows, ctx) {
      const loaded = await base.load(tx, rows, ctx);
      const chosen = (await settingChanges(tx, ctx, 'sign_in_policy', PREFIX)).at(-1)?.data.selected;
      if (!Array.isArray(chosen)) return loaded;
      const r = await sql<{ methods: string[] }>`
        select required_methods::text[] as methods from platform.tenant_sign_in_policy`.execute(tx.db);
      const live = r.rows[0]?.methods ?? NO_SIGN_IN_RULE;
      if (live.length === chosen.length && live.every((m) => chosen.includes(m))) return loaded;
      const code = r.rows.length === 0 ? 'sign_in_policy_lost' : 'sign_in_policy_older';
      return { ...loaded, attention: { ...loaded.attention, [code]: { count: 1, ids: [] } } };
    },
  };
}

function wholeListSink(
  source: ExportSource,
  /** `code`: the start of the attention codes */
  o: { value: string; auditPrefix: string; code: string },
): RestoreSink {
  const base = tableSink(source, { stage: 1 });
  const table = sql.table(source.table as string);
  return {
    ...base,
    ...watching(o.auditPrefix),
    async load(tx, rows, ctx) {
      const all = ctx.exportRows.get(source.entity) ?? rows;
      const live = async () =>
        new Set((await sql<{ id: string }>`select id from ${table}`.execute(tx.db)).rows.map((x) => x.id));
      const before = await live();
      const since = listChanges(
        await settingChanges(tx, ctx, source.entity, o.auditPrefix),
        o.auditPrefix,
        all.map((r) => String(r.id)),
      );
      // what the clinic took off since stays off: a branch that closed must not get in again. But an empty list would let
      // everybody in, so when nothing else is left the whole list comes back, and those entries are listed
      const rest = all.filter((r) => !since.removed.has(String(r.id)));
      const added =
        before.size === 0 && !since.emptied
          ? ((await base.load(tx, rest.length > 0 ? rest : all, ctx)).ids ?? [])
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
        // once for the whole list: with its first row, or when there is none
        ...(all.length === 0 || rows.includes(all[0] as Row)
          ? { attention: await toCheck(tx, all, now, since) }
          : {}),
      };
    },
  };

  /** From what is in the database now, so a second run says the same. */
  async function toCheck(
    tx: TenantTx,
    all: readonly Row[],
    now: ReadonlySet<string>,
    since: ListChanges,
  ): Promise<Record<string, RestoreAttention>> {
    const found = (what: string, ids: readonly string[]) =>
      ids.length > 0 ? { [`${o.code}_${what}`]: { count: ids.length, ids: [...ids] } } : {};
    if (now.size === 0) {
      if (all.length > 0)
        return found(
          'empty',
          all.map((r) => String(r.id)),
        );
      // the export holds no entry. Emptied by the clinic: as it was. Otherwise there was a list, and it is lost
      return since.any && !since.emptied
        ? { [`${o.code}_lost`]: { count: Math.max(since.added.length, 1), ids: since.added } }
        : {};
    }
    // an export without an entry says nothing about the list here
    const differs = all.length > 0 ? await difference(tx, all) : [];
    return {
      // an entry the clinic took off since and that is not here is as it should be
      ...found(
        'differs',
        differs.filter((id) => now.has(id) || !since.removed.has(id)),
      ),
      ...found(
        'added_missing',
        since.added.filter((id) => !now.has(id)),
      ),
      ...found(
        'removed_back',
        [...since.removed].filter((id) => now.has(id)),
      ),
    };
  }

  async function difference(tx: TenantTx, all: readonly Row[]): Promise<string[]> {
    const value = (of: string) => sql.ref(`${of}.${o.value}`);
    const r = await sql<{ id: string }>`
      with e as (select * from jsonb_populate_recordset(null::${table}, ${JSON.stringify(all)}::jsonb))
      select e.id from e where not exists (select 1 from ${table} h where ${value('h')} = ${value('e')})
      union all
      select h.id from ${table} h where not exists (select 1 from e where ${value('e')} = ${value('h')})
      order by 1`.execute(tx.db);
    return r.rows.map((x) => x.id);
  }
}

/** A business parameter with the limits of today: its definition and the range the composition root gives the tenant. */
export interface ParameterLimits {
  key: string;
  catalogue: ParameterCatalogue;
  template: ParameterTemplate;
}
let limits: ReadonlyMap<string, ParameterLimits> | undefined;
/** Called by the composition root (registerTenantRestore). */
export function useParameterLimits(all: readonly ParameterLimits[]): void {
  limits = new Map(all.map((l) => [l.key, l]));
}
/** The one check a change of the setting goes through too. A key nobody registers has no limits, so it fails. */
function inBounds(r: Row): boolean {
  if (!limits) throw new Error('no parameter limits: the composition root calls useParameterLimits');
  const l = limits.get(String(r.key));
  if (!l) return false;
  try {
    assertInBounds(l.catalogue, l.key, l.template, Number(r.value));
    return true;
  } catch (e) {
    if (e instanceof ProblemError && e.code === 'parameter_out_of_bounds') return false;
    throw e;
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

/** The keys of those of these versions that the target does not hold. */
async function notHere(tx: TenantTx, versions: readonly Row[]): Promise<string[]> {
  if (versions.length === 0) return [];
  const r = await sql<{ key: string }>`
    select distinct e.key from jsonb_populate_recordset(null::platform.parameter_version, ${JSON.stringify(versions)}::jsonb) e
     where not exists (select 1 from platform.parameter_version p where p.key = e.key and p.version = e.version)
     order by 1`.execute(tx.db);
  return r.rows.map((x) => x.key);
}

/**
 * Business parameters: the highest version is the one that counts. So a version above the live highest is written only when it
 * overrules nobody: the live highest is the same row as in the export, or a starting value no person chose, or there is none.
 * And only when its value is inside the limits of today.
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
        return (
          !inBounds(r) || (top !== undefined && Number(r.version) > top.version && !top.seeded && !top.same)
        );
      };
    },
    async attention(tx, _out, rows, ctx): Promise<Record<string, RestoreAttention>> {
      const all = ofKeys(rows, ctx);
      const last = new Map<string, Row>();
      for (const r of all)
        if (Number(r.version) > Number(last.get(String(r.key))?.version ?? 0)) last.set(String(r.key), r);
      const live = await highestParameters(tx, [...last.keys()], all);
      // once per parameter: with its last version, after which nothing more of it is written
      const ending = [...last].filter(([, r]) => rows.includes(r));
      const differs = ending
        .filter(([key, r]) => inBounds(r) && live.get(key)?.value !== Number(r.value))
        .map(([key]) => key);
      const outside = await notHere(
        tx,
        all.filter((r) => ending.some(([key]) => key === r.key) && !inBounds(r)),
      );
      return {
        ...(differs.length > 0 ? { parameter_differs: { count: differs.length, ids: differs } } : {}),
        ...(outside.length > 0 ? { parameter_out_of_bounds: { count: outside.length, ids: outside } } : {}),
      };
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
      // same person, list and name: the view that is here is the one they use now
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
  // `health` is the careful value and never given up by a load. A new clinic starts with it, so a move says when the old clinic
  // had chosen otherwise
  oneRowSink('field_settings', [
    {
      code: 'field_default_differs',
      when: sql<boolean>`h.free_text_default <> 'health' and r.free_text_default = 'health'`,
    },
    {
      code: 'field_default_stricter',
      when: sql<boolean>`h.free_text_default = 'health' and r.free_text_default <> 'health'`,
      moveOnly: true,
    },
  ]),
  signInPolicySink(),
  wholeListSink(src('ip_allowlist'), {
    value: 'cidr',
    auditPrefix: 'security.ip_allowlist.',
    code: 'ip_list',
  }),
  wholeListSink(sourceOf(accessSources, 'operator_access_locations'), {
    value: 'label',
    auditPrefix: 'operator_access.location_',
    code: 'operator_locations',
  }),
];
