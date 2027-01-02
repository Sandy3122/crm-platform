// The schema gate of AI in the inbox (M15-IX group C, schema 116): the keys, the model per job, the business's AI settings, the AI
// log and the "Sent by AI" marker. SUPPORTED_SCHEMA.min is 116 since the export carries them (M15-FU-EXPORT); the gate stays, so nothing
// reads or writes them before this answers yes; the AI routes answer 503 schema_out_of_range below it and no auto-reply is queued.
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';

export const AI_SCHEMA = 116;

let ready = false;
/** Whether the database holds schema 116. Asked once until it answers yes. */
export async function aiReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= AI_SCHEMA;
  return ready;
}

/** For an AI route: 503 schema_out_of_range below schema 116. */
export async function requireAi(tx: TenantTx): Promise<void> {
  if (!(await aiReady(tx))) throw new ProblemError('schema_out_of_range');
}
