// The signed-in person's own second factor (M10-09): authenticator apps (TOTP) under `/v1/me/second-factor`.
// `GET totp` lists the active apps (never a secret). `enroll` answers a secret ONCE: it is returned to the caller and
// kept nowhere else (the mutation result is not cached: the screen holds it in its own state and drops it). `confirm`
// activates the app with its first code, `DELETE totp/{id}` removes one, and `verify` stamps THIS session as verified
// for ten minutes, which approving operator access and some other actions need. Passkeys are at the end of this file.

// the library is loaded only when a passkey step is started (a separate chunk), never with the screen
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';

export const TOTP_KEY = ['second-factor', 'totp'] as const;

export function useTotpCredentials() {
  return useQuery({
    queryKey: TOTP_KEY,
    retry: false,
    // a second factor is checked against the server each time the screen opens
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/me/second-factor/totp')),
  });
}

export function useBeginTotpEnrollment() {
  return useMutation({
    gcTime: 0,
    mutationFn: async () =>
      unwrap(
        await api().POST('/v1/me/second-factor/totp/enroll', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
        }),
      ),
  });
}

export function useConfirmTotp() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async (body: { id: string; code: string }) =>
      unwrap(
        await api().POST('/v1/me/second-factor/totp/confirm', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          body,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: TOTP_KEY }),
  });
}

export function useRemoveTotp() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async (id: string) =>
      unwrap(
        await api().DELETE('/v1/me/second-factor/totp/{id}', {
          params: { path: { id }, header: { 'Idempotency-Key': crypto.randomUUID() } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: TOTP_KEY }),
  });
}

export function useVerifySecondFactor() {
  return useMutation({
    gcTime: 0,
    mutationFn: async (code: string) =>
      unwrap(
        await api().POST('/v1/me/second-factor/verify', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          body: { code },
        }),
      ),
  });
}

// ---- Passkeys (M10-04c) -------------------------------------------------------------------------------------------
// `GET passkey` lists the active passkeys (never key material). Adding one is a short ceremony run in ONE mutation: the
// server opens a single-use challenge for this session (`register/options`), the browser asks the person's device
// (`startRegistration`), and the answer goes back once (`register/verify`). Nothing of it (challenge, answer) is kept
// in state or cache. Verifying works the same way (`authenticate/options`, `startAuthentication`, `authenticate/verify`).
// A step the person cancels in the browser's own prompt is NOT a failure of the server: it is told apart here so the
// screen can say nothing alarming.
export const PASSKEY_KEY = ['second-factor', 'passkey'] as const;

/** Whether this browser can do WebAuthn at all (so the screen shows a plain message instead of a button that fails). */
export const passkeysSupported = (): boolean => typeof globalThis.PublicKeyCredential === 'function'; // the same test the library makes

/** What went wrong inside the browser's ceremony (not the server): the person closed or timed out the prompt, the device
 * already holds a passkey for this account, or anything else the browser refused. */
export class PasskeyCeremonyError extends Error {
  readonly outcome: 'cancelled' | 'already_registered' | 'failed';
  constructor(outcome: PasskeyCeremonyError['outcome']) {
    super(`passkey ${outcome}`);
    this.name = 'PasskeyCeremonyError';
    this.outcome = outcome;
  }
}

function ceremonyError(error: unknown): PasskeyCeremonyError {
  const name = error instanceof Error ? error.name : '';
  const code = (error as { code?: unknown } | null)?.code ?? ''; // WebAuthnError carries a `code`
  if (name === 'NotAllowedError' || name === 'AbortError' || code === 'ERROR_CEREMONY_ABORTED') {
    return new PasskeyCeremonyError('cancelled');
  }
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') {
    return new PasskeyCeremonyError('already_registered');
  }
  return new PasskeyCeremonyError('failed');
}

export function usePasskeys() {
  return useQuery({
    queryKey: PASSKEY_KEY,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/me/second-factor/passkey')),
  });
}

export function useRegisterPasskey() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const options = await unwrap(
        await api().POST('/v1/me/second-factor/passkey/register/options', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          body: {},
        }),
      );
      const { startRegistration } = await import('@simplewebauthn/browser');
      let response: Awaited<ReturnType<typeof startRegistration>>;
      try {
        response = await startRegistration({
          optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
        });
      } catch (error) {
        throw ceremonyError(error);
      }
      return unwrap(
        await api().POST('/v1/me/second-factor/passkey/register/verify', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          // the contract types the (always empty here) extension results as an empty record
          body: {
            ...response,
            clientExtensionResults: response.clientExtensionResults as Record<string, never>,
          },
        }),
      );
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PASSKEY_KEY }),
  });
}

export function useVerifyWithPasskey() {
  return useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const options = await unwrap(
        await api().POST('/v1/me/second-factor/passkey/authenticate/options', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          body: {},
        }),
      );
      const { startAuthentication } = await import('@simplewebauthn/browser');
      let response: Awaited<ReturnType<typeof startAuthentication>>;
      try {
        response = await startAuthentication({
          optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
        });
      } catch (error) {
        throw ceremonyError(error);
      }
      return unwrap(
        await api().POST('/v1/me/second-factor/passkey/authenticate/verify', {
          params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          // the contract types the (always empty here) extension results as an empty record
          body: {
            ...response,
            clientExtensionResults: response.clientExtensionResults as Record<string, never>,
          },
        }),
      );
    },
  });
}

export function useRemovePasskey() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async (id: string) =>
      unwrap(
        await api().DELETE('/v1/me/second-factor/passkey/{id}', {
          params: { path: { id }, header: { 'Idempotency-Key': crypto.randomUUID() } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PASSKEY_KEY }),
  });
}
