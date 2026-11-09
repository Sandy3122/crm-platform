// The ONE inactivity config of this deployment (M1-11b): the API (routes, setup seeding, work kinds) and the worker
// (work kinds) import this same value, so they cannot drift. The dental template until src/verticals/dental exists; a
// template range outside the platform bounds throws here, at start.
import { dentalInquiryTemplate, inactivityConfig } from '../modules/inquiry/index.ts';

export const inactivity = inactivityConfig(dentalInquiryTemplate.inactivityDays);
