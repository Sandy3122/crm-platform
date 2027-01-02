// The words of Settings > AI assistant (M15-IX group C): the providers, the jobs and what each warning of the server means.
// A warning never stops a save (owner, 2026-12-23): it says what will not work yet and lets the business go on.
import { ApiError, isForbidden, problemMessage } from '@/api/errors';
import { t } from '@/records/t';
import { aiCodeWords, aiNotYetWords } from '../conversation/ai-words';
import type { JobName, Provider } from './ai-data';

export const providerName = (p: Provider): string => {
  switch (p) {
    case 'anthropic':
      return t('ai.provider.anthropic', 'Anthropic (Claude)');
    case 'openai':
      return t('ai.provider.openai', 'OpenAI');
    case 'gemini':
      return t('ai.provider.gemini', 'Google Gemini');
    case 'openrouter':
      return t('ai.provider.openrouter', 'OpenRouter');
  }
};

export const jobName = (j: JobName): { title: string; help: string } => {
  switch (j) {
    case 'summary':
      return {
        title: t('ai.job.summary', 'Chat summary'),
        help: t('ai.job.summary.help', 'Staff press Summarise in a chat to read a short summary of it.'),
      };
    case 'reply_draft':
      return {
        title: t('ai.job.reply_draft', 'Reply draft'),
        help: t(
          'ai.job.reply_draft.help',
          'Staff press Try AI reply and get a suggestion in the message box. They read and change it before sending.',
        ),
      };
    case 'assist':
      return {
        title: t('ai.job.assist', 'Writing help'),
        help: t(
          'ai.job.assist.help',
          'Staff can have their own text rewritten, shortened, made friendlier or translated. Only that text is sent to the provider.',
        ),
      };
    case 'auto_reply':
      return {
        title: t('ai.job.auto_reply', 'Automatic reply'),
        help: t(
          'ai.job.auto_reply.help',
          'Answers a customer without a person, under the rules further down this page. Off unless you switch it on in both places.',
        ),
      };
  }
};

/** One warning of the server, in words (the answers of GET and PUT carry codes). An unknown code is not shown as a code. */
export function warningWords(code: string): string {
  switch (code) {
    case 'no_key':
      return t('ai.warn.no_key', 'No key is saved for this provider, so this does not work yet.');
    case 'key_invalid':
      return t('ai.warn.key_invalid', 'The provider refused the saved key. Replace it.');
    case 'provider_off':
      return t(
        'ai.warn.provider_off',
        'This provider is switched off on the platform, so this does not work yet.',
      );
    case 'model_not_listed':
      return t(
        'ai.warn.model_not_listed',
        'The provider does not list this model. It is saved; check the spelling if it fails.',
      );
    case 'platform_off':
      return t('ai.warn.platform_off', 'AI is switched off for the whole platform, so nothing works yet.');
    case 'ai_off':
      return t('ai.warn.ai_off', 'AI is off for this business, so automatic replies stay quiet.');
    case 'disclosure_off':
      return t('ai.warn.disclosure_off', 'Replies will not say they come from an automated assistant.');
    case 'no_instructions':
      return t('ai.warn.no_instructions', 'Automatic replies have no instructions or facts to use yet.');
    case 'urgent_defaults_off':
      return t(
        'ai.warn.urgent_defaults_off',
        'The built-in urgent words are off. Only your own words hand a chat to staff.',
      );
    case 'handoff_defaults_off':
      return t(
        'ai.warn.handoff_defaults_off',
        'The built-in words for asking for a person are off. Only your own words count.',
      );
    default:
      return t('ai.warn.other', 'Check this setting.');
  }
}

/** The outcome of a saved key, in words. */
export const keyStatusWords = (status: 'ok' | 'invalid' | 'unchecked'): string => {
  switch (status) {
    case 'ok':
      return t('ai.key.ok', 'Checked: the provider accepted the key.');
    case 'invalid':
      return t('ai.key.invalid', 'Refused: the provider did not accept the key.');
    case 'unchecked':
      return t('ai.key.unchecked', 'Not checked: the provider could not be asked just now.');
  }
};

const FIELD: Record<string, () => string> = {
  key: () => t('ai.field.key', 'Key'),
  model: () => t('ai.field.model', 'Model'),
  instructions: () => t('ai.field.instructions', 'Instructions'),
  knowledge: () => t('ai.field.knowledge', 'Facts'),
  disclosure_text: () => t('ai.field.disclosure_text', 'Words before a reply'),
  reply_cap_per_hour: () => t('ai.field.cap_hour', 'Replies per hour'),
  reply_cap_per_day: () => t('ai.field.cap_day', 'Replies per day'),
  reply_max_length: () => t('ai.field.max_length', 'Longest reply'),
  hours_start: () => t('ai.field.hours_start', 'From'),
  hours_end: () => t('ai.field.hours_end', 'Until'),
  hours_days: () => t('ai.field.hours_days', 'Days'),
  link_hosts: () => t('ai.field.link_hosts', 'Allowed websites'),
  allowed_emails: () => t('ai.field.allowed_emails', 'Allowed e-mail addresses'),
  urgent_words: () => t('ai.field.urgent_words', 'Urgent words'),
  handoff_words: () => t('ai.field.handoff_words', 'Words for asking for a person'),
  forbidden_words: () => t('ai.field.forbidden_words', 'Words never to use'),
};

const CODE = (code: string): string => {
  switch (code) {
    case 'out_of_range':
      return t('ai.fieldcode.out_of_range', 'is outside its allowed range.');
    case 'too_long':
      return t('ai.fieldcode.too_long', 'is too long.');
    case 'too_many':
      return t('ai.fieldcode.too_many', 'has too many entries.');
    case 'required':
      return t('ai.fieldcode.required', 'cannot be empty.');
    default:
      return t('ai.fieldcode.invalid', 'is not valid.');
  }
};

/**
 * A refused save in words, Settings' own: a person here is already in the place that sets the AI up, so no refusal sends them to
 * "Settings > AI assistant" again, and a missing right is said as a right to change the settings (not to use AI help in a chat).
 */
export function saveRefusalWords(error: unknown): string {
  if (!(error instanceof ApiError))
    return t(
      'form.offline',
      'We could not reach the server. Check your connection and press the button again.',
    );
  const f = error.fieldErrors[0];
  // PADR-110 audit: saving a key and turning a job or the automatic reply on need the right to read message bodies (403)
  if (f && f.field === 'permission' && f.code === 'message_bodies_required')
    return t(
      'ai.permission.bodies',
      'Only people who can read customer messages can save a key or turn this on. Turning it off is always allowed.',
    );
  if (error.status === 503) return aiNotYetWords();
  if (isForbidden(error))
    return t('ai.save.forbidden', 'You do not have permission to change the AI settings.');
  if (error.status === 400) {
    if (f && f.field === 'ai') return aiCodeWords(f.code);
    if (f) return `${FIELD[f.field]?.() ?? t('ai.field.other', 'A value')} ${CODE(f.code)}`;
  }
  return problemMessage(error);
}
