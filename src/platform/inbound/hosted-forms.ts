// The tenant's hosted forms, for the admin (PADR-045 `05c` 299; M5-05 admin routes, M5-07 settings). A form is a key
// that a website or a server-side client names, the websites allowed to post to it and its two rate limits.
//
// Rules:
//   * The form key is made here, never chosen by a caller: 32 random base64url characters (192 bits), so a key cannot
//     be guessed and two forms never share one (the table is unique on tenant and key as well).
//   * Every call runs in the caller's tenant transaction (RLS): another tenant's form is not found, like an unknown one.
//   * Origins are checked before they reach the database: `scheme://host[:port]` exactly, https (http only for
//     localhost, for a developer's page), no path, no `*`, no `null`.
import { randomBytes } from 'node:crypto';
import type { TenantTx } from '../db/index.ts';
import { createHostedForm } from './index.ts';

export const MAX_ORIGINS = 20;
export const MAX_FORM_RATE = 10_000;
export const MAX_SOURCE_RATE = 1_000;

export interface HostedFormView {
  readonly id: string;
  readonly formKey: string;
  readonly allowedOrigins: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerSourcePerMinute: number;
  readonly status: 'active' | 'disabled';
  readonly createdAt: Date;
}

export interface HostedFormSettings {
  readonly allowedOrigins: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerSourcePerMinute: number;
}

/** A browser Origin exactly as a browser sends it, or false. */
export function isAllowedOrigin(value: string): boolean {
  if (value.length > 200) return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.origin !== value) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** The first setting that is not allowed (a field name), or undefined when all are. */
export function settingsProblem(s: HostedFormSettings): string | undefined {
  if (s.allowedOrigins.length < 1 || s.allowedOrigins.length > MAX_ORIGINS) return 'allowed_origins';
  if (new Set(s.allowedOrigins).size !== s.allowedOrigins.length) return 'allowed_origins';
  if (!s.allowedOrigins.every(isAllowedOrigin)) return 'allowed_origins';
  const int = (v: number, max: number) => Number.isInteger(v) && v >= 1 && v <= max;
  if (!int(s.rateLimitPerMinute, MAX_FORM_RATE)) return 'rate_limit_per_minute';
  if (!int(s.rateLimitPerSourcePerMinute, MAX_SOURCE_RATE)) return 'rate_limit_per_source_per_minute';
  return undefined;
}

const COLUMNS = [
  'id',
  'form_key',
  'allowed_origins',
  'rate_limit_per_minute',
  'rate_limit_per_source_per_minute',
  'status',
  'created_at',
] as const;

type Row = {
  id: string;
  form_key: string;
  allowed_origins: string[];
  rate_limit_per_minute: number;
  rate_limit_per_source_per_minute: number;
  status: 'active' | 'disabled';
  created_at: Date;
};

const view = (r: Row): HostedFormView => ({
  id: r.id,
  formKey: r.form_key,
  allowedOrigins: r.allowed_origins,
  rateLimitPerMinute: r.rate_limit_per_minute,
  rateLimitPerSourcePerMinute: r.rate_limit_per_source_per_minute,
  status: r.status,
  createdAt: new Date(r.created_at),
});

export async function listHostedForms(tx: TenantTx): Promise<HostedFormView[]> {
  const rows = await tx.db
    .selectFrom('inbound.hosted_form')
    .select([...COLUMNS])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map(view);
}

/** One form by its id (any status); undefined for an unknown id or another tenant's. */
export async function getHostedFormById(
  tx: TenantTx,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<HostedFormView | undefined> {
  let q = tx.db
    .selectFrom('inbound.hosted_form')
    .select([...COLUMNS])
    .where('id', '=', id);
  if (opts.lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r && view(r);
}

/** A new form with a key made here. The settings are checked by the caller (`settingsProblem`). */
export async function addHostedForm(tx: TenantTx, s: HostedFormSettings): Promise<HostedFormView> {
  const id = await createHostedForm(tx, {
    formKey: randomBytes(24).toString('base64url'),
    allowedOrigins: [...s.allowedOrigins],
    rateLimitPerMinute: s.rateLimitPerMinute,
    rateLimitPerSourcePerMinute: s.rateLimitPerSourcePerMinute,
  });
  return (await getHostedFormById(tx, id)) as HostedFormView;
}

/** Replaces a form's settings and status; undefined when the form is not this tenant's. */
export async function updateHostedForm(
  tx: TenantTx,
  id: string,
  s: HostedFormSettings & { status: 'active' | 'disabled' },
): Promise<HostedFormView | undefined> {
  const r = await tx.db
    .updateTable('inbound.hosted_form')
    .set({
      allowed_origins: [...s.allowedOrigins],
      rate_limit_per_minute: s.rateLimitPerMinute,
      rate_limit_per_source_per_minute: s.rateLimitPerSourcePerMinute,
      status: s.status,
    })
    .where('id', '=', id)
    .returning([...COLUMNS])
    .executeTakeFirst();
  return r && view(r);
}
