// One lazy chunk for the dialogs and sheets of a chat thread and its customer panel. Each overlay used to be a chunk of
// its own; together they cost less, because every chunk repeats its import and export lines and splits the helpers it
// shares with the others into files of their own (the web size budget counts every chunk, lazy ones too). Nothing here
// is read with the page: the first overlay opened loads them all. Import it only through React's lazy(), never
// statically.
export { default as BookVisit } from './book-visit';
export { default as LinkLeadDialog } from './link-lead-dialog';
export { default as PickPatientDialog } from './pick-patient-dialog';
export { default as SentTwiceDialog } from './sent-twice-dialog';
export { default as TemplateDialog } from './template-dialog';
