// One lazy chunk for the record tabs of a Deal (parties, subjects): two chunks of their own cost more than one (the web size
// budget counts every chunk). Import it only through the routes' lazy(), never statically.
export { Component as Parties } from './parties';
export { Component as Subjects } from './subjects';
