// A partner's sandbox tenant (M12-19; PADR-044, 060; owner decision 14 of M12), made by tools/ops/create-sandbox.ts: a
// tenant of kind `sandbox`, its one Location, its first admin by e-mail address and the made-up records.
//
// It can be repeated. The tenant id is computed from the partner's code and the number, so a second run, or two at once,
// finds the tenant instead of making another. A repeat does only what is missing; the loaded records are the last step, so
// once they are there nothing is done at all. A tenant with that id that is not a sandbox is never touched.
import { audit } from '../platform/audit/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Database, sql } from '../platform/db/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import { TENANT_ADMIN_ROLE } from '../platform/policy/index.ts';
import { sandboxTenantId } from '../platform/tenancy/sandbox-id.ts';
import {
  checkBy,
  finishTenant,
  type ProvisionedBy,
  ProvisioningIncomplete,
  ProvisioningRefused,
  provisionTenantForEmailAdmin,
  resumeTenantForEmailAdmin,
} from './provision.ts';
import { loadSandboxData, SANDBOX_DATA_LOADED, SandboxDataRefused } from './sandbox-data.ts';

export interface SandboxInput {
  partner: string;
  number: number;
  country: 'AE' | 'IN';
  adminEmail: string;
  by: ProvisionedBy;
}

export type SandboxState = 'none' | 'unfinished' | 'finished';

/** Where the sandbox stands. Throws ProvisioningRefused for a clinic with that id, and for a sandbox that has ended. */
export async function sandboxState(db: Database, tenantId: string): Promise<SandboxState> {
  // as the provisioning role: its own row only, and nothing of the tenant's data
  const row = await db.withProvisioner(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.tenant')
      .select(['kind', 'state'])
      .where('id', '=', tenantId)
      .executeTakeFirst(),
  );
  if (!row) return 'none';
  if (row.kind !== 'sandbox')
    throw new ProvisioningRefused('not_a_sandbox', 'the tenant with that id is not a sandbox');
  if (row.state !== 'active')
    throw new ProvisioningRefused(
      'sandbox_ended',
      'that sandbox is suspended, being offboarded or deleted: use the next --number for a new one',
    );
  return (await readInside(db, tenantId)).loaded ? 'finished' : 'unfinished';
}

const readInside = (db: Database, tenantId: string) =>
  db.withTenant(tenantId, async (tx) => {
    const loaded = await tx.db
      .selectFrom('platform.audit_log')
      .select('id')
      .where('action', '=', SANDBOX_DATA_LOADED)
      .limit(1)
      .executeTakeFirst();
    const admin = await tx.db
      .selectFrom('iam.role_assignment as a')
      .innerJoin('iam.role as r', 'r.id', 'a.role_id')
      .innerJoin('iam.membership as m', 'm.id', 'a.membership_id')
      .select('a.membership_id')
      .where('r.name', '=', TENANT_ADMIN_ROLE)
      .where('r.is_system', '=', true)
      .where('m.status', '=', 'active')
      .orderBy('a.membership_id')
      .limit(1)
      .executeTakeFirst();
    return { loaded: loaded !== undefined, admin: admin?.membership_id };
  });

/** A run that stopped between the tenant and its audit row left none, and the repair of the admin asks for it. */
const ensureProvisionedRow = (db: Database, tenantId: string, by: ProvisionedBy): Promise<void> =>
  db.withTenant(tenantId, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sandbox-made:${tenantId}`}, 0))`.execute(
      tx.db,
    );
    const there = await tx.db
      .selectFrom('platform.audit_log')
      .select('id')
      .where('action', '=', 'tenant.provisioned')
      .limit(1)
      .executeTakeFirst();
    if (there) return;
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'tenant.provisioned',
      entityType: 'tenant',
      entityId: tenantId,
      correlationId: by.correlationId,
      data: { operator: by.operator, ticket: by.ticket },
    });
  });

async function makeTenant(
  db: Database,
  keys: IdentityKeys,
  tenantId: string,
  i: SandboxInput,
  clock: Clock,
): Promise<string | undefined> {
  try {
    const name = `Sandbox ${i.partner} ${i.number}`;
    const made = await provisionTenantForEmailAdmin(
      db,
      keys,
      {
        tenant: {
          name,
          countryCode: i.country,
          locations: [{ name: 'Sample Clinic', countryCode: i.country }],
          tenantId,
          kind: 'sandbox',
        },
        adminEmail: i.adminEmail,
        by: i.by,
      },
      clock,
    );
    return made.adminMembershipId;
  } catch (e) {
    // another run of the same command was faster by a moment: go on as a repeat
    if ((e as { code?: string }).code === '23505' && (await sandboxState(db, tenantId)) !== 'none')
      return undefined;
    throw e;
  }
}

async function repairAdmin(
  db: Database,
  keys: IdentityKeys,
  tenantId: string,
  i: SandboxInput,
): Promise<string> {
  try {
    const r = await resumeTenantForEmailAdmin(db, keys, { tenantId, adminEmail: i.adminEmail, by: i.by });
    return r.adminMembershipId;
  } catch (e) {
    // another run of the same command gave the sandbox its admin a moment ago
    const admin =
      e instanceof ProvisioningRefused && e.code === 'already_finished'
        ? (await readInside(db, tenantId)).admin
        : undefined;
    if (admin) return admin;
    throw e;
  }
}

/** Makes the sandbox, or finishes one an earlier run left half done. `made`: this run had something to do. */
export async function createSandbox(
  db: Database,
  keys: IdentityKeys,
  i: SandboxInput,
  clock: Clock,
): Promise<{ tenantId: string; made: boolean }> {
  checkBy(i.by);
  const tenantId = sandboxTenantId(i.partner, i.number);
  const state = await sandboxState(db, tenantId);
  if (state === 'finished') return { tenantId, made: false };
  let admin = state === 'none' ? await makeTenant(db, keys, tenantId, i, clock) : undefined;
  try {
    if (admin === undefined) {
      await ensureProvisionedRow(db, tenantId, i.by);
      admin = (await readInside(db, tenantId)).admin ?? undefined;
      // the rules of `create-tenant --resume` hold: no person removed from the sandbox is brought back
      if (admin === undefined) admin = await repairAdmin(db, keys, tenantId, i);
      else await finishTenant(db, { tenantId, adminMembershipId: admin }, clock);
    }
    const currency = i.country === 'IN' ? 'INR' : 'AED';
    await loadSandboxData({ db, clock }, { tenantId, membershipId: admin, currency });
    return { tenantId, made: true };
  } catch (e) {
    if (e instanceof SandboxDataRefused) throw new ProvisioningRefused(e.code, e.message);
    if (e instanceof ProvisioningRefused || e instanceof ProvisioningIncomplete) throw e;
    throw new ProvisioningIncomplete(tenantId, e);
  }
}
