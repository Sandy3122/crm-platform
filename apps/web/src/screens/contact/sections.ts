// The contact page's two lazy sections (contact times and ad sharing) in one chunk: they are always drawn together, and
// one chunk costs less than two (the web size budget counts every chunk; each repeats its import and export lines).
// Import it only through React's lazy(), never statically.
export { default as AdSharing } from './ad-sharing';
export { default as ContactTime } from './contact-time';
