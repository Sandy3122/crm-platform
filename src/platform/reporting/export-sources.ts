// Invoices, the closed months of the referral report and their correction lines in the tenant export and its restore (M12-06b;
// PADR-030, 049). Ids, amounts and dates only: no row names a person.
//
// A closed month is what the clinic paid its referrers by, so a load never changes one that is closed here: other numbers in the
// export are listed. A lost close comes back with exactly the lines it had. The lines are written in the transaction of their
// close, and before the reports are rebuilt: a rebuild that finds the month open would work it out again from today's Leads.
import { sql, type TenantTx } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreAttention, type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

type Row = Record<string, unknown>;
const CLOSES = 'referral_month_closes';
const LINES = 'referral_corrections';

export const moneyExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'invoices',
    table: 'platform.invoice',
    columns: ['id', 'external_ref', 'amount_minor', 'currency', 'issued_at', 'booking_id', 'version'],
  }),
  tableSource({
    entity: CLOSES,
    table: 'platform.referral_close',
    columns: ['month', 'closed_at', 'frozen'],
    key: [{ column: 'month', type: 'date' }],
  }),
  tableSource({
    entity: LINES,
    table: 'platform.referral_adjustment',
    columns: [
      'id',
      'source_month',
      'target_month',
      'location_id',
      'referrer_id',
      'step',
      'patient_kind',
      'inquiry_id',
      'delta',
      'created_at',
    ],
  }),
];

const src = (entity: string) => sourceOf(moneyExportSources, entity);
const listed = (code: string, ids: string[]): Record<string, RestoreAttention> =>
  ids.length > 0 ? { [code]: { count: ids.length, ids } } : {};

// ---- invoices ----------------------------------------------------------------------------------------------------------
const invoiceWriter = tableSink(src('invoices'), {
  stage: 3,
  // one invoice of the connected system has one row: the one that is here stays
  skipAnyConflict: true,
});

const invoiceSink: RestoreSink = {
  ...invoiceWriter,
  async load(tx, rows, ctx) {
    const named = rows.filter((r) => typeof r.booking_id === 'string');
    const known = await sql<{ id: string }>`
      select id from platform.booking where id = any(${named.map((r) => r.booking_id)}::uuid[])`.execute(
      tx.db,
    );
    const visits = new Set<unknown>(known.rows.map((b) => b.id));
    const loaded = await invoiceWriter.load(
      tx,
      rows.map((r) => (visits.has(r.booking_id) ? r : { ...r, booking_id: null })),
      ctx,
    );
    // from what is here now, so a second run says the same
    const without = await sql<{ id: string }>`
      select id from platform.invoice
       where id = any(${named.map((r) => r.id)}::uuid[]) and booking_id is null order by id`.execute(tx.db);
    return {
      ...loaded,
      attention: listed(
        'invoice_without_visit',
        without.rows.map((x) => x.id),
      ),
    };
  },
};

// ---- closed months -----------------------------------------------------------------------------------------------------
const closeWriter = tableSink(src(CLOSES), { stage: 3 });
// the one collision left after `writeLines` cleared the open months: a line in a month closed here. It stays, and is listed
const lineWriter = tableSink(src(LINES), { stage: 4, skipAnyConflict: true });

const linesOf = (rows: ReadonlyMap<string, readonly Row[]>): readonly Row[] => rows.get(LINES) ?? [];
/** what makes two correction lines the same line (the table's unique key) */
const LINE_KEY = [
  'source_month',
  'location_id',
  'referrer_id',
  'step',
  'patient_kind',
  'inquiry_id',
] as const;

const closedMonths = async (tx: TenantTx): Promise<Set<unknown>> =>
  new Set(
    (
      await sql<{ month: string }>`select month::text as month from platform.referral_close`.execute(tx.db)
    ).rows.map((r) => r.month),
  );

/** The numbers of a closed month, in one order: what was frozen, and the lines that landed in it. */
function numbersOf(frozen: unknown, lines: readonly Row[]): string {
  const cells = (Array.isArray(frozen) ? (frozen as Row[]) : []).flatMap((c) =>
    (Array.isArray(c.ids) ? c.ids : []).map((id) =>
      [c.locationId, c.referrerId ?? '', c.step, c.patientKind, id].join(' '),
    ),
  );
  const corrections = lines.map((l) => [...LINE_KEY.map((k) => l[k] ?? ''), l.delta].join(' '));
  return JSON.stringify([cells.sort(), corrections.sort()]);
}

const closeSink: RestoreSink = {
  ...closeWriter,
  async load(tx, rows, ctx) {
    if (rows.length === 0) return closeWriter.load(tx, rows, ctx);
    // the months this statement wrote, and no other: one that somebody closes at the same moment keeps its numbers and its lines
    const written = await sql<{ month: string }>`
      insert into platform.referral_close (month, closed_at, frozen)
      select r.month, r.closed_at, r.frozen
        from jsonb_populate_recordset(null::platform.referral_close, ${JSON.stringify(rows)}::jsonb) r
      on conflict do nothing
      returning month::text as month`.execute(tx.db);
    const months = written.rows.map((r) => r.month);
    const skipped = months.length > 0 ? await writeLines(tx, months, linesOf(ctx.exportRows), ctx) : [];
    const kept = rows.filter((r) => !months.includes(String(r.month)));
    return {
      eligible: rows.length,
      inserted: months.length,
      present: kept.length,
      changed: [],
      ids: months,
      attention: {
        ...listed('month_close_kept', await otherNumbers(tx, kept, linesOf(ctx.exportRows))),
        ...listed('month_line_kept', skipped),
      },
    };
  },
};

/**
 * The lines of the months this load just closed, and what those months had corrected in a month that is open here. Answers the ones
 * that are not written, because a month closed here holds the same correction already, under another id.
 */
async function writeLines(
  tx: TenantTx,
  months: readonly string[],
  lines: readonly Row[],
  ctx: Parameters<RestoreSink['load']>[2],
): Promise<string[]> {
  const back = new Set<unknown>(months);
  const closed = await closedMonths(tx);
  const wanted = lines.filter(
    (l) => back.has(l.target_month) || (back.has(l.source_month) && !closed.has(l.target_month)),
  );
  // lines made here while the month was lost: a month that comes back has the ones it had, and the rebuild makes the rest again
  await sql`
    delete from platform.referral_adjustment a
     where a.target_month = any(${[...months]}::date[]) and a.id <> all(${wanted.map((l) => l.id)}::uuid[])`.execute(
    tx.db,
  );
  if (wanted.length === 0) return [];
  await sql`
    delete from platform.referral_adjustment a
     using jsonb_populate_recordset(null::platform.referral_adjustment, ${JSON.stringify(wanted)}::jsonb) r
     where ${sql.join(
       LINE_KEY.map((k) => sql`${sql.ref(`a.${k}`)} is not distinct from ${sql.ref(`r.${k}`)}`),
       sql` and `,
     )} and a.id <> r.id
       and a.target_month not in (select month from platform.referral_close)`.execute(tx.db);
  await lineWriter.load(tx, wanted, ctx);
  const here = await sql<{ id: string }>`
    select id from platform.referral_adjustment where id = any(${wanted.map((l) => l.id)}::uuid[])`.execute(
    tx.db,
  );
  const written = new Set<unknown>(here.rows.map((r) => r.id));
  return wanted.flatMap((l) => (written.has(l.id) ? [] : [String(l.id)]));
}

/** The months closed here whose numbers are not those of the export. */
async function otherNumbers(tx: TenantTx, kept: readonly Row[], lines: readonly Row[]): Promise<string[]> {
  if (kept.length === 0) return [];
  const r = await sql<{ month: string; frozen: unknown; lines: Row[] }>`
    select c.month::text as month, c.frozen,
           coalesce((select jsonb_agg(to_jsonb(a)) from platform.referral_adjustment a
                      where a.target_month = c.month), '[]'::jsonb) as lines
      from platform.referral_close c
     where c.month = any(${kept.map((k) => k.month)}::date[]) order by c.month`.execute(tx.db);
  const live = new Map(r.rows.map((x) => [x.month, numbersOf(x.frozen, x.lines)]));
  return kept.flatMap((k) => {
    const month = String(k.month);
    const then = numbersOf(
      k.frozen,
      lines.filter((l) => l.target_month === month),
    );
    return live.get(month) === then ? [] : [month];
  });
}

/** Written with their month; here they are only counted. */
const lineSink: RestoreSink = {
  ...lineWriter,
  async load(tx, rows, ctx) {
    if (rows.length === 0) return lineWriter.load(tx, rows, ctx);
    const months = new Set<unknown>(ctx.inserted.get(CLOSES) ?? []);
    const r = await sql<{ id: string }>`
      select id from platform.referral_adjustment where id = any(${rows.map((x) => x.id)}::uuid[])`.execute(
      tx.db,
    );
    const here = new Set<unknown>(r.rows.map((x) => x.id));
    const loaded = rows.filter((x) => here.has(x.id));
    const inserted = loaded.filter((x) => months.has(x.target_month) || months.has(x.source_month)).length;
    return { eligible: rows.length, inserted, present: loaded.length - inserted, changed: [] };
  },
};

export const moneyRestoreSinks: readonly RestoreSink[] = [invoiceSink, closeSink, lineSink];
