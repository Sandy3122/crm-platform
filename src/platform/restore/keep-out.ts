// A sink that leaves some rows out on purpose (M12-06a): the clinic changed the thing after the export, so the live state wins.
// Such a row counts as `leftOut`, and one that is already there as `present`, like in every other sink.
import { sql, type TenantTx } from '../db/index.ts';
import type { ExportSource } from '../export/core.ts';
import type { LoadCtx, RestoreAttention, RestoreSink } from './core.ts';

type Row = Record<string, unknown>;

const keyOf = (source: ExportSource, row: Row): string =>
  JSON.stringify((source.key ?? []).map((k) => String(row[k.column])));

/** Which of these rows are in the target, by key. */
async function rowsHere(tx: TenantTx, source: ExportSource, rows: readonly Row[]): Promise<Set<string>> {
  const { table, key = [] } = source;
  if (!table || key.length === 0) throw new Error(`restore entity ${source.entity}: no key`);
  if (rows.length === 0) return new Set();
  const r = await sql<{ k: string[] }>`
    select jsonb_build_array(${sql.join(key.map((k) => sql`${sql.ref(`h.${k.column}`)}::text`))}) as k
      from ${sql.table(table)} h
      join jsonb_populate_recordset(null::${sql.table(table)}, ${JSON.stringify(rows)}::jsonb) r
        on ${sql.join(
          key.map((k) => sql`${sql.ref(`h.${k.column}`)} = ${sql.ref(`r.${k.column}`)}`),
          sql` and `,
        )}`.execute(tx.db);
  return new Set(r.rows.map((x) => JSON.stringify(x.k)));
}

export function keepingOut(
  base: RestoreSink,
  source: ExportSource,
  o: {
    /** the rows that must not be written, unless they are there already */
    keepOut(tx: TenantTx, rows: readonly Row[], ctx: LoadCtx): Promise<(row: Row) => boolean>;
    /** what a person must look at; `out`: the rows that are not in the target although all they name is */
    attention?(
      tx: TenantTx,
      out: readonly Row[],
      rows: readonly Row[],
      ctx: LoadCtx,
    ): Promise<Record<string, RestoreAttention>> | Record<string, RestoreAttention>;
  },
): RestoreSink {
  return {
    ...base,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return base.load(tx, rows, ctx);
      const kept = await o.keepOut(tx, rows, ctx);
      const here = await rowsHere(
        tx,
        source,
        rows.filter((row) => kept(row)),
      );
      const isOut = (row: Row) => kept(row) && !here.has(keyOf(source, row));
      const out = rows.filter(isOut);
      const rest = rows.filter((row) => !isOut(row));
      const loaded = await base.load(tx, rest, ctx);
      // a row the database refused under another key or as an overlap
      if (loaded.eligible > loaded.inserted + loaded.present) {
        const now = await rowsHere(tx, source, rest);
        out.push(...rest.filter((row) => !now.has(keyOf(source, row))));
      }
      const attention = await o.attention?.(tx, out, rows, ctx);
      return {
        ...loaded,
        eligible: loaded.eligible + rows.length - rest.length,
        ...(attention ? { attention } : {}),
      };
    },
  };
}
