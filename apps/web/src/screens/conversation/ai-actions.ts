// The AI actions of the inbox (M15-IX group C): a summary of the chat, a suggested reply, and help with the text a staff member
// typed. Each answers text only: nothing is sent, stored or put in an address. The asked text and the answer live in React state
// of the screen that asked (never a query key, the page title, browser storage or a log), so they go with it.
import { api } from '@/api/client';
import { ApiError, apiErrorFrom } from '@/api/errors';
import { aiNeedsSetup, aiRefusalWords } from './ai-words';

export type AssistKind = 'rewrite' | 'shorten' | 'friendlier' | 'translate';

/**
 * The answer's text, or the refusal in words. Never throws. `why`: "setup" (a key, a switch or a model is missing: a person with the right
 * fixes it in Settings, and asking again changes nothing), "notyet" (the server has no AI yet) or "other" (a moment's trouble: trying again may work).
 */
export type AiWhy = 'setup' | 'notyet' | 'other';
export type AiResult = { ok: true; text: string } | { ok: false; words: string; why: AiWhy };

/** Once this business's AI has refused for lack of setup, the AI controls stay quietly off for the session (read by the inbox and the thread). */
export const AI_REFUSED = ['ai-setup-refused'] as const;

const refused = (error: unknown): AiResult => ({
  ok: false,
  words: aiRefusalWords(error),
  why: error instanceof ApiError && error.status === 503 ? 'notyet' : aiNeedsSetup(error) ? 'setup' : 'other',
});

async function ask(
  call: () => Promise<{ data?: { text: string }; error?: unknown; response: Response }>,
): Promise<AiResult> {
  try {
    const r = await call();
    if (r.response.ok && r.data) return { ok: true, text: r.data.text };
    return refused(await apiErrorFrom(r.response, r.error));
  } catch (error) {
    return refused(error);
  }
}

export const summarise = (id: string, language: string): Promise<AiResult> =>
  ask(() =>
    api().POST('/v1/conversations/{id}/ai/summary', { params: { path: { id } }, body: { language } }),
  );

export const draftReply = (id: string): Promise<AiResult> =>
  ask(() => api().POST('/v1/conversations/{id}/ai/reply-draft', { params: { path: { id } }, body: {} }));

export const assist = (
  id: string,
  instruction: AssistKind,
  text: string,
  language?: string,
): Promise<AiResult> =>
  ask(() =>
    api().POST('/v1/conversations/{id}/ai/assist', {
      params: { path: { id } },
      body: { instruction, text, ...(language ? { language } : {}) },
    }),
  );
