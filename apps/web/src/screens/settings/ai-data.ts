// The reads and writes of Settings > AI assistant (M15-IX group C, PADR-110). Query keys hold no key, no prompt and no text.
// A key is sent once (PUT /v1/ai/keys/{provider}, which carries no Idempotency-Key: the idempotency store must not keep a
// fingerprint of it) and is never kept by this module: the caller's field is emptied as soon as the answer is in.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type AiSetup = S['AiSetup'];
export type AiSettings = S['AiSettings'];
export type AiSettingsChange = S['AiSettingsChange'];
export type AiJob = S['AiJob'];
export type AiKeySaved = S['AiKeySaved'];
export type AiKeyState = S['AiKeyState'];
export type Provider = AiKeySaved['provider'];
export type JobName = AiJob['job'];

export const PROVIDERS: readonly Provider[] = ['anthropic', 'openai', 'gemini', 'openrouter'];
export const JOBS: readonly JobName[] = ['summary', 'reply_draft', 'assist', 'auto_reply'];
export const AI_ROOT = 'ai-setup';

/** GET /v1/ai/settings: the platform's switches, each provider with its saved key state, the jobs and the settings. */
export function useAiSetup() {
  return useQuery<AiSetup>({
    queryKey: [AI_ROOT, 'setup'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/ai/settings')),
  });
}

/** GET /v1/ai/keys/{provider}/models: read with the saved key, only when there is one. */
export function useAiModels(provider: Provider | null, enabled: boolean) {
  return useQuery<{ id: string; name: string | null }[]>({
    queryKey: [AI_ROOT, 'models', provider],
    enabled: enabled && provider !== null,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/ai/keys/{provider}/models', {
            params: { path: { provider: provider as Provider } },
          }),
        )
      ).models,
  });
}

export const saveKey = (provider: Provider, key: string) =>
  api().PUT('/v1/ai/keys/{provider}', {
    params: { path: { provider } },
    body: { key, accept_disclosure: true },
  });

/** No Idempotency-Key is added by the client for this path, so the delete says its own. */
export const removeKey = (provider: Provider, idempotencyKey: string) =>
  api().DELETE('/v1/ai/keys/{provider}', {
    params: { path: { provider }, header: { 'Idempotency-Key': idempotencyKey } },
  });

const newKey = (): { 'Idempotency-Key': string } => ({ 'Idempotency-Key': crypto.randomUUID() });

export const saveJob = (job: JobName, body: { provider: Provider; model: string; enabled: boolean }) =>
  api().PUT('/v1/ai/jobs/{job}', { params: { path: { job }, header: newKey() }, body });

export const saveSettings = (body: AiSettingsChange) =>
  api().PUT('/v1/ai/settings', { params: { header: newKey() }, body });
