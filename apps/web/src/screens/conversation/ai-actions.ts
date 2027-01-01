// The AI actions of the inbox (M15-IX group C): a summary of the chat, a suggested reply, and help with the text a staff member
// typed. Each answers text only: nothing is sent, stored or put in an address. The asked text and the answer live in React state
// of the screen that asked (never a query key, the page title, browser storage or a log), so they go with it.
import { api } from '@/api/client';
import { apiErrorFrom } from '@/api/errors';
import { aiRefusalWords } from './ai-words';

export type AssistKind = 'rewrite' | 'shorten' | 'friendlier' | 'translate';

/** The answer's text, or the refusal in words. Never throws. */
export type AiResult = { ok: true; text: string } | { ok: false; words: string };

async function ask(
  call: () => Promise<{ data?: { text: string }; error?: unknown; response: Response }>,
): Promise<AiResult> {
  try {
    const r = await call();
    if (r.response.ok && r.data) return { ok: true, text: r.data.text };
    return { ok: false, words: aiRefusalWords(await apiErrorFrom(r.response, r.error)) };
  } catch (error) {
    return { ok: false, words: aiRefusalWords(error) };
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
