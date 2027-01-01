// The schema gate of the inbox's assignment features (M15-IX group A, schema 114): teams, the team of a chat, pins, chat tags
// and automatic sharing. A rolling deploy runs this build on an older schema too (SUPPORTED_SCHEMA.min 108), so nothing reads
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
