// Who sees which change feed entry, per record type: every module's answer in one table (M12-11, PADR-043). The feed route
// uses it, and webhook delivery will (M12-13). A record type without a rule does not compile here.
import { companyFeedRules } from '../modules/company/index.ts';
import { contactFeedRules } from '../modules/contact/index.ts';
import { conversationFeedRules } from '../modules/conversation/index.ts';
import { dealFeedRules } from '../modules/deal/index.ts';
import { inquiryFeedRules } from '../modules/inquiry/index.ts';
import { integrationFeedRules } from '../modules/integration/index.ts';
import { schedulingFeedRules } from '../modules/scheduling/index.ts';
import { taskFeedRules } from '../modules/task/index.ts';
import type { FeedRules } from '../platform/feed/index.ts';

export const feedRules: FeedRules = {
  ...contactFeedRules,
  ...companyFeedRules,
  ...inquiryFeedRules,
  ...dealFeedRules,
  ...taskFeedRules,
  ...conversationFeedRules,
  ...schedulingFeedRules,
  ...integrationFeedRules,
};
