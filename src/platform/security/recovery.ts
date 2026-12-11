// Operator recovery for the IP allow-list (owner decision 2026-12-11, independent review of M9-07/08/09). An admin may
// confirm a change that locks every staff member out (M9-09's acknowledged lock-out); then nobody can reach the
// settings screen to undo it. This clears ONE tenant's list, so the tenant is unrestricted again (empty = opt-in off).
// Not an HTTP route and not a permission: only the operator command `tools/ops/clear-ip-allowlist.ts` calls it
// (runbook: docs/runbooks/ip-allowlist-lockout.md).
// Runs inside that tenant's own transaction (row level security keeps every other tenant's rows out of reach) and
// writes one audit row in the same transaction: who (the operator's handle), why (the ticket), how many entries went.
// No address is read, logged or audited. The tenant's name and state come back for the operator's own console only, so
// a mistyped id shows up as the wrong clinic before `--yes`; they are never logged or audited.
import { audit } from '../audit/index.ts';
import type { Database } from '../db/index.ts';

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface ClearIpAllowlistInput {
  tenantId: string;
  /** the operator's handle: a short code, never a name or an e-mail address */
  operator: string;
  /** the support ticket that asked for it: a short code */
  ticket: string;
  correlationId: string;
  /** count only: nothing is deleted and nothing is audited */
  dryRun?: boolean;
}

export type ClearIpAllowlistResult =
  | { tenantFound: false }
  | { tenantFound: true; name: string; state: string; entries: number; removed: number };

export class ClearIpAllowlistInputError extends Error {}

export async function clearIpAllowlistAsOperator(
  db: Database,
  input: ClearIpAllowlistInput,
): Promise<ClearIpAllowlistResult> {
  // checked before any SQL runs; the audit helper would refuse the same values, but only after the delete
  if (!CODE.test(input.operator)) throw new ClearIpAllowlistInputError('operator must be a short code');
  if (!CODE.test(input.ticket)) throw new ClearIpAllowlistInputError('ticket must be a short code');
  return db.withTenant(input.tenantId, async (tx) => {
    // the application role sees only the tenant row of its own context: no row = no such tenant
    const tenant = await tx.db
      .selectFrom('platform.tenant')
      .select(['name', 'state'])
      .where('id', '=', tx.tenantId)
      .executeTakeFirst();
    if (!tenant) return { tenantFound: false };
    const before = await tx.db
      .selectFrom('platform.tenant_ip_allowlist')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tx.tenantId)
      .executeTakeFirstOrThrow();
    const entries = Number(before.n);
    const found = { tenantFound: true as const, name: tenant.name, state: tenant.state };
    if (input.dryRun) return { ...found, entries, removed: 0 };
    const deleted = await tx.db
      .deleteFrom('platform.tenant_ip_allowlist')
      .where('tenant_id', '=', tx.tenantId)
      .executeTakeFirst();
    const removed = Number(deleted.numDeletedRows);
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'security.ip_allowlist.cleared_by_operator',
      entityType: 'tenant',
      entityId: tx.tenantId,
      correlationId: input.correlationId,
      data: { entries_removed: removed, operator: input.operator, ticket: input.ticket },
    });
    return { ...found, entries, removed };
  });
}
