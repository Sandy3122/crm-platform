// Google Gemini, generateContent. Read on 2027-01-01 from Google's own documentation:
//   * base https://generativelanguage.googleapis.com/v1beta; the key in the `x-goog-api-key` header (never the `?key=` query
//     form, so a key is never in a URL)   https://aistudio.google.com/docs/api-key
//   * POST /v1beta/models/{model}:generateContent {contents:[{role user|model, parts:[{text}]}], systemInstruction:{parts:
//     [{text}]}, generationConfig:{maxOutputTokens, temperature 0..2 (ignored on the newest Flash models)}}; answer
//     candidates[].content.parts[].text, candidates[].finishReason (STOP, MAX_TOKENS, SAFETY, RECITATION, BLOCKLIST,
//     PROHIBITED_CONTENT, SPII, ...), usageMetadata.promptTokenCount / candidatesTokenCount, promptFeedback.blockReason
//     (set: the prompt was blocked, no candidates). No version header: the version is the path.
//     https://aistudio.google.com/api-reference/generate-content/generate-content.md
//   * GET /v1beta/models?pageSize (default 50, at most 1000) &pageToken; answer models[] {name "models/...",
//     supportedGenerationMethods[]}, nextPageToken   https://aistudio.google.com/api-reference/models/list-models.md
//   * errors: 400 INVALID_ARGUMENT (also a bad key, reason API_KEY_INVALID), 403 PERMISSION_DENIED, 404, 429
//     RESOURCE_EXHAUSTED (retry), 500 and 503 (retry), 504   https://aistudio.google.com/docs/api-errors.md
import { type AiHttpOptions, callVendor, checkModelId, count, isObj } from '../http.ts';
import {
  AiGatewayError,
  type AiModelInfo,
  type AiStopReason,
  type CompleteRequest,
  type CompleteResult,
  type ProviderAdapter,
} from '../types.ts';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_PAGES = 5;
const BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE']);

const headers = (key: string) => ({ 'x-goog-api-key': key });

/** `models/gemini-x` or `gemini-x` to the path segment, refused when it is not a plain model code. */
export function geminiModelPath(model: string): string {
  const id = checkModelId(model).replace(/^models\//, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new AiGatewayError('invalid_input');
  return `models/${id}`;
}

function stopOf(v: unknown): AiStopReason {
  if (v === 'STOP') return 'end';
  if (v === 'MAX_TOKENS') return 'max_tokens';
  if (typeof v === 'string' && BLOCKED.has(v)) return 'refused';
  return 'other';
}

export function geminiRequestBody(req: CompleteRequest): Record<string, unknown> {
  return {
    contents: req.messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }],
    })),
    systemInstruction: { parts: [{ text: req.system }] },
    generationConfig: {
      maxOutputTokens: req.maxTokens,
      ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
    },
  };
}

export function parseGeminiAnswer(body: unknown): CompleteResult {
  if (!isObj(body)) throw new AiGatewayError('invalid_answer');
  const usage = isObj(body.usageMetadata) ? body.usageMetadata : {};
  const tokens = { in: count(usage.promptTokenCount), out: count(usage.candidatesTokenCount) };
  if (isObj(body.promptFeedback) && typeof body.promptFeedback.blockReason === 'string')
    return { text: '', usage: tokens, stopReason: 'refused' };
  if (!Array.isArray(body.candidates)) throw new AiGatewayError('invalid_answer');
  const first = body.candidates[0];
  if (!isObj(first)) return { text: '', usage: tokens, stopReason: 'other' };
  const parts = isObj(first.content) && Array.isArray(first.content.parts) ? first.content.parts : [];
  const text = parts
    // a "thought" part is the model's reasoning, not the answer
    .filter((p): p is { text: string } => isObj(p) && typeof p.text === 'string' && p.thought !== true)
    .map((p) => p.text)
    .join('');
  return { text, usage: tokens, stopReason: stopOf(first.finishReason) };
}

export function createGeminiAdapter(http: AiHttpOptions = {}): ProviderAdapter {
  return {
    provider: 'gemini',
    async listModels(key) {
      const out: AiModelInfo[] = [];
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const q = new URLSearchParams({ pageSize: '1000', ...(token ? { pageToken: token } : {}) });
        const body = await callVendor(
          {
            method: 'GET',
            url: `${GEMINI_BASE_URL}/models?${q}`,
            headers: headers(key),
            maxBytes: 8_000_000,
          },
          http,
        );
        if (!isObj(body)) throw new AiGatewayError('invalid_answer');
        const models = Array.isArray(body.models) ? body.models : [];
        for (const m of models) {
          if (!isObj(m) || typeof m.name !== 'string') continue;
          const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
          if (!methods.includes('generateContent')) continue;
          out.push({
            id: m.name.replace(/^models\//, ''),
            name: typeof m.displayName === 'string' ? m.displayName : undefined,
          });
        }
        if (typeof body.nextPageToken !== 'string' || body.nextPageToken === '') break;
        token = body.nextPageToken;
      }
      return out;
    },
    async complete(key, req) {
      const body = await callVendor(
        {
          method: 'POST',
          url: `${GEMINI_BASE_URL}/${geminiModelPath(req.model)}:generateContent`,
          headers: headers(key),
          body: geminiRequestBody(req),
          maxBytes: 1_000_000,
        },
        http,
      );
      return parseGeminiAnswer(body);
    },
  };
}
