// Anthropic (Claude), the Messages API. Read on 2027-01-01 from Anthropic's own documentation:
//   * base https://api.anthropic.com; headers `Authorization: Bearer <key>` (a Developer API key; `x-api-key` is the legacy
//     fallback), `anthropic-version` (required), `content-type: application/json`
//     https://platform.claude.com/docs/en/api/overview
//   * version `2026-10-21`, the latest: it REMOVES `temperature`, `top_p` and `top_k` (a request with any of them is a 400),
//     so this adapter never sends a temperature   https://platform.claude.com/docs/en/api/versioning
//   * POST /v1/messages {model, max_tokens, system, messages:[{role user|assistant, content}]}; answer content[] of
//     {type:"text", text}, stop_reason (end_turn, max_tokens, stop_sequence, tool_use, pause_turn, refusal,
//     model_context_window_exceeded, schema_enforcement_failed), usage.input_tokens / output_tokens
//     https://platform.claude.com/docs/en/api/messages/create
//   * GET /v1/models?limit (1..1000) &after_id; answer data[] {id, display_name, type:"model"}, has_more, last_id
//     https://platform.claude.com/docs/en/api/models/list
import { type AiHttpOptions, callVendor, checkModelId, count, isObj } from '../http.ts';
import {
  AiGatewayError,
  type AiModelInfo,
  type AiStopReason,
  type CompleteRequest,
  type CompleteResult,
  type ProviderAdapter,
} from '../types.ts';

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const ANTHROPIC_VERSION = '2026-10-21';
const MAX_PAGES = 5;

const headers = (key: string) => ({ authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_VERSION });

function stopOf(v: unknown): AiStopReason {
  if (v === 'end_turn' || v === 'stop_sequence') return 'end';
  if (v === 'max_tokens' || v === 'model_context_window_exceeded') return 'max_tokens';
  if (v === 'refusal') return 'refused';
  return 'other';
}

export function anthropicRequestBody(req: CompleteRequest): Record<string, unknown> {
  return {
    model: checkModelId(req.model),
    max_tokens: req.maxTokens,
    system: req.system,
    messages: req.messages.map((m) => ({ role: m.role, content: m.text })),
  };
}

export function parseAnthropicAnswer(body: unknown): CompleteResult {
  if (!isObj(body) || !Array.isArray(body.content)) throw new AiGatewayError('invalid_answer');
  const text = body.content
    .filter(
      (b): b is { type: 'text'; text: string } => isObj(b) && b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('');
  const usage = isObj(body.usage) ? body.usage : {};
  return {
    text,
    usage: { in: count(usage.input_tokens), out: count(usage.output_tokens) },
    stopReason: stopOf(body.stop_reason),
  };
}

export function createAnthropicAdapter(http: AiHttpOptions = {}): ProviderAdapter {
  return {
    provider: 'anthropic',
    async listModels(key) {
      const out: AiModelInfo[] = [];
      let after: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const q = new URLSearchParams({ limit: '1000', ...(after ? { after_id: after } : {}) });
        const body = await callVendor(
          {
            method: 'GET',
            url: `${ANTHROPIC_BASE_URL}/v1/models?${q}`,
            headers: headers(key),
            maxBytes: 4_000_000,
          },
          http,
        );
        if (!isObj(body) || !Array.isArray(body.data)) throw new AiGatewayError('invalid_answer');
        for (const m of body.data)
          if (isObj(m) && typeof m.id === 'string')
            out.push({ id: m.id, name: typeof m.display_name === 'string' ? m.display_name : undefined });
        if (body.has_more !== true || typeof body.last_id !== 'string') break;
        after = body.last_id;
      }
      return out;
    },
    async complete(key, req) {
      const body = await callVendor(
        {
          method: 'POST',
          url: `${ANTHROPIC_BASE_URL}/v1/messages`,
          headers: headers(key),
          body: anthropicRequestBody(req),
          maxBytes: 1_000_000,
        },
        http,
      );
      return parseAnthropicAnswer(body);
    },
  };
}
