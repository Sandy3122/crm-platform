// Every column that holds a reference into the secret store (M15 C1 review): ONE list, read by the orphan report
// (src/platform/secrets/orphans.ts) and the operator's command (tools/ops/secret-orphans.ts). A column missing here would make a
// secret in use look like an orphan, so two fences: test/secret-orphans.test.ts fails when the catalogue has a column this list
// leaves out, and the census below reads the LIVE catalogue each time and reports an unknown column instead of a count (an
// older program version during a rolling deployment or a rollback does not know a newer column).
// The composition root may read the modules' tables for this, as the offboarding does (src/app/offboarding.ts).
import { AD_CONNECTION_SECRET_PURPOSE, GOOGLE_PICK_SECRET_PURPOSE } from '../modules/adresult/index.ts';
import { AI_KEY_PURPOSE } from '../platform/ai/index.ts';
import { sql, type TenantTx } from '../platform/db/index.ts';
import { META_PAGE_TOKEN_PURPOSE } from '../platform/leadads/index.ts';
import { GALLABOX_SECRET_PURPOSE } from '../platform/messaging/index.ts';
import type { ReferenceCensus } from '../platform/secrets/orphans.ts';
import { WEBHOOK_KEY_PURPOSE } from '../platform/webhooks/index.ts';

export const SECRET_REFERENCE_COLUMNS = [
  'adresult.connection.secret_ref',
  // M15-IX group C (PADR-110 point 1): a business's own AI key
  'ai.provider_key.secret_ref',
  'adresult.google_sign_in.secret_ref',
  'inbound.connection_request.secret_ref',
  'inbound.meta_page_connection.secret_ref',
  'inbound.meta_page_request.secret_ref',
  'inbound.whatsapp_connection.secret_ref',
  // M17-20: a platform app key; its secret is at the platform scope (no business's orphan report lists it)
  'platform.platform_key.secret_ref',
  'platform.unite_connection.credential_ref',
  'platform.webhook_key.secret_ref',
] as const;

/**
 * Every purpose a secret of this program is made with, and the audit actions written in the same step that makes (or rotates)
 * one of them, by the business's own people or service clients. The operator's command deletes no secret of another purpose,
 * and offers one only when the business wrote one of these actions in the day after its making (src/app/secret-orphans.ts).
 * A new purpose without its actions fails test/secret-orphans.test.ts.
 */
export const SECRET_MADE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  unite_connection: ['integration.unite.connection_created', 'integration.unite.credential_rotated'],
  [WEBHOOK_KEY_PURPOSE]: ['webhook_endpoint.created', 'webhook_endpoint.key_rotated'],
  [GALLABOX_SECRET_PURPOSE]: ['integration.whatsapp.connect_requested'],
  [META_PAGE_TOKEN_PURPOSE]: [
    'integration.lead_ads.page_connect_requested',
    'integration.lead_ads.page_reconnect_requested',
  ],
  ...Object.fromEntries(
    Object.values(AD_CONNECTION_SECRET_PURPOSE).map((p) => [p, ['ad_result_connection.connected']]),
  ), // a Google "Pick from a list" sign-in: the pick itself is not audited, the save after it is (when in doubt, kept)
  [GOOGLE_PICK_SECRET_PURPOSE]: ['ad_result_connection.connected'],
  // M15-IX group C: a business's AI key is saved (a new one) or replaced (the same reference)
  [AI_KEY_PURPOSE]: ['ai.key_saved', 'ai.key_replaced'],
};

export const KNOWN_SECRET_PURPOSES: ReadonlySet<string> = new Set(Object.keys(SECRET_MADE_ACTIONS));

/** The purpose inside a reference `sec_<purpose>_<32 hex>`, or undefined. */
export function purposeOf(ref: string): string | undefined {
  return /^sec_(.+)_[0-9a-f]{32}$/.exec(ref)?.[1];
}

/**
 * The columns of the live database that look like a secret reference: a text column of a table whose name says secret or
 * credential, or one with a check against the `sec_` form. The same rule as the test. pg_catalog is readable by every role.
 */
export async function liveSecretReferenceColumns(tx: TenantTx): Promise<string[]> {
  const r = await sql<{ c: string }>`
    select n.nspname || '.' || c.relname || '.' || a.attname as c
      from pg_catalog.pg_attribute a
      join pg_catalog.pg_class c on c.oid = a.attrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
       and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%' and n.nspname not like 'graphile%'
       and a.atttypid in ('text'::regtype, 'varchar'::regtype)
       and (a.attname ~ '(secret|credential)'
            or exists (select 1 from pg_catalog.pg_constraint k
                        where k.conrelid = c.oid and k.contype = 'c' and a.attnum = any(k.conkey)
                          and pg_catalog.pg_get_constraintdef(k.oid) ~ '\\^sec_'))`.execute(tx.db);
  return r.rows.map((x) => x.c).sort();
}

/**
 * Which of `refs` a row of the transaction's tenant names, in any listed column, read in one statement (one snapshot), and
 * whether the live catalogue has a reference column the list does not know.
 */
export const secretReferenceCensus: ReferenceCensus = async (tx, refs) => {
  const known = new Set<string>(SECRET_REFERENCE_COLUMNS);
  const live = await liveSecretReferenceColumns(tx);
  if (live.some((c) => !known.has(c))) return { unknownColumns: true, named: new Set() };
  if (refs.length === 0) return { unknownColumns: false, named: new Set() };
  const list = [...refs];
  // a listed column the database does not have (yet) names nothing
  const parts = SECRET_REFERENCE_COLUMNS.filter((c) => live.includes(c)).map((c) => {
    const [schema, table, column] = c.split('.') as [string, string, string];
    return sql`select ${sql.ref(column)}::text as ref from ${sql.table(`${schema}.${table}`)} where ${sql.ref(column)} = any(${list}::text[])`;
  });
  if (parts.length === 0) return { unknownColumns: false, named: new Set() };
  const r = await sql<{ ref: string }>`${sql.join(parts, sql` union all `)}`.execute(tx.db);
  return { unknownColumns: false, named: new Set(r.rows.map((x) => x.ref)) };
};

/** Up to `limit` references the transaction's tenant has in use, in a fixed order (for the start check). */
export async function referencesInUse(tx: TenantTx, limit: number): Promise<string[]> {
  const live = new Set(await liveSecretReferenceColumns(tx));
  const parts = SECRET_REFERENCE_COLUMNS.filter((c) => live.has(c)).map((c) => {
    const [schema, table, column] = c.split('.') as [string, string, string];
    return sql`select ${sql.ref(column)}::text as ref from ${sql.table(`${schema}.${table}`)} where ${sql.ref(column)} is not null`;
  });
  if (parts.length === 0) return [];
  const r = await sql<{
    ref: string;
  }>`select distinct ref from (${sql.join(parts, sql` union all `)}) u order by ref limit ${limit}`.execute(
    tx.db,
  );
  return r.rows.map((x) => x.ref);
}
