// One lazy chunk for the record tabs of a Contact (leads, deals, activities, companies). Each tab used to be a chunk of its
// own; together they cost less, because every chunk repeats its import and export lines and splits the helpers it shares
// into files of their own (the web size budget counts every chunk). The first tab opened loads them all. Import it only
// through the routes' lazy(), never statically.
export { Component as Activities } from './activities';
export { Component as Companies } from './companies';
export { Component as Deals } from './deals';
export { Component as Leads } from './leads';
