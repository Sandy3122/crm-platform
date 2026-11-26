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
// Nothing here logs: the key is a credential.
import type { Database } from '../db/index.ts';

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
      // two rows are enough to know the key is ambiguous
      .limit(2)
      .execute(),
  );
  const [row, ...more] = rows;
  if (!row || more.length > 0 || row.form_key !== formKey) return undefined;
  return {
    tenantId: row.tenant_id,
    formId: row.id,
    status: row.status,
    allowedOrigins: [...row.allowed_origins],
    ratePerMinute: row.rate_limit_per_minute,
    ratePerSource: row.rate_limit_per_source_per_minute,
  };
}
