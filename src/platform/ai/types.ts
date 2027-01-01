// The words of the one AI gateway (PADR-110, PADR-054 B, PADR-072 Decision 4). No other module calls a model vendor.

/** The providers of PADR-110 point 2. Each is an adapter of reviewed code in ./providers. */
export const AI_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
export const isAiProvider = (v: unknown): v is AiProvider =>
  typeof v === 'string' && (AI_PROVIDERS as readonly string[]).includes(v);

/** The jobs of PADR-110 point 3; a business picks a provider and a model for each, and switches each on. */
export const AI_JOBS = ['summary', 'reply_draft', 'assist', 'auto_reply'] as const;
export type AiJob = (typeof AI_JOBS)[number];
export const isAiJob = (v: unknown): v is AiJob =>
  typeof v === 'string' && (AI_JOBS as readonly string[]).includes(v);

export interface AiMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** What an adapter is asked. `system` is ours (the platform's rules and the business's approved text), never a customer's. */
export interface CompleteRequest {
  model: string;
  system: string;
  messages: readonly AiMessage[];
  maxTokens: number;
  /** sent only when given, and never to Anthropic (API version 2026-10-21 refuses it) */
  temperature?: number | undefined;
}

/** Why the model stopped, in our words: `end` (finished), `max_tokens`, `refused` (the vendor's safety stop), `other`. */
export type AiStopReason = 'end' | 'max_tokens' | 'refused' | 'other';

export interface CompleteResult {
  text: string;
  usage: { in: number; out: number };
  stopReason: AiStopReason;
}

export interface AiModelInfo {
  /** the id to send back to the vendor (Gemini's `models/` prefix is taken off) */
  id: string;
  /** the vendor's display name, when it gives one */
  name?: string | undefined;
}

export interface ProviderAdapter {
  readonly provider: AiProvider;
  /** The vendor's own list, read with the business's key. A refused key throws `key_refused`. */
  listModels(key: string): Promise<AiModelInfo[]>;
  complete(key: string, req: CompleteRequest): Promise<CompleteResult>;
}

/**
 * Every way a gateway call can fail. Fail closed (PADR-110 point 8): each one means no AI answer; an auto-reply goes to staff.
 * A code never carries a key, a prompt, an output or the vendor's own words.
 */
export type AiErrorCode =
  // switches and configuration
  | 'platform_off' // the platform-wide AI kill switch (ops console)
  | 'provider_off' // the operator turned this provider off (ops console)
  | 'business_off' // the business's own AI kill switch
  | 'job_off' // the business has not switched this job on
  | 'no_job_config' // no provider and model chosen for the job
  | 'no_key' // no key stored for the provider
  | 'config_unavailable' // the settings or the secret store did not answer: never read as "allowed"
  | 'invalid_input'
  // the vendor
  | 'key_refused' // 401 / 403 / Gemini API_KEY_INVALID
  | 'quota_exhausted' // 402, or a 429 that says the quota or credit is used up
  | 'rate_limited' // 429 still after the bounded retries
  | 'model_not_found' // 404
  | 'bad_request' // any other 4xx
  | 'vendor_error' // 5xx (and Anthropic's 529) still after the bounded retries
  | 'timeout'
  | 'network'
  | 'invalid_answer' // an answer we cannot read, or one too large
  | 'blocked'; // the vendor blocked the prompt or gave no text

export class AiGatewayError extends Error {
  readonly code: AiErrorCode;
  /** the HTTP status of the vendor's answer, when there was one (never its body) */
  readonly status: number | undefined;
  constructor(code: AiErrorCode, status?: number) {
    super(`ai gateway: ${code}`);
    this.name = 'AiGatewayError';
    this.code = code;
    this.status = status;
  }
}

export const isAiGatewayError = (e: unknown): e is AiGatewayError => e instanceof AiGatewayError;
