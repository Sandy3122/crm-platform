// Helpers for the tests of M16-05 part 05a (inbound.lead_source, its keys, its inbox entries and its field map). Rows are written
// as SQL text, so a test can run the same statement as the owner role (to prove a CHECK or a key), as the application role inside
// a tenant (to prove a grant or row security) and as the router role. Synthetic data only.
import { randomBytes } from 'node:crypto';
import type { Client as PgClient } from 'pg';
import { uuidv7 } from '../../src/platform/ids.ts';

/** The one place the tests name the plan's columns for `inbound.lead_source`. */
export const SOURCE_TABLE = 'inbound.lead_source';

/** A literal for a SQL text: strings, numbers, null, Buffers (bytea), dates, and objects (jsonb). */
export function lit(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return `'${v.toISOString()}'`;
  if (Buffer.isBuffer(v)) return `'\\x${v.toString('hex')}'::bytea`;
  if (typeof v === 'object') return `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
  return `'${String(v).replaceAll("'", "''")}'`;
}

export const insertText = (table: string, row: Record<string, unknown>): string => {
  const cols = Object.keys(row);
  return `insert into ${table} (${cols.join(', ')}) values (${cols.map((c) => lit(row[c])).join(', ')})`;
};

/** 32 URL-safe characters that start with `tag` (the public id of a source: the plan says 32 random base64url characters). */
export const publicId = (tag: string): string =>
  `${tag}${'x'.repeat(32)}`.slice(0, 32).replace(/[^A-Za-z0-9_-]/g, 'x');

let extra: Promise<Record<string, () => unknown>> | undefined;
/**
 * A column of the table that the plan leaves to the builder (the random salt of the duplicate key, M5) may be NOT NULL without a
 * default. These tests do not care about its name: it gets a random value of its type here. A required column of another type
 * stops the test with its name, so the builder sees it at once.
 */
function requiredExtras(c: PgClient): Promise<Record<string, () => unknown>> {
  extra ??= c
    .query(
      `select column_name, data_type from information_schema.columns
        where table_schema = 'inbound' and table_name = 'lead_source' and is_nullable = 'NO' and column_default is null`,
    )
    .then((r) => {
      const out: Record<string, () => unknown> = {};
      for (const { column_name, data_type } of r.rows as { column_name: string; data_type: string }[]) {
        if (data_type === 'bytea') out[column_name] = () => randomBytes(16);
        else if (data_type === 'text') out[column_name] = () => randomBytes(16).toString('hex');
        else out[column_name] = () => undefined;
      }
      return out;
    });
  return extra;
}

export interface SourceOptions {
  /** the tag the public id starts with; also in the name */
  tag: string;
  status?: string;
  over?: Record<string, unknown>;
}

/** The insert of one lead source for `tenantId`, with the columns the plan names (and a value for any other required one). */
export async function sourceText(
  owner: PgClient,
  tenantId: string,
  locationId: string,
  o: SourceOptions,
): Promise<string> {
  const row: Record<string, unknown> = {
    tenant_id: tenantId,
    id: uuidv7(),
    name: `Source ${o.tag}`,
    public_id: publicId(o.tag),
    location_id: locationId,
    status: o.status ?? 'active',
    ...o.over,
  };
  for (const [col, make] of Object.entries(await requiredExtras(owner)))
    if (!(col in row) && !(col === 'tenant_id')) {
      const v = make();
      if (v === undefined)
        throw new Error(
          `inbound.lead_source.${col} is NOT NULL without a default and the test cannot fill it`,
        );
      row[col] = v;
    }
  return insertText(SOURCE_TABLE, row);
}

/** Inserts one source as the owner role and answers its id. */
export async function addSource(
  owner: PgClient,
  tenantId: string,
  locationId: string,
  o: SourceOptions,
): Promise<{ id: string; publicId: string }> {
  const id = (o.over?.id as string | undefined) ?? uuidv7();
  await owner.query(await sourceText(owner, tenantId, locationId, { ...o, over: { ...o.over, id } }));
  return { id, publicId: (o.over?.public_id as string | undefined) ?? publicId(o.tag) };
}

export interface KeyOptions {
  id?: string;
  endpoint?: string | null;
  source?: string | null;
  scheme?: 'v1' | 'v2a';
  publicKey?: string | null;
  /** null: the current key */
  retireAt?: Date | null;
}
const AT = new Date('2026-12-24T09:00:00Z');
const PUBLIC_KEY = `whpk_${'A'.repeat(43)}=`;

/** One row of platform.webhook_key. A current source key is v1 and has no public key; an endpoint key is v2a unless told otherwise. */
export function keyText(tenantId: string, o: KeyOptions): string {
  const id = o.id ?? uuidv7();
  const scheme = o.scheme ?? (o.source ? 'v1' : 'v2a');
  return insertText('platform.webhook_key', {
    tenant_id: tenantId,
    id,
    endpoint_id: o.endpoint ?? null,
    lead_source_id: o.source ?? null,
    signature_scheme: scheme,
    secret_ref: `sec_webhook_key_${id.replaceAll('-', '')}`,
    public_key: o.publicKey === undefined ? (scheme === 'v2a' ? PUBLIC_KEY : null) : o.publicKey,
    created_at: AT,
    retire_at: o.retireAt === undefined ? null : o.retireAt,
  });
}

/** What a run of SQL gave: 'ok', or the SQLSTATE and the name of the check or key that refused it (as the owner role). */
export const outcome = (c: PgClient, text: string) =>
  c.query(text).then(
    () => ({ code: 'ok', constraint: '' }),
    (e: { code?: string; constraint?: string }) => ({ code: e.code ?? '', constraint: e.constraint ?? '' }),
  );
