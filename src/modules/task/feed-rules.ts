// Which task change feed entries a caller may see (M12-11, PADR-043): as `GET /v1/tasks/{id}` decides, for many ids at
// once. The permission in the record's Location, and not while its Contact is held (from holders too: a held read is audited).
import type { FeedRule } from '../../platform/feed/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';

const task: FeedRule = {
  permissions: ['tasks.view'],
  readable: async (tx, { grants }, ids) => {
    if (!grants.hasAny('tasks.view')) return new Set();
    const rows = (
      await tx.db
        .selectFrom('task.task')
        .select(['id', 'location_id', 'contact_id'])
        .where('id', 'in', ids)
        .execute()
    ).filter((r) => grants.has('tasks.view', r.location_id ?? undefined));
    const held = await heldAmong(
      tx,
      'contact',
      rows.flatMap((r) => r.contact_id ?? []),
    );
    return new Set(rows.filter((r) => r.contact_id === null || !held.has(r.contact_id)).map((r) => r.id));
  },
};

export const taskFeedRules = { task };
