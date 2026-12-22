// Which Deal change feed entries a caller may see (M12-11, PADR-043): as `GET /v1/deals/{id}` decides, for many ids at
// once. The permission in the record's Location, and not while its Contact is held from the caller.
import type { FeedRule } from '../../platform/feed/index.ts';
import { contactsHeldFrom } from '../contact/index.ts';

const deal: FeedRule = {
  permissions: ['deals.view'],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny('deals.view')) return new Set();
    const rows = (
      await tx.db
        .selectFrom('deal.deal')
        .select(['id', 'location_id', 'primary_contact_id'])
        .where('id', 'in', ids)
        .execute()
    ).filter((r) => grants.has('deals.view', r.location_id ?? undefined));
    const hidden = await contactsHeldFrom(
      tx,
      grants,
      rows.map((r) => r.primary_contact_id),
    );
    return new Set(
      rows.filter((r) => r.primary_contact_id === null || !hidden.has(r.primary_contact_id)).map((r) => r.id),
    );
  },
};

export const dealFeedRules = { deal };
