// The tenant export (M11-11; PADR-030 format, PADR-021, PADR-022 plan limit, PADR-074 delivery fence).
//
// One file per entity type (`<entity>.jsonl`, one JSON object per line, stable UUIDs in key order) plus `manifest.json`
// (format, schema version, generated_at and per file its row count, byte count and SHA-256), written through the one
// files helper under `exports/<exportId>/<run>/`, encrypted at rest, in the caller's tenant folder. Every run of the work
// item writes in a folder of its own (M12-05) and the manifest names the one that finished, so a run that lost its claim can
// never change a finished export. An export made before that lies in `exports/<exportId>/` itself. Never a public URL: the
// files are read back only through GET /v1/exports/{id}/files/{name}, under the tenant's own transaction.
//
// What goes out is an ALLOW-LIST: every source names its table and its columns, so a column added later is not exported
// until someone decides it should be (PADR-030 risk "new entities added without a set rule"). Never exported (PADR-030
// and its Stage 06/07 notes): secrets and secret references, key material, session, sign-in code and second-factor
// material, idempotency records, change-feed entries, work items, derived data (search rows, typed index, rollups) and
// erased records. Service clients and messaging connections go out as configuration without their keys or secrets.
//
// The platform never reads a module's table here: each module hands its sources to the composition root
// (src/app/tenant-export.ts), the same way the field-index backfill gets its sources.
import { createHash } from 'node:crypto';
import { type RawBuilder, sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { DELIVERY_NOTICE } from '../inbound/event-types.ts';

export const TENANT_EXPORT_KIND = 'tenant.export';
/** removes the files of an export that ended without being handed over (queued in that same transaction) */
export const TENANT_EXPORT_CLEANUP_KIND = 'tenant.export_cleanup';
/**
 * M12-20-F4 (PADR-058 C): the files of a done export are handed out for this many days after it finished, and then removed,
 * so a file made before an erasure cannot hold the erased person longer than the 35-day erasure lag. Five days below 35 leave
 * room for a removal that must be retried. An export of a tenant that is being offboarded stays until the deletion.
 */
export const EXPORT_FILES_DAYS = 30;
/** the error code a done export gets when its files were removed at their end date */
export const EXPORT_FILES_EXPIRED = 'files_expired';

/** When the files of an export that finished at `finishedAt` stop being handed out. */
export function exportFilesEndAt(finishedAt: Date | string): Date {
  return new Date(new Date(finishedAt).getTime() + EXPORT_FILES_DAYS * 86_400_000);
}

/** Whether the tenant of this transaction is being offboarded (its exports then stay until the deletion). */
export async function tenantOffboarding(tx: TenantTx): Promise<boolean> {
  const t = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  return t?.state === 'offboarding';
}

/**
 * Whether the files of a done export may no longer be handed out: removed already, or past their end date while the tenant
 * is not being offboarded. `now` is the platform clock's.
 */
export async function exportFilesEnded(
  tx: TenantTx,
  record: { finished_at: Date | string | null; error_code: string | null },
  now: Date,
): Promise<boolean> {
  if (record.error_code === EXPORT_FILES_EXPIRED) return true;
  if (record.finished_at === null || now < exportFilesEndAt(record.finished_at)) return false;
  return !(await tenantOffboarding(tx));
}

/** the permission that starts an export */
export const EXPORT_PERMISSION = 'export.run';
/**
 * Every permission a whole-tenant export needs, tenant-wide (isolation review M11-11, HIGH): the files carry every field
 * of every record, so the person must hold every field-read right as well as `export.run`. Checked at the request and
 * again by the delivery fence (the kind declares the same list), and for every download.
 */
export const EXPORT_PERMISSIONS: readonly string[] = [
  EXPORT_PERMISSION,
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  // M12-04: the message texts
  'conversations.view',
];
export const EXPORT_FORMAT = 'crm-tenant-export';
/**
 * 2 (M12-03), 3 (M12-04), 4 (M12-05), 5 (M12-06a), 6 (M12-06b), 7 (M16-02), 9 (M16-03a) and 10 (M16-05a): more entity types than
 * the one before. The files themselves did not change; 7 also has new columns in a file of 4, which an older export lacks and a
 * restore loads as empty; 10 as well (the lead source of a field map and of an unmapped answer). 8 (M16-08a2): new columns only,
 * the Setup of a run. 11 (M16-09): new columns only, a stage's "counts as qualified" mark (an older export's stages load unmarked).
 * 12 (M16-06a): the visit joined to a conversation, and new columns of the WhatsApp ad click (an older export loads them empty).
 * 13 (M16-11a): a person's "yes" or "no" to sharing results with ad platforms (an older export holds none).
 * 14 (M16-11b): the ad-result settings, Location switches, rules and send records (an older export holds none).
 * 15 (M16 C0): the connections to Meta and Google without their tokens, and the setting `send_website_leads` (an older export
 *    holds neither).
 * 16 (M16-08f F2a): new column only, how a lead's request came in (an older export's leads load without it: no automatic answer).
 * 17 (M16-08d B6): new columns only: the click names a Lead ever held (an older export's leads load without the mark: the age
 *    rule decides "no click id"), and the automation of an admin Task (an older export's Tasks load without it).
 * 18 (M16-16): a new table, the campaign costs a business typed (an older export
 *    loads without them: the report shows a dash for the cost).
 * 19 (M15-IX groups B and C): staff's notes, their mentions and the quick replies; the AI settings, the model of each job and
 *    which providers had a key (never the key); and the "Sent by AI" mark of a message (an older export loads its messages
 *    unmarked, and none of the rest).
 */
export const EXPORT_FORMAT_VERSION = 19;
/** what a restore reads (every format so far); it reports the entity types an older export does not hold */
export const EXPORT_FORMAT_VERSIONS_READ: readonly number[] = Array.from(
  { length: EXPORT_FORMAT_VERSION },
  (_, i) => i + 1,
);
export const MANIFEST_NAME = 'manifest.json';
/** the files helper prefix of one export, all its runs (the tenant is the helper's own argument) */
export const exportPrefix = (exportId: string): string => `exports/${exportId}/`;
/** the folder of the run that finished; an export made before M12-05 names none and lies in the export's own folder */
export const exportFolder = (exportId: string, m: Pick<ExportManifest, 'run'>): string =>
  m.run === undefined ? exportPrefix(exportId) : `${exportPrefix(exportId)}${m.run}/`;

/** An entity code: lower_snake, so `<entity>.jsonl` is a valid files-helper key segment and a short audit code. */
const ENTITY = /^[a-z][a-z0-9_]{0,62}$/;
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const TABLE = /^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$/;
/** jsonb_build_object takes at most 100 arguments: 50 columns */
const MAX_COLUMNS = 50;

export interface ExportRow {
  /** the key of the row, as the source's `after` cursor takes it back */
  cursor: string;
  /** the allow-listed columns, as JSON */
  row: Record<string, unknown>;
}

/** One entity type of the export: read page by page, in a stable key order, inside the item's tenant transaction. */
export interface ExportSource {
  entity: string;
  /** a table source's table, columns and key (tableSource sets them): the restore sink loads exactly these back */
  table?: string;
  columns?: readonly string[];
  key?: readonly ExportKey[];
  read(tx: TenantTx, q: { after: string | null; limit: number }): Promise<ExportRow[]>;
}

const KEY_TYPE = { uuid: 'uuid', text: 'text', integer: 'integer', date: 'date' } as const;

export interface ExportKey {
  column: string;
  type: 'uuid' | 'text' | 'integer' | 'date';
}

/**
 * A source over one table: the listed columns only, keyset pages in key order (`id` by default). `where` may narrow the
 * rows (it refers to the table as `t`). Row level security keeps every read to the item's tenant; `tenant_id` is never a
 * column of the file. An empty `key` is a table with one row per tenant.
 */
export function tableSource(o: {
  entity: string;
  table: string;
  columns: readonly string[];
  key?: readonly ExportKey[];
  where?: RawBuilder<boolean>;
}): ExportSource {
  const key = o.key ?? [{ column: 'id', type: 'uuid' }];
  if (!ENTITY.test(o.entity)) throw new Error(`export entity "${o.entity}" must be lower_snake`);
  if (!TABLE.test(o.table)) throw new Error(`export table "${o.table}" must be schema.table`);
  if (o.columns.length === 0 || o.columns.length > MAX_COLUMNS)
    throw new Error(`export entity ${o.entity}: 1..${MAX_COLUMNS} columns`);
  if (new Set(o.columns).size !== o.columns.length)
    throw new Error(`export entity ${o.entity}: repeated column`);
  for (const c of [...o.columns, ...key.map((k) => k.column)])
    if (!IDENT.test(c) || c === 'tenant_id') throw new Error(`export entity ${o.entity}: column "${c}"`);
  for (const k of key)
    if (!o.columns.includes(k.column))
      throw new Error(`export entity ${o.entity}: key ${k.column} not exported`);

  const object = sql.join(o.columns.flatMap((c) => [sql.lit(c), sql.ref(`t.${c}`)]));
  const keyCols = sql.join(key.map((k) => sql.ref(`t.${k.column}`)));
  const order = key.length > 0 ? sql`order by ${keyCols}` : sql``;
  return {
    entity: o.entity,
    table: o.table,
    columns: [...o.columns],
    key: [...key],
    async read(tx, q) {
      if (key.length === 0 && q.after !== null) return [];
      const conds: RawBuilder<unknown>[] = [];
      if (o.where) conds.push(o.where);
      if (q.after !== null) {
        const values = JSON.parse(q.after) as unknown;
        if (!Array.isArray(values) || values.length !== key.length)
          throw new Error('export cursor does not fit');
        const after = sql.join(key.map((k, i) => sql`${String(values[i])}::${sql.raw(KEY_TYPE[k.type])}`));
        conds.push(sql`(${keyCols}) > (${after})`);
      }
      const where = conds.length > 0 ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
      const r = await sql<{ row: Record<string, unknown> }>`
        select jsonb_build_object(${object}) as row
          from ${sql.table(o.table)} as t
          ${where}
         ${order}
         limit ${q.limit}`.execute(tx.db);
      return r.rows.map(({ row }) => ({
        cursor: JSON.stringify(key.map((k) => row[k.column])),
        row,
      }));
    },
  };
}

/** Every entity code once, in a fixed order (the manifest lists files in this order). */
export function checkSources(sources: readonly ExportSource[]): ExportSource[] {
  const seen = new Set<string>();
  for (const s of sources) {
    if (!ENTITY.test(s.entity)) throw new Error(`export entity "${s.entity}" must be lower_snake`);
    if (seen.has(s.entity)) throw new Error(`export entity ${s.entity} declared twice`);
    seen.add(s.entity);
  }
  return [...sources].sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0));
}

export interface ManifestFile {
  name: string;
  entity: string;
  rows: number;
  bytes: number;
  sha256: string;
}

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  format_version: number;
  schema_version: number;
  export_id: string;
  /** M12-05: the run that wrote these files (a random id, the name of its folder). Absent in an export made before. */
  run?: string;
  generated_at: string;
  files: ManifestFile[];
  /**
   * M12-04: what the clinic received and had not processed when the export was made, so it is in no file. Counts only. One of
   * them may be a STOP. Absent in an export made before this was counted.
   */
  waiting?: WaitingMessages;
}

export const WAITING_CHANNELS = ['whatsapp', 'meta_leads', 'website_forms'] as const;
export type WaitingMessages = Record<(typeof WAITING_CHANNELS)[number], number>;

/**
 * What waits in the caller's tenant now. What became of our own messages (M12-02d) is no message somebody sent us. M16-05a: the
 * deliveries of an incoming webhook count with the website forms (the manifest and the API keep their three channels).
 */
export async function countWaiting(tx: TenantTx): Promise<WaitingMessages> {
  const r = await sql<WaitingMessages>`
    select count(*) filter (where system in ('whatsapp', 'gallabox') and event_type <> ${DELIVERY_NOTICE})::int as whatsapp,
           count(*) filter (where system = 'meta_leadgen')::int as meta_leads,
           count(*) filter (where system in ('hosted_form', 'lead_webhook'))::int as website_forms
      from inbound.inbox where not processed`.execute(tx.db);
  return r.rows[0] ?? { whatsapp: 0, meta_leads: 0, website_forms: 0 };
}

/** For the operator's screen: the counts, or that nobody counted them. */
export function waitingLine(waiting: WaitingMessages | null): string {
  const what = 'received but not yet processed when the export was made (NOT in it; one may be a STOP)';
  if (!waiting) return `${what}: not known, this export did not count them`;
  return `${what}: ${WAITING_CHANNELS.map((c) => `${c} ${waiting[c]}`).join(', ')}`;
}

export interface ExportRecord {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  requested_at: string;
  finished_at: string | null;
  error_code: string | null;
  manifest: ExportManifest | null;
}

const DAY_MS = 86_400_000;

/** The platform-clock day (UTC) `now` falls in: the period of `exports_per_day`. */
export function exportDay(now: Date): { from: Date; to: Date } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

/** The exports requested today in the caller's tenant (row level security keeps it to this tenant). */
export async function countExportsToday(tx: TenantTx, now: Date): Promise<number> {
  const { from, to } = exportDay(now);
  const r = await sql<{ n: string }>`
    select count(*)::text as n from platform.tenant_export
     where requested_at >= ${from} and requested_at < ${to}`.execute(tx.db);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * M11-14 (PADR-031 step 4): the SHA-256 (hex) of an export's manifest exactly as GET /v1/exports/{id}/files/manifest.json
 * serves it (the row's own copy as JSON text). The tenant admin confirms receiving the export with this checksum.
 */
export function manifestDigest(manifest: ExportManifest): string {
  return createHash('sha256')
    .update(Buffer.from(JSON.stringify(manifest), 'utf8'))
    .digest('hex');
}

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

/** One export of the caller's tenant, or undefined (an unknown id and another tenant's id alike). */
export async function readExport(tx: TenantTx, id: string): Promise<ExportRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('platform.tenant_export')
    .select(['id', 'state', 'requested_at', 'finished_at', 'error_code', 'manifest'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r) return undefined;
  return {
    id: r.id,
    state: r.state,
    requested_at: iso(r.requested_at) as string,
    finished_at: iso(r.finished_at),
    error_code: r.error_code,
    manifest: (r.manifest as ExportManifest | null) ?? null,
  };
}
