// The words of the AI help (M15-IX group C, PADR-110): what a refusal of an AI action means in plain language, for the inbox and
// for Settings. A raw code is never shown. The answer of a gateway refusal is 400 `bad_request` with `errors[0].field` "ai" and the
// code; "not available yet" is 503 (the server is on an older schema, or the AI is not wired into it). Pure but for the message helper.
import { ApiError, isForbidden, problemMessage } from '@/api/errors';
import { t } from '@/records/t';

/** Where to send a person who can fix it. */
const ADMIN = (): string => t('ai.askAdmin', 'An admin can set this up in Settings > AI assistant.');

/** The code of an AI refusal (`errors[0]` with the field `ai`), else null. */
export function aiCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const f = error.fieldErrors.find((x) => x.field === 'ai');
  return f ? f.code : null;
}

/** AI is not set up for the business or the platform (a person with the right can fix it): the composer shows "ask an admin". */
const SETUP = new Set([
  'platform_off',
  'provider_off',
  'business_off',
  'job_off',
  'no_job_config',
  'no_key',
  'key_refused',
  'model_not_found',
]);
export const aiNeedsSetup = (error: unknown): boolean => {
  const code = aiCode(error);
  return code !== null && SETUP.has(code);
};

/** What one gateway code means, in words. */
export function aiCodeWords(code: string): string {
  switch (code) {
    case 'platform_off':
      return t('ai.code.platform_off', 'AI is not switched on for this platform yet.');
    case 'provider_off':
      return t('ai.code.provider_off', 'The AI provider chosen for this is switched off on the platform.');
    case 'business_off':
      return t('ai.code.business_off', 'AI is switched off for your business.');
    case 'job_off':
      return t('ai.code.job_off', 'This AI help is switched off.');
    case 'no_job_config':
      return t('ai.code.no_job_config', 'No AI provider and model are chosen for this yet.');
    case 'no_key':
      return t('ai.code.no_key', 'No key is saved for the AI provider.');
    case 'key_refused':
      return t('ai.code.key_refused', 'The AI provider refused the saved key.');
    case 'model_not_found':
      return t('ai.code.model_not_found', 'The chosen model is not available at the AI provider.');
    case 'quota_exhausted':
      return t('ai.code.quota_exhausted', 'The credit or quota at the AI provider is used up.');
    case 'rate_limited':
      return t('ai.code.rate_limited', 'The AI provider is busy. Try again in a moment.');
    case 'timeout':
      return t('ai.code.timeout', 'The AI provider took too long. Try again.');
    case 'network':
    case 'vendor_error':
      return t('ai.code.vendor_error', 'The AI provider could not be reached. Try again in a moment.');
    case 'blocked':
      return t(
        'ai.code.blocked',
        'The AI provider gave no answer for this. Try again, or write it yourself.',
      );
    default:
      return t('ai.code.other', 'The AI could not answer this time. Try again.');
  }
}

/** A refusal of an AI action in the inbox, in words (with where to go when the setup is what is missing). */
export function aiRefusalWords(error: unknown): string {
  if (!(error instanceof ApiError))
    return t(
      'form.offline',
      'We could not reach the server. Check your connection and press the button again.',
    );
  if (error.status === 503) return aiNotYetWords();
  const code = aiCode(error);
  if (code !== null) return SETUP.has(code) ? `${aiCodeWords(code)} ${ADMIN()}` : aiCodeWords(code);
  if (isForbidden(error)) return t('ai.forbidden', 'You cannot use AI help on this conversation.');
  return problemMessage(error);
}

/** The AI routes answer 503 below schema 116 (or when the server has no AI wired in): calm words, not an error. */
export const aiNotYetWords = (): string =>
  t('ai.notYet', 'AI help is not available yet. It will be after the next update.');
