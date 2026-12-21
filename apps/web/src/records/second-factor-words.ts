// Words for a refusal of a second-factor step (M10-09, M10-04c). Shared by the Second factor screen and the app-wide
// "Confirm it's you" dialog (M10-19), so a wrong code or a closed passkey prompt reads the same in both.
import { ApiError, problemMessage } from '@/api/errors';
import { PasskeyCeremonyError } from './second-factor';
import { t } from './t';

/** Words for a refusal on this screen. */
export function refusal(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return t(
      'settings.secondFactor.offline',
      'We could not reach the server. Check your connection and try again.',
    );
  }
  if (error.status === 403 && error.code === 'second_factor_required') {
    return t(
      'settings.secondFactor.needsVerify',
      'This needs a second factor verified in the last 10 minutes. Use the Verify your second factor section on this page, then try again.',
    );
  }
  const first = error.fieldErrors[0];
  if (first?.field === 'code' && first.code === 'not_accepted') {
    return t(
      'settings.secondFactor.notAccepted',
      'That code was not accepted. Check the code in your app and try again.',
    );
  }
  if (first?.field === 'id' && first.code === 'expired') {
    return t(
      'settings.secondFactor.expired',
      'This setup took longer than 10 minutes and has expired. Start again.',
    );
  }
  if (first?.field === 'kind' && first.code === 'too_many_credentials') {
    return t(
      'settings.secondFactor.tooMany',
      'You already have two second factors (authenticator apps or passkeys). Remove one before adding another.',
    );
  }
  if (error.status === 429) {
    return t('settings.secondFactor.blocked', 'Too many wrong codes. Wait about 15 minutes and try again.');
  }
  return problemMessage(error);
}

/** Words for a refusal of a passkey step; null when the person simply closed the browser's prompt (nothing to say). */
export function passkeyRefusal(error: unknown): string | null {
  if (error instanceof PasskeyCeremonyError) {
    if (error.outcome === 'cancelled') return null;
    if (error.outcome === 'already_registered') {
      return t(
        'settings.secondFactor.passkey.already',
        'This device already has a passkey for your account. Use another device or security key, or remove the old passkey first.',
      );
    }
    return t(
      'settings.secondFactor.passkey.failed',
      'Your browser could not finish the passkey step. Try again, or use an authenticator app.',
    );
  }
  if (error instanceof ApiError) {
    const first = error.fieldErrors[0];
    if (first?.field === 'response' && first.code === 'not_accepted') {
      return t('settings.secondFactor.passkey.notAccepted', 'That passkey was not accepted. Try again.');
    }
    if (first?.field === 'kind' && first.code === 'no_passkey') {
      return t('settings.secondFactor.passkey.none', 'You have no passkey yet. Add one first.');
    }
    if (error.status === 429) {
      return t(
        'settings.secondFactor.passkey.blocked',
        'Too many attempts. Wait about 15 minutes and try again.',
      );
    }
  }
  return refusal(error);
}
