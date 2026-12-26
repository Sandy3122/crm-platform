// Who may try an automation with which lead (M16-08e, "try it"). The composition root joins the platform's try (it may not
// import a module) to the rules of the pages a person can open anyway, so a try never shows more than they do:
//  * the lead: the Lead routes' own rule (`leadForViewer`: `inquiries.view` in its Location); a held lead is not tried by
//    anyone, holders included (a holder's read is audited, and a try writes nothing); an erased lead or Contact neither;
//  * a condition on the Contact's tags: shown by the rule of the tags route (`contactTagsSeenBy`; treating is not enough);
//  * a `visit` condition: it looks at the Contact's bookings in every Location, so it is shown only to who holds
//    `bookings.view` for the whole business (a right for one Location is not enough, and judging only the bookings they
//    may see would differ from the engine).
// Nothing here writes or logs.
import { contactTagsSeenBy } from '../modules/contact/index.ts';
import { leadForViewer } from '../modules/inquiry/index.ts';
import { BOOKINGS_VIEW } from '../modules/scheduling/index.ts';
import type { RecordTryPort } from '../platform/automation/registry.ts';
import { erasedAmong } from '../platform/retention/index.ts';

export function inquiryTryPort(): RecordTryPort {
  return {
    entityType: 'inquiry',
    sight: async (tx, viewer, id) => {
      const seen = await leadForViewer(tx, viewer.grants, id);
      if (!seen || seen.held) return null;
      const { rec } = seen;
      if ((await erasedAmong(tx, [rec.id, rec.contactId])).size > 0) return null;
      return {
        contactTags: await contactTagsSeenBy(tx, viewer.grants, rec.contactId),
        // tenant-wide only: `has` without a Location answers for a grant of the whole business
        visits: viewer.grants.has(BOOKINGS_VIEW),
      };
    },
  };
}
