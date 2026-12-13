// The signed-in person's own second factor (M10-09): authenticator apps (TOTP) under `/v1/me/second-factor`.
// `GET totp` lists the active apps (never a secret). `enroll` answers a secret ONCE: it is returned to the caller and
// kept nowhere else (the mutation result is not cached: the screen holds it in its own state and drops it). `confirm`
// activates the app with its first code, `DELETE totp/{id}` removes one, and `verify` stamps THIS session as verified
// for ten minutes, which approving operator access and some other actions need.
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
