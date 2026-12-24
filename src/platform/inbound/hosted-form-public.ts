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
// One exception (M12-05): a clinic that is moved to another tenant has the same form (the same id) in both until the old one is
// deleted. The old tenant is unknown from the start of the move, the new one until it was opened after it: whatever either
// took in between could be lost, so the visitor is told "not sent". After a cancelled move the old tenant answers again.
// Nothing here logs: the key is a credential.
import type { Database, TenantTx } from '../db/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { MAX_COPIES, standingOf, theOneThatTakesEntries } from './public-key.ts';

export interface PublicHostedForm {
  readonly tenantId: string;
  readonly formId: string;
  readonly status: 'active' | 'disabled';
  readonly allowedOrigins: readonly string[];
  readonly ratePerMinute: number;
  readonly ratePerSource: number;
}

/**
 * The form a public key names while its clinic takes entries (M12-05), or undefined: what the public route asks. The lookup itself
 * reads through the router role alone; the clinic's own row is read as that clinic.
 */
export async function openHostedFormByKey(
  db: Database,
  formKey: string,
): Promise<PublicHostedForm | undefined> {
  const form = await lookupHostedFormByKey(db, formKey);
  if (!form) return undefined;
  return (await db.withTenant(form.tenantId, standingOf)).takesEntries ? form : undefined;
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
  const row = rows.length <= 1 ? rows[0] : await theOneThatTakesEntries(db, rows);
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

/**
 * For the transaction that stores an entry: whether this tenant still takes entries. The shared lifecycle lock is held to its
 * end, so a move that begins meanwhile either is seen here or waits until the entry is stored.
 */
export async function takesFormEntries(tx: TenantTx): Promise<boolean> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  return (await standingOf(tx)).takesEntries;
}
