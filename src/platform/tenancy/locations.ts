// Adding a Location to an existing tenant (PADR-022, PADR-097; M11-03). The ONE path a tenant's Location is made after
// provisioning; provisioning itself (src/platform/tenancy/index.ts) creates the starting set and is not capped. The plan's
// `locations` cap blocks the addition only: a tenant over the cap after a downgrade keeps every Location it has.
// The count and the insert are one step under a per-tenant advisory lock, inside the caller's tenant transaction.
import { type Clock, systemClock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { checkCap, enforce } from '../limits/index.ts';
import { limitsIn } from '../limits/resolver.ts';
import { findPack, insertSeededLocale } from '../locale/index.ts';

export interface NewLocation {
  name: string;
  countryCode: string;
  timeZone?: string;
  phoneCountry?: string;
}

/** Makes the Location, or refuses with `plan_limit_reached` (field `locations`) when the plan's cap is already used. */
export async function createLocation(
  tx: TenantTx,
  input: NewLocation,
  clock: Clock = systemClock,
): Promise<{ id: string }> {
  const pack = findPack(input.countryCode);
  const timeZone = input.timeZone ?? pack?.defaults.timeZone;
  const phoneCountry = input.phoneCountry ?? pack?.defaults.phoneCountry;
  if (!timeZone || !phoneCountry)
    throw new Error(`no country pack for ${input.countryCode}: give timeZone and phoneCountry`);
  await sql`select pg_advisory_xact_lock(hashtextextended('locations:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
  const row = await tx.db
    .selectFrom('platform.location')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  enforce(checkCap(await limitsIn(tx), 'locations', Number(row.n), 1));
  const id = uuidv7();
  await tx.db
    .insertInto('platform.location')
    .values({
      id,
      name: input.name,
      country_code: input.countryCode,
      time_zone: timeZone,
      phone_country: phoneCountry,
    })
    .execute();
  if (pack) await insertSeededLocale(tx.db, id, pack, clock);
  return { id };
}
