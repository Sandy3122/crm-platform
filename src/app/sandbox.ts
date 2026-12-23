// A partner's sandbox tenant (M12-19; PADR-044, 060; owner decision 14 of M12), made by tools/ops/create-sandbox.ts: a
// tenant of kind `sandbox`, its one Location, its first admin by e-mail address and the made-up records.
//
// It can be repeated. The tenant id is computed from the partner's code and the number, so a second run, or two at once,
// finds the tenant instead of making another. A repeat does only what is missing; the loaded records are the last step, so
// once they are there nothing is done at all. A repeat must name the same address and ticket. A tenant with that id that is not a sandbox is never touched.
import { audit } from '../platform/audit/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Database, sql, type TenantTx } from '../platform/db/index.ts';
import { addressDigest, type IdentityKeys } from '../platform/identity/index.ts';
import { TENANT_ADMIN_ROLE } from '../platform/policy/index.ts';
import { provisionTenant } from '../platform/tenancy/index.ts';
import { sandboxTenantId } from '../platform/tenancy/sandbox-id.ts';
import {
  checkBy,
  ensureEmailAdmin,
  finishTenant,
  type ProvisionedBy,
  ProvisioningIncomplete,
  ProvisioningRefused,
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

/** What the first run was given and every repeat must give again. The address is kept as a keyed digest only. */
type Claim = Pick<SandboxInput, 'adminEmail' | 'by'>;
const digestOf = (keys: IdentityKeys, tenantId: string, c: Claim): string =>
  addressDigest(keys, `sandbox_admin:${tenantId}`, c.adminEmail);

function sameClaim(data: unknown, digest: string, ticket: string): void {
  const d = data as { ticket?: unknown; admin_digest?: unknown };
  if (d.ticket !== ticket)
    throw new ProvisioningRefused('other_ticket', 'that sandbox was made for another ticket: give that one');
  if (d.admin_digest !== digest)
    throw new ProvisioningRefused(
      'other_address',
      'that sandbox was made for another e-mail address: give that one, or add the person on the Team screen',
    );
}

/**
 * Where the sandbox stands. Throws ProvisioningRefused for a clinic with that id, for a sandbox that has ended, and for one
 * that was made for another address or ticket.
 */
export async function sandboxState(
  db: Database,
  keys: IdentityKeys,
  tenantId: string,
  claim: Claim,
): Promise<SandboxState> {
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
  const inside = await readInside(db, tenantId);
  if (inside.made) sameClaim(inside.made.data, digestOf(keys, tenantId, claim), claim.by.ticket);
  return inside.loaded ? 'finished' : 'unfinished';
}

const madeRow = (tx: TenantTx) =>
  tx.db
    .selectFrom('platform.audit_log')
    .select('data')
    .where('action', '=', 'tenant.provisioned')
    .limit(1)
    .executeTakeFirst();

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
    return {
      loaded: loaded !== undefined,
      admin: admin?.membership_id ?? undefined,
      made: await madeRow(tx),
    };
  });

/**
 * Writes `tenant.provisioned` once, before any admin is added; whoever comes second (a repeat, or a run at the same moment)
 * must have been given the same ticket and address. So a run that stopped anywhere can be finished, and by nobody else.
 */
const claimSandbox = (db: Database, tenantId: string, digest: string, by: ProvisionedBy): Promise<void> =>
  db.withTenant(tenantId, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sandbox-made:${tenantId}`}, 0))`.execute(
      tx.db,
    );
    const there = await madeRow(tx);
    if (there) return sameClaim(there.data, digest, by.ticket);
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'tenant.provisioned',
      entityType: 'tenant',
      entityId: tenantId,
      correlationId: by.correlationId,
      data: { operator: by.operator, ticket: by.ticket, admin_digest: digest },
    });
  });

/** The tenant and its first rows, in one transaction. False: a run at the same moment was faster. */
async function makeTenant(db: Database, tenantId: string, i: SandboxInput, clock: Clock): Promise<boolean> {
  try {
    await provisionTenant(
      db,
      {
        tenantId,
        kind: 'sandbox',
        name: `Sandbox ${i.partner} ${i.number}`,
        countryCode: i.country,
        locations: [{ name: 'Sample Clinic', countryCode: i.country }],
      },
      clock,
    );
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return false;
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
  const state = await sandboxState(db, keys, tenantId, i);
  if (state === 'finished') return { tenantId, made: false };
  const mine = state === 'none' && (await makeTenant(db, tenantId, i, clock));
  // the faster run may have been for a clinic, or have ended meanwhile: asked again before anything is written
  if (!mine) await sandboxState(db, keys, tenantId, i);
  try {
    await claimSandbox(db, tenantId, digestOf(keys, tenantId, i), i.by);
    let admin = (await readInside(db, tenantId)).admin;
    if (admin !== undefined) await finishTenant(db, { tenantId, adminMembershipId: admin }, clock);
    else if (mine) admin = await ensureEmailAdmin(db, keys, { tenantId, adminEmail: i.adminEmail }, clock);
    // the rules of `create-tenant --resume` hold: no person removed from the sandbox is brought back
    else admin = await repairAdmin(db, keys, tenantId, i);
    const currency = i.country === 'IN' ? 'INR' : 'AED';
    await loadSandboxData({ db, clock }, { tenantId, membershipId: admin, currency });
    return { tenantId, made: true };
  } catch (e) {
    if (e instanceof SandboxDataRefused) throw new ProvisioningRefused(e.code, e.message);
    if (e instanceof ProvisioningRefused || e instanceof ProvisioningIncomplete) throw e;
    throw new ProvisioningIncomplete(tenantId, e);
  }
}
