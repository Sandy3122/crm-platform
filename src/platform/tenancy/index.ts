// Tenant provisioning (PADR-021, PADR-060): one command, one transaction, run by the provisioning role,
// which creates the tenant's first rows inside the new tenant's context but cannot read tenant data.
import type { Database } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';

export interface ProvisionInput {
  name: string;
  countryCode: string;
  locations: { name: string; countryCode: string; timeZone: string; phoneCountry: string }[];
  firstAdmin?: { issuer: string; subject: string };
}

export interface Provisioned {
  tenantId: string;
  locationIds: string[];
  adminMembershipId: string | undefined;
}

export async function provisionTenant(db: Database, input: ProvisionInput): Promise<Provisioned> {
  if (input.locations.length === 0) throw new Error('a tenant needs at least one Location');
  const tenantId = uuidv7();
  const locationIds = input.locations.map(() => uuidv7());
  let adminMembershipId: string | undefined;

  await db.withProvisioner(tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('platform.tenant')
      .values({ id: tenantId, name: input.name, country_code: input.countryCode })
      .execute();
    await tx
      .insertInto('platform.location')
      .values(
        input.locations.map((l, i) => ({
          id: locationIds[i],
          name: l.name,
          country_code: l.countryCode,
          time_zone: l.timeZone,
          phone_country: l.phoneCountry,
        })),
      )
      .execute();
    await tx.insertInto('platform.feed_state').defaultValues().execute();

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
