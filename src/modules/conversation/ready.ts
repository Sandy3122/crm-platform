// The schema gate of the inbox's assignment features (M15-IX group A, schema 114): teams, the team of a chat, pins, chat tags
// and automatic sharing. SUPPORTED_SCHEMA.min is 116 now (M15-FU-EXPORT); the gate stays from when it was 108, so nothing reads
// or writes those tables or the column before this answers yes; the new routes answer 503 schema_out_of_range below it.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';

export const INBOX_SCHEMA = 114;

let ready = false;
/** Whether the database holds schema 114. Asked once until it answers yes. */
export async function inboxReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= INBOX_SCHEMA;
  return ready;
}

/** For a route of the new features: 503 schema_out_of_range below schema 114. */
export async function requireInbox(tx: TenantTx): Promise<void> {
  if (!(await inboxReady(tx))) throw new ProblemError('schema_out_of_range');
}

// M15-IX group B (schema 115): internal notes and their mentions, quick replies, staff uploads and the media links. The same rule:
// nothing reads or writes them before this answers yes; their routes answer 503 below it.
export const NOTES_SCHEMA = 115;

let notes = false;
/** Whether the database holds schema 115. Asked once until it answers yes. */
export async function notesReady(tx: TenantTx): Promise<boolean> {
  if (notes) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  notes = (r.rows[0]?.v ?? 0) >= NOTES_SCHEMA;
  return notes;
}

/** For a route of group B: 503 schema_out_of_range below schema 115. */
export async function requireNotes(tx: TenantTx): Promise<void> {
  if (!(await notesReady(tx))) throw new ProblemError('schema_out_of_range');
}
