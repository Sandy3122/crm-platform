// One lazy chunk for the small settings lists (sources, lost reasons, words, tags, profile). Each was a chunk of its own;
// together they cost less, because every chunk repeats its import and export lines and splits the helpers it shares into
// files of their own (the web size budget counts every chunk). The first one opened loads them all. Import it only through
// the routes' lazy(), never statically.
export { Component as ErasureReview } from './erasure-review';
export { Component as HeldRecords } from './held-records';
export { Component as Inactivity } from './inactivity';
export { Component as LostReasons } from './lost-reasons';
export { Component as Profile } from './profile';
export { Component as Referrers } from './referrers';
export { Component as SavedViews } from './saved-views';
export { Component as SignInPolicy } from './sign-in-policy';
export { Component as Sources } from './sources';
export { Component as Stages } from './stages';
export { Component as Tags } from './tags';
export { Component as Words } from './words';
