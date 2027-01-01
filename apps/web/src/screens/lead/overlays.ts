// One lazy chunk for the forms of a lead (edit, stage, booking). Each overlay used to be a chunk of its own; together
// they cost less, because every chunk repeats its import and export lines and splits the helpers it shares with the
// others into files of their own (the web size budget counts every chunk, lazy ones too). Nothing here is read with the
// page: the first overlay opened loads them all. Import it only through React's lazy(), never statically.
export { default as BookForm } from './book-form';
export { default as LeadForm } from './form';
export { default as StageForm } from './stage-form';
