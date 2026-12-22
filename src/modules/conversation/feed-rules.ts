// Which thread change feed entries a caller may see (M12-11, PADR-043): as `GET /v1/conversations/{id}` decides, for many ids at
// once. The permission in the record's Location, and not while its Contact is held (from holders too: a held read is audited).
import type { FeedRule } from '../../platform/feed/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';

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
    ).filter((r) => grants.has('conversations.view', r.location_id));
    const held = await heldAmong(
      tx,
      'contact',
      rows.flatMap((r) => r.contact_id ?? []),
    );
    return new Set(rows.filter((r) => r.contact_id === null || !held.has(r.contact_id)).map((r) => r.id));
  },
};

export const conversationFeedRules = { conversation };
