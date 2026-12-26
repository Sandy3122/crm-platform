// Tenant provisioning (PADR-021, PADR-060): one command, one transaction, run by the provisioning role,
// which creates the tenant's first rows inside the new tenant's context but cannot read tenant data.

import { type Clock, systemClock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import { isUuid, NIL_UUID, uuidv7 } from '../ids.ts';
import { findPack, insertSeededLocale, seedSettings } from '../locale/index.ts';
import type { TenantKind } from './outside.ts';
import { insertStartingPlan } from './plan.ts';

export { type TenantStanding, tenantOpenIn, tenantStandingIn } from './suspension.ts';

export interface ProvisionInput {
  name: string;
  countryCode: string;
  // timeZone and phoneCountry start from the Location country's pack when left out (the tenant edits them later)
  // M17-07: currency, when given, replaces the pack's in the Location's starting locale settings (the operator console's form)
  locations: {
    name: string;
    countryCode: string;
    timeZone?: string;
    phoneCountry?: string;
    currency?: string;
  }[];
  firstAdmin?: { issuer: string; subject: string };
  /**
   * M11-15: the new tenant's id when the caller chose it first (self-serve signup stores it on the used code before it
   * provisions, so a repeat hits this table's primary key instead of making a second tenant). Absent: a new uuidv7.
   */
  tenantId?: string;
  /**
   * M12-19: 'sandbox' only from tools/ops/create-sandbox.ts; absent everywhere else (signup, create-tenant): a clinic. It can
   * never be changed afterwards.
   */
  kind?: TenantKind;
}

export interface Provisioned {
  tenantId: string;
  locationIds: string[];
  adminMembershipId: string | undefined;
}

export async function provisionTenant(
  db: Database,
  input: ProvisionInput,
  clock: Clock = systemClock,
): Promise<Provisioned> {
  if (input.locations.length === 0) throw new Error('a tenant needs at least one Location');
  const resolved = input.locations.map((l) => {
    const pack = findPack(l.countryCode);
    const timeZone = l.timeZone ?? pack?.defaults.timeZone;
    const phoneCountry = l.phoneCountry ?? pack?.defaults.phoneCountry;
    if (!timeZone || !phoneCountry)
      throw new Error(`no country pack for ${l.countryCode}: give timeZone and phoneCountry`);
    return { ...l, pack, timeZone, phoneCountry };
  });
  if (input.tenantId !== undefined && !isUuid(input.tenantId)) throw new Error('tenantId must be a uuid');
  // the nil uuid is the secret store's platform scope (PLATFORM_SECRET_SCOPE): never a business's id (platform.tenant checks it too)
  if (input.tenantId === NIL_UUID) throw new Error('tenantId must not be the nil uuid');
  const tenantId = input.tenantId ?? uuidv7();
  const locationIds = input.locations.map(() => uuidv7());
  let adminMembershipId: string | undefined;

  await db.withProvisioner(tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('platform.tenant')
      .values({
        id: tenantId,
        name: input.name,
        country_code: input.countryCode,
        kind: input.kind ?? 'standard',
      })
      .execute();
    await tx
      .insertInto('platform.location')
      .values(
        resolved.map((l, i) => ({
          id: locationIds[i],
          name: l.name,
          country_code: l.countryCode,
          time_zone: l.timeZone,
          phone_country: l.phoneCountry,
        })),
      )
      .execute();
    // Starting locale settings come from the country's pack; no pack (another country): the operator sets them up.
    for (const [i, l] of resolved.entries()) {
      const id = locationIds[i];
      if (id && l.pack)
        await insertSeededLocale(
          tx,
          id,
          l.pack,
          clock,
          l.currency ? { ...seedSettings(l.pack), currency: l.currency } : undefined,
        );
    }
    await tx.insertInto('platform.feed_state').defaultValues().execute();
    // PADR-093 decision 3: a new tenant starts with new free-text custom fields defaulting to health (the only vertical
    // today is dental and healthcare). The tenant changes it through PATCH /v1/custom-field-settings.
    await tx
      .insertInto('platform.field_settings')
      .values({ free_text_default: 'health', updated_at: clock.now() })
      .execute();
    // PADR-097 (M11-02): every tenant starts on plan 1 with no overrides; the operator moves it (tools/ops/set-plan.ts).
    // ON CONFLICT DO NOTHING, so a repeated step never overwrites the operator's choice.
    await insertStartingPlan({ tenantId, db: tx }, clock.now());

    if (input.firstAdmin) {
      const { issuer, subject } = input.firstAdmin;
      const existing = await tx
        .selectFrom('iam.identity')
        .select('id')
        .where('issuer', '=', issuer)
        .where('subject', '=', subject)
        .executeTakeFirst();
      const identityId = existing?.id ?? uuidv7();
      if (!existing)
        await tx.insertInto('iam.identity').values({ id: identityId, issuer, subject }).execute();
      adminMembershipId = uuidv7();
      await tx
        .insertInto('iam.membership')
        .values({ id: adminMembershipId, identity_id: identityId })
        .execute();
    }

    // Active only when every step above succeeded (PADR-021); same transaction, so all or nothing.
    const activated = await tx
      .updateTable('platform.tenant')
      .set({ state: 'active', state_changed_at: new Date() })
      .where('id', '=', tenantId)
      .executeTakeFirst();
    if (activated.numUpdatedRows !== 1n) throw new Error('tenant activation failed');
  });

  return { tenantId, locationIds, adminMembershipId };
}

/**
 * One tenant's state (provisioning, active, suspended, offboarding, deleted), or null when no such tenant exists. Read as
 * the dispatcher role, the one role that may see any tenant's id and state; nothing else of the tenant is read. An
 * operator command checks it first, so it never writes for a tenant that is gone or leaving (M11-06).
 */
export async function tenantStateOf(db: Database, tenantId: string): Promise<string | null> {
  const row = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('state').where('id', '=', tenantId).executeTakeFirst(),
  );
  return row?.state ?? null;
}

/**
 * The ids of the tenants whose background work runs (state active or suspended), for a job that arms per-tenant work.
 * Read as the dispatcher role, the one role that may see every tenant's id and state (the application role sees only
 * its own tenant row, so without a tenant context it sees none). Ids only; nothing else of a tenant is read.
 */
export async function runnableTenantIds(db: Database): Promise<string[]> {
  const rows = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('id').where('state', 'in', ['active', 'suspended']).execute(),
  );
  return rows.map((r) => r.id);
}

/** One business's id with what the dispatcher role may see of it (id, state, mode; nothing else of the tenant). */
export interface BusinessIdState {
  id: string;
  state: string;
  mode: string;
}

/**
 * The operator console's list (M17-06): one page of business ids, newest id first, narrowed in SQL by what the dispatcher
 * may see (state, one whole id), with the total. Read as the dispatcher role; ids, states and modes only.
 */
export async function businessIdPage(
  db: Database,
  filter: { state?: string | undefined; id?: string | undefined; offset: number; limit: number },
): Promise<{ rows: BusinessIdState[]; total: number }> {
  return db.withDispatcher(async ({ db: d }) => {
    let q = d.selectFrom('platform.tenant');
    if (filter.state) q = q.where('state', '=', filter.state as never);
    if (filter.id) q = q.where('id', '=', filter.id);
    const rows = await q
      .select(['id', 'state', 'mode'])
      .orderBy('id', 'desc')
      .offset(filter.offset)
      .limit(filter.limit)
      .execute();
    const total = await q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow();
    return { rows: rows as BusinessIdState[], total: Number(total.n) };
  });
}

/**
 * System health (M17-19): every business that is not closed, the ids in `first` before the others, then newest id first,
 * with what the dispatcher may see of it (id, state, mode), at most `limit`, and how many there are in all. Read as the
 * dispatcher role; nothing else of a tenant.
 */
export async function liveBusinessIds(
  db: Database,
  limit: number,
  first: readonly string[] = [],
): Promise<{ rows: BusinessIdState[]; total: number }> {
  return db.withDispatcher(async ({ db: d }) => {
    const q = d.selectFrom('platform.tenant').where('state', '!=', 'deleted');
    const rows = await q
      .select(['id', 'state', 'mode'])
      .orderBy(sql`id = any(${[...first]}::uuid[])`, 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
    const total = await q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow();
    return { rows: rows as BusinessIdState[], total: Number(total.n) };
  });
}

/**
 * The ids of the tenants being offboarded, for the one job that goes on in some of them: the clearing of raw messages in a
 * clinic that was moved out (M12-07). The job itself asks each tenant whether it applies. Ids only, as the dispatcher role.
 */
export async function offboardingTenantIds(db: Database): Promise<string[]> {
  const rows = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('id').where('state', '=', 'offboarding').execute(),
  );
  return rows.map((r) => r.id);
}

/**
 * The ids of every tenant that still exists in any state but `deleted` (provisioning, active, suspended, offboarding),
 * for a platform operation that must reach a person wherever they still have a Membership (M10-04: the second-factor
 * reset ends sessions in each). Read as the dispatcher role, the one role that may see every tenant's id and state. Ids
 * only.
 */
export async function existingTenantIds(db: Database): Promise<string[]> {
  const rows = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('id').where('state', '!=', 'deleted').execute(),
  );
  return rows.map((r) => r.id);
}
