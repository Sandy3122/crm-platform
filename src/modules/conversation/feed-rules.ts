// Which thread change feed entries a caller may see (M12-11, PADR-043): as `GET /v1/conversations/{id}` decides, for many ids at
// once. The permission in the record's Location, and not while its Contact is held from the caller.
import type { FeedRule } from '../../platform/feed/index.ts';
import { contactsHeldFrom } from '../contact/index.ts';

const conversation: FeedRule = {
  permissions: ['conversations.view'],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny('conversations.view')) return new Set();
    const rows = (
      await tx.db
        .selectFrom('conversation.conversation')
        .select(['id', 'location_id', 'contact_id'])
        .where('id', 'in', ids)
        .execute()
    ).filter((r) => grants.has('conversations.view', r.location_id ?? undefined));
    const hidden = await contactsHeldFrom(
      tx,
      grants,
      rows.map((r) => r.contact_id),
    );
    return new Set(rows.filter((r) => r.contact_id === null || !hidden.has(r.contact_id)).map((r) => r.id));
  },
};

export const conversationFeedRules = { conversation };
