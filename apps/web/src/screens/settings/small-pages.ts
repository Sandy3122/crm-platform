// One lazy chunk for the small settings pages (sources, lost reasons, words, tags, profile, the AI assistant and the pages below). Each
// was a chunk of its own; together they cost less, because every chunk repeats its import and export lines and splits the helpers it
// shares into files of their own (the web size budget counts every chunk). M15-IX group C took fourteen more pages in to make room
// for the AI assistant: all JavaScript went from over the 760 kB limit to 752.5 kB (gzip, size-limit). The first one opened loads them all. Import it only through
// the routes' lazy(), never statically.
export { Component as AiAssistant } from './ai-assistant';
export { Component as Attention } from './attention';
export { Component as Billing } from './billing';
export { Component as BookingSetup } from './booking-setup';
export { Component as CustomFields } from './custom-fields';
export { Component as ErasureReview } from './erasure-review';
export { Component as FieldVisibility } from './field-visibility';
export { Component as HeldRecords } from './held-records';
export { Component as Inactivity } from './inactivity';
export { Component as InboxSetup } from './inbox';
export { Component as IpRestrictions } from './ip-restrictions';
export { Component as Locations } from './locations';
export { Component as LostReasons } from './lost-reasons';
export { Component as NotificationTypes } from './notification-types';
export { Component as OperatorAccess } from './operator-access';
export { Component as Products } from './products';
export { Component as Profile } from './profile';
export { Component as Referrers } from './referrers';
export { Component as Roles } from './roles';
export { Component as SavedViews } from './saved-views';
export { Component as SecondFactor } from './second-factor';
export { Component as SignInPolicy } from './sign-in-policy';
export { Component as Sources } from './sources';
export { Component as Stages } from './stages';
export { Component as Tags } from './tags';
export { Component as Team } from './team';
export { Component as Usage } from './usage';
export { Component as Words } from './words';
