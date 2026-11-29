// The unresolved-identity queue for the reports hub (M7-06): threads held for staff because the sender could not be tied
// to one Contact (PADR-014 amendment E; the inbox "held" filter). The Conversation module owns its table, so it counts
// its own: the platform's queue hub only asks. The count is of the threads THIS viewer may open: the Location scope of
// `conversations.view`, and a thread of a Contact held from the viewer (a retention hold without `retention_hold.view`)
// is not counted, so the number never says a held record exists. Nothing is audited here (a count shows no record).
import type { QueueSource } from '../../platform/reporting/index.ts';
import { getContact, heldVisibleTo } from '../contact/index.ts';
import { listConversations } from './commands.ts';

const CAP = 500;

export const unresolvedIdentityQueue: QueueSource = {
  key: 'unresolved_identity',
  async read(tx, access) {
    const grants = await access.grants();
    if (!grants.hasAny('conversations.view')) return [];
    const scope = grants.locations('conversations.view');
    const locations = scope === 'all' ? 'all' : scope === 'none' ? [] : scope.locationIds;
    const rows = await listConversations(tx, { limit: CAP + 1, locations, identityState: 'held_for_staff' });
    let count = 0;
    let oldest: Date | null = null;
    for (const r of rows.slice(0, CAP)) {
      if (r.contactId !== null) {
        const c = await getContact(tx, r.contactId);
        if (!c || !(await heldVisibleTo(tx, grants, c))) continue;
      }
      count += 1;
      if (!oldest || r.createdAt < oldest) oldest = r.createdAt;
    }
    return [
      {
        key: 'unresolved_identity',
        status: 'ok',
        count,
        capped: rows.length > CAP,
        oldestAt: oldest,
        path: '/v1/conversations?held=true',
      },
    ];
  },
};
