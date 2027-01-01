// The AI log (M15-IX group C, schema 116; PADR-054 F, PADR-110 points 8 and 10): one row per AI call of a staff job and one per
// auto-reply run, with ids, codes, counts and times only. NEVER a prompt, an answer, a message text or a key. It meters the
// business's use (tokens per job) and is the record the auto-reply's own rules read (a hand-off stops AI on the chat until staff
// write). Written inside the caller's tenant transaction.
import type { TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { type AiJob, type AiProvider, isAiJob, isAiProvider } from './types.ts';

const OUTCOME = /^[a-z_]{1,48}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export interface AiLogRow {
  job: AiJob;
  conversationId?: string | null | undefined;
  requestedBy?: string | null | undefined;
  provider?: AiProvider | null | undefined;
  model?: string | null | undefined;
  /** `ok`, `sent`, a hand-off or no-reply reason, or a gateway error code */
  outcome: string;
  tokensIn?: number | undefined;
  tokensOut?: number | undefined;
  durationMs?: number | undefined;
  at: Date;
}

const count = (n: number | undefined) =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 2_000_000_000) : 0;

/** Writes one row. A value that is not an id or a code is left out (or refused, for the job and the outcome). */
export async function writeAiLog(tx: TenantTx, r: AiLogRow): Promise<void> {
  if (!isAiJob(r.job) || !OUTCOME.test(r.outcome))
    throw new Error('ai log: the job or the outcome is not a code');
  await tx.db
    .insertInto('ai.reply_log')
    .values({
      job: r.job,
      conversation_id: r.conversationId && isUuid(r.conversationId) ? r.conversationId : null,
      requested_by: r.requestedBy && isUuid(r.requestedBy) ? r.requestedBy : null,
      provider: r.provider && isAiProvider(r.provider) ? r.provider : null,
      model: typeof r.model === 'string' && MODEL.test(r.model) ? r.model : null,
      outcome: r.outcome,
      tokens_in: count(r.tokensIn),
      tokens_out: count(r.tokensOut),
      duration_ms: count(r.durationMs),
      at: r.at,
    })
    .execute();
}

/** The time of the chat's latest auto-reply hand-off, or null (AI stays quiet on the chat after it until staff write). */
export async function lastAutoReplyHandoff(tx: TenantTx, conversationId: string): Promise<Date | null> {
  const r = await tx.db
    .selectFrom('ai.reply_log')
    .select('at')
    .where('conversation_id', '=', conversationId)
    .where('job', '=', 'auto_reply')
    .where('outcome', 'like', 'handoff\\_%')
    .orderBy('at', 'desc')
    .limit(1)
    .executeTakeFirst();
  return r ? new Date(r.at) : null;
}

/** The times of the automatic replies the assistant sent on the chat since `since` (the caps). */
export async function autoRepliesSentSince(
  tx: TenantTx,
  conversationId: string,
  since: Date,
): Promise<Date[]> {
  const rows = await tx.db
    .selectFrom('ai.reply_log')
    .select('at')
    .where('conversation_id', '=', conversationId)
    .where('job', '=', 'auto_reply')
    .where('outcome', '=', 'sent')
    .where('at', '>', since)
    .execute();
  return rows.map((r) => new Date(r.at));
}
