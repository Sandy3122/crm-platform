// The AI actions of the staff inbox (M15-IX group C; PADR-110 points 7 and 10, PADR-054 A): a staff member asks, reads the
// answer and decides. Nothing is sent to the customer and no text is stored: the answer goes back in the response only, and the
// one AI log row (ids, codes, token counts) is the whole record.
//  * POST /v1/conversations/{id}/ai/summary      {language?}                 a summary of the chat for staff
//  * POST /v1/conversations/{id}/ai/reply-draft  {}                          a suggested reply, for the reply box
//  * POST /v1/conversations/{id}/ai/assist       {instruction, text, language?}  the staff member's own text, rewritten,
//                                                shortened, translated, made friendlier or more formal, or corrected
// Who: a staff member's own session (not a service client, not an operator's hand-off session) who sees the chat
// (`conversations.view` at its Location, holds as for the thread: another business's or Location's chat answers 404) AND may
// read its message texts (the one body check, `bodiesVisibleTo`; else 403). The business's AI must be set up: without the
// platform's or the business's switch, a job switched on, a provider and a key, the answer is 400 with `errors[0].field = "ai"`
// and the gateway's code (`business_off`, `job_off`, `no_key`, ...), the same codes for a vendor that failed. Rate limited per
// person and per business (429). No Idempotency-Key: the idempotency store would keep the AI's answer for a day. A read that
// sends texts to the vendor writes one audit row `conversation.ai_assisted` (the chat, the job and a count, never a text).
// The vendor is called through the one gateway, outside the database transaction.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  type AiJob,
  type AiService,
  isAiGatewayError,
  readAiSettings,
  requireAi,
} from '../../platform/ai/index.ts';
import { audit } from '../../platform/audit/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import type { Grants } from '../../platform/policy/index.ts';
import {
  AI_CHAT_MESSAGES_MAX,
  ASSIST_INSTRUCTIONS,
  type AssistInstruction,
  assistPrompt,
  isLanguageTag,
  readChatTurns,
  replyDraftPrompt,
  type StaffPrompt,
  summaryPrompt,
} from './ai-chat.ts';
import type { ConversationRecord } from './commands.ts';

const NOTHING = { not: {} } as const;
const LANG = { type: 'string', minLength: 2, maxLength: 35 } as const;
const ASSIST_TEXT_MAX = 4096;

export interface AiRouteHelpers {
  visible: (p: PipelineContext, req: FastifyRequest, id: string) => Promise<ConversationRecord>;
  bodiesVisibleTo: (grants: Grants, locationId: string) => boolean;
  /** the process's AI; absent: every action answers 503 */
  ai?: AiService | undefined;
  limiter?: RateLimiter | undefined;
}

const answerSchema = {
  type: 'object',
  required: ['text', 'provider', 'model'],
  properties: { text: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } },
} as const;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export function registerConversationAiRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  h: AiRouteHelpers,
): void {
  /**
   * The checks of every action, in order, inside one tenant transaction: a staff member's own session, the chat (404), its
   * texts (403), schema 116, the rate limit, then what the action reads. Answers the prompt; the vendor is asked after.
   */
  const prepare = (
    req: FastifyRequest<{ Params: { id: string } }>,
    job: AiJob,
    build: (p: PipelineContext, rec: ConversationRecord) => Promise<{ prompt: StaffPrompt; count: number }>,
  ) =>
    pipeline.run(req, async (p) => {
      if (p.principal.kind !== 'membership' || p.principal.view !== undefined)
        throw new ProblemError('forbidden');
      const rec = await h.visible(p, req, req.params.id);
      if (!h.bodiesVisibleTo(await p.access.grants(), rec.locationId)) throw new ProblemError('forbidden');
      await requireAi(p.tx);
      if (!h.ai) throw new ProblemError('database_unavailable');
      h.limiter?.aiCall(p.principal.tenantId, p.principal.id);
      const { prompt, count } = await build(p, rec);
      await audit(p.tx, {
        actorType: 'membership',
        actorId: p.principal.id,
        correlationId: req.id,
        action: 'conversation.ai_assisted',
        entityType: 'conversation',
        entityId: rec.id,
        data: { job, count },
      });
      return { prompt, tenantId: p.principal.tenantId, membershipId: p.principal.id, conversationId: rec.id };
    });

  const ask = async (
    job: AiJob,
    req: FastifyRequest,
    a: { prompt: StaffPrompt; tenantId: string; membershipId: string; conversationId: string },
  ) => {
    const ai = h.ai as AiService;
    try {
      const out = await ai.gateway({ conversationId: a.conversationId, requestedBy: a.membershipId }).run({
        tenant: a.tenantId,
        job,
        input: { system: a.prompt.system, messages: a.prompt.messages },
        correlationId: req.id,
      });
      return { text: out.text.trim(), provider: out.provider, model: out.model };
    } catch (e) {
      if (isAiGatewayError(e)) return bad('ai', e.code);
      throw e;
    }
  };

  const businessName = async (p: PipelineContext) =>
    (
      await p.tx.db
        .selectFrom('platform.tenant')
        .select('name')
        .where('id', '=', p.tx.tenantId)
        .executeTakeFirst()
    )?.name ?? '';

  app.post<{ Params: { id: string }; Body: { language?: string } }>(
    '/v1/conversations/:id/ai/summary',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: NOTHING,
          properties: { language: LANG },
        },
        response: { 200: answerSchema },
      },
    },
    async (req, reply) => {
      const language = req.body?.language ?? 'en';
      const a = await prepare(req, 'summary', async (p, rec) => {
        if (!isLanguageTag(language)) bad('language', 'invalid');
        const chat = await readChatTurns(p.tx, rec.id, AI_CHAT_MESSAGES_MAX);
        if (chat.turns.length === 0) bad('conversation', 'no_messages');
        return {
          prompt: summaryPrompt({ businessName: await businessName(p), turns: chat.turns, language }),
          count: chat.turns.length,
        };
      });
      return reply.header('cache-control', 'no-store').send(await ask('summary', req, a));
    },
  );

  app.post<{ Params: { id: string }; Body: Record<string, never> }>(
    '/v1/conversations/:id/ai/reply-draft',
    {
      schema: {
        body: { type: ['object', 'null'], additionalProperties: NOTHING },
        response: { 200: answerSchema },
      },
    },
    async (req, reply) => {
      const a = await prepare(req, 'reply_draft', async (p, rec) => {
        const chat = await readChatTurns(p.tx, rec.id, AI_CHAT_MESSAGES_MAX);
        if (chat.turns.length === 0) bad('conversation', 'no_messages');
        const s = await readAiSettings(p.tx);
        return {
          prompt: replyDraftPrompt({
            businessName: await businessName(p),
            instructions: s.instructions,
            knowledge: s.knowledge,
            turns: chat.turns,
            maxLength: s.replyMaxLength,
          }),
          count: chat.turns.length,
        };
      });
      return reply.header('cache-control', 'no-store').send(await ask('reply_draft', req, a));
    },
  );

  app.post<{
    Params: { id: string };
    Body: { instruction: AssistInstruction; text: string; language?: string };
  }>(
    '/v1/conversations/:id/ai/assist',
    {
      schema: {
        body: {
          type: 'object',
          required: ['instruction', 'text'],
          additionalProperties: NOTHING,
          properties: {
            instruction: { type: 'string', enum: [...ASSIST_INSTRUCTIONS] },
            text: { type: 'string', minLength: 1, maxLength: ASSIST_TEXT_MAX },
            language: LANG,
          },
        },
        response: { 200: answerSchema },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const a = await prepare(req, 'assist', async () => {
        if (b.text.trim().length === 0) bad('text', 'required');
        if (b.instruction === 'translate' && b.language === undefined) bad('language', 'required');
        if (b.language !== undefined && !isLanguageTag(b.language)) bad('language', 'invalid');
        return {
          prompt: assistPrompt({
            instruction: b.instruction,
            text: b.text,
            ...(b.language !== undefined ? { language: b.language } : {}),
          }),
          count: 1,
        };
      });
      return reply.header('cache-control', 'no-store').send(await ask('assist', req, a));
    },
  );
}
