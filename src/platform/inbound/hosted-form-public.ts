// The public hosted-form key lookup (M5-07; PADR-003, 019, 045 `05c` 299; `05f` §7.1 item 17, migration 000040 block 2).
//
// A public submission carries no token and no session: the form key in the path is the only thing that names a form,
// so this is the one place a request without a tenant finds its tenant. It reads through the router role, which may
// see the approved columns of `inbound.hosted_form` across tenants (ids, key, status, origins and the two limits) and
// nothing else.
//
// A key is unique only inside one tenant (the 000040 audit condition): when more than ONE form matches, the answer is
// "unknown" (undefined), never a pick, whether the other row is active or disabled. A disabled form is returned with
// its status; the route answers it like an unknown key.
//
// One exception (M12-05): a clinic that was moved to another tenant has the same form (the same id) in both until the old one is
// deleted. A tenant that is marked as moved to the other gives way, so the clinic's website form goes on in the new tenant.
// After a cancelled move the mark is on the other one, so the old tenant answers again.
// Nothing here logs: the key is a credential.
import { type Database, sql } from '../db/index.ts';

export interface PublicHostedForm {
  readonly tenantId: string;
  readonly formId: string;
  readonly status: 'active' | 'disabled';
  readonly allowedOrigins: readonly string[];
  readonly ratePerMinute: number;
  readonly ratePerSource: number;
}

/** The form a public key names, or undefined for an unknown, empty or ambiguous key. */
export async function lookupHostedFormByKey(
  db: Database,
  formKey: string,
): Promise<PublicHostedForm | undefined> {
  if (formKey.length === 0) return undefined;
  const rows = await db.withRouter((tx) =>
    tx.db
      .selectFrom('inbound.hosted_form')
      .select([
        'id',
        'tenant_id',
        'form_key',
        'status',
        'allowed_origins',
        'rate_limit_per_minute',
        'rate_limit_per_source_per_minute',
      ])
      .where('form_key', '=', formKey)
      // more than a clinic moved a few times can have: ambiguous
      .limit(MAX_COPIES + 1)
      .execute(),
  );
  const row = rows.length <= 1 ? rows[0] : await theOneNotMoved(db, rows);
  if (!row || row.form_key !== formKey) return undefined;
  return {
    tenantId: row.tenant_id,
    formId: row.id,
    status: row.status,
    allowedOrigins: [...row.allowed_origins],
    ratePerMinute: row.rate_limit_per_minute,
    ratePerSource: row.rate_limit_per_source_per_minute,
  };
}

const MAX_COPIES = 5;

/** Of several copies of one form, the one whose tenant was not moved to the tenant of another copy; undefined unless exactly one. */
async function theOneNotMoved<T extends { id: string; tenant_id: string }>(
  db: Database,
  rows: readonly T[],
): Promise<T | undefined> {
  if (rows.length > MAX_COPIES || new Set(rows.map((r) => r.id)).size !== 1) return undefined;
  const left: T[] = [];
  for (const row of rows) {
    // each tenant's own row, read as that tenant
    const r = await db.withTenant(row.tenant_id, (tx) =>
      sql<{ moved_to: string | null }>`
        select moved_to from platform.tenant where id = ${row.tenant_id}`.execute(tx.db),
    );
    const movedTo = r.rows[0]?.moved_to;
    if (!movedTo || !rows.some((o) => o.tenant_id === movedTo)) left.push(row);
  }
  return left.length === 1 ? left[0] : undefined;
}
