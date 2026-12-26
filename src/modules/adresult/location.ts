// Whether a Location belongs to the business (RLS answers another business's like an unknown one). Its own file so that
// rules.ts and settings.ts can both use it without importing each other (M16-12a part 2b: settings.ts opens rows again through
// reopen.ts, which reads the rules' waiting times through rules.ts).
import type { TenantTx } from '../../platform/db/index.ts';

export async function locationExists(tx: TenantTx, locationId: string): Promise<boolean> {
  return !!(await tx.db
    .selectFrom('platform.location')
    .select('id')
    .where('id', '=', locationId)
    .executeTakeFirst());
}
