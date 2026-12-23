// Whether a tenant may reach the outside systems of a clinic: Unite, WhatsApp and Meta (M12-19; PADR-044, 060). A partner's
// sandbox (`platform.tenant.kind`) never may. Everything that builds a client of one of them, or connects one, asks here,
// before a secret is stored or read and before any call. The database refuses the connection rows as well
// (refuse_in_sandbox), so a caller that forgets to ask finds nothing to send through.
//
// Read in the tenant's own transaction, never as the dispatcher. Fails closed and out loud: a read that fails throws its own
// error, and a kind that is neither of the two throws TenantKindUnknown, so no call is made and the work item is retried and
// at last dead-lettered with an alert. Only a tenant that really is a sandbox is refused for good.
//
// NOT for webhooks: a sandbox sends them (M12-13), and their receiver is checked by src/platform/egress. NOT for staff mail.
import type { TenantTx } from '../db/index.ts';
import type { WorkKind } from '../work/index.ts';

export type TenantKind = 'standard' | 'sandbox';
export const SANDBOX_TENANT = 'sandbox_tenant';

export class OutsideRefused extends Error {
  readonly code = SANDBOX_TENANT;
  constructor() {
    super('a sandbox reaches no outside system');
    this.name = 'OutsideRefused';
  }
}

export class TenantKindUnknown extends Error {
  readonly code = 'tenant_kind_unknown';
  constructor() {
    super('the kind of the tenant could not be read');
    this.name = 'TenantKindUnknown';
  }
}

export async function tenantKindIn(tx: TenantTx): Promise<TenantKind> {
  const row = await tx.db
    .selectFrom('platform.tenant')
    .select('kind')
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  if (row?.kind !== 'standard' && row?.kind !== 'sandbox') throw new TenantKindUnknown();
  return row.kind;
}

/** Throws unless the transaction's tenant is a clinic. */
export async function requireOutside(tx: TenantTx): Promise<void> {
  if ((await tenantKindIn(tx)) !== 'standard') throw new OutsideRefused();
}

/** A work kind that calls an outside system: in a sandbox its item is dropped before the handler runs. */
export function outsideKind(kind: WorkKind): WorkKind {
  return {
    ...kind,
    handler: async (ctx) =>
      (await ctx.inTenant(tenantKindIn)) === 'standard'
        ? kind.handler(ctx)
        : { status: 'dropped', reason: SANDBOX_TENANT },
  };
}
