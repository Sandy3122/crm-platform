// The words for a refusal, from its stable code. The server's own text is never shown (it is not translated).
import { NETWORK, OpsError, STEP_UP_CANCELLED } from '@ops/api/client';
import { t } from '@ops/lib/t';

export function problemWords(e: unknown): string {
  if (!(e instanceof OpsError)) return t('ops.problem.unknown', 'That did not work. Try again.');
  switch (e.code) {
    case NETWORK:
      return t('ops.problem.network', 'We could not reach the server. Check your connection and try again.');
    case 'rate_limited':
      return e.retryAfterSeconds
        ? t('ops.problem.rateLimitedFor', 'Too many tries. Wait {seconds} seconds, then try again.', {
            seconds: e.retryAfterSeconds,
          })
        : t('ops.problem.rateLimited', 'Too many tries. Wait a few minutes, then try again.');
    case 'code_invalid':
      return t(
        'ops.problem.codeInvalid',
        'That code is wrong, used or expired. Check it or ask for a new one.',
      );
    case 'totp_invalid':
      return t(
        'ops.problem.totpInvalid',
        'That code is not right. Enter the code your authenticator app shows now.',
      );
    case 'session_required':
      return t('ops.problem.sessionRequired', 'Your sign-in has ended. Start again.');
    case 'csrf_failed':
      return t('ops.problem.csrf', 'This page is out of date. Reload it and try again.');
    case 'role_forbidden':
      return t('ops.problem.roleForbidden', 'Your role cannot do this.');
    case STEP_UP_CANCELLED:
      return t('ops.problem.stepUpCancelled', 'Not done: this needs your authenticator code.');
    case 'step_up_required':
      return t('ops.problem.stepUp', 'Not done: enter your authenticator code again, then try once more.');
    default:
      return t('ops.problem.unknown', 'That did not work. Try again.');
  }
}
