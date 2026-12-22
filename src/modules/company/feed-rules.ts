// Which Company change feed entries a caller may see (M12-11, PADR-043): a Company has no Location, so `GET
// /v1/companies/{id}` answers every holder of companies.view.
import type { FeedRule } from '../../platform/feed/index.ts';

const company: FeedRule = {
  permissions: ['companies.view'],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny('companies.view')) return new Set();
    const rows = await tx.db.selectFrom('company.company').select('id').where('id', 'in', ids).execute();
    return new Set(rows.map((r) => r.id));
  },
};

export const companyFeedRules = { company };
