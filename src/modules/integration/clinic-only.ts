// The connect routes of Unite, WhatsApp and Meta refuse in a partner's sandbox (M12-19): after the permission and the
// body, before a credential is stored and before any call. The answer is the ordinary `bad_request` with a field code.
import type { TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { SANDBOX_TENANT, tenantKindIn } from '../../platform/tenancy/outside.ts';

export async function refuseInSandbox(tx: TenantTx): Promise<void> {
  if ((await tenantKindIn(tx)) !== 'standard')
    throw new ProblemError('bad_request', { errors: [{ field: 'connection', code: SANDBOX_TENANT }] });
}
