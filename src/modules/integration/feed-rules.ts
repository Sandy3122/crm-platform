// Which change feed entries of the external booking connection a caller may see (M12-11, PADR-043): its routes need
// integrations.view for the whole tenant.
import type { FeedRule } from '../../platform/feed/index.ts';
import { INTEGRATIONS_VIEW } from './permissions.ts';

const tenantWide = (table: 'platform.unite_connection' | 'platform.sync_attention_item'): FeedRule => ({
  permissions: [INTEGRATIONS_VIEW],
  tenantWideOnly: true,
  readable: async (tx, { grants }, ids) => {
    if (!grants.has(INTEGRATIONS_VIEW)) return new Set();
    const rows = await tx.db.selectFrom(table).select('id').where('id', 'in', ids).execute();
    return new Set(rows.map((r) => r.id));
  },
});

/** The database allows the type, but nothing writes it and no route reads it: hidden from everyone. */
const nobody: FeedRule = { permissions: [], readable: async () => new Set() };

export const integrationFeedRules = {
  unite_connection: tenantWide('platform.unite_connection'),
  sync_attention_item: tenantWide('platform.sync_attention_item'),
  external_operation: nobody,
};
