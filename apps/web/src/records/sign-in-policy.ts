// The workspace's sign-in policy (M10-19), the API's `GET` and `PUT /v1/sign-in-policy` (both need
// `sign_in_policy.manage`). It lists the second factors an admin session must have verified, and any one of them is
// enough. `["email_otp"]` alone means no extra factor. Only admins are held by it (people who manage roles, operator
// access, service clients or this policy); ordinary staff are never asked. The answer is never cached by the server,
// so the screen reads it each time it opens. Nothing is kept outside memory.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

export type SignInPolicy = components['schemas']['SignInPolicy'];
export type Method = SignInPolicy['required_methods'][number];

export const SIGN_IN_POLICY_KEY = 'sign-in-policy';

export function useSignInPolicy() {
  return useQuery({
    queryKey: [SIGN_IN_POLICY_KEY],
    retry: false,
    staleTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/sign-in-policy')),
  });
}

/** The write (replaces the list). The screen sends it through `useWrite`, so the key, the refusals and the re-read are the shared ones. */
export const putSignInPolicy = (body: SignInPolicy, idempotencyKey: string) =>
  api().PUT('/v1/sign-in-policy', { params: { header: { 'Idempotency-Key': idempotencyKey } }, body });

/** The four choices the API accepts, in the order they are offered. */
export type Choice = 'email_otp' | 'totp' | 'passkey' | 'totp_or_passkey';
export const CHOICES: readonly Choice[] = ['email_otp', 'totp', 'passkey', 'totp_or_passkey'];

const METHODS: Record<Choice, Method[]> = {
  email_otp: ['email_otp'],
  totp: ['totp'],
  passkey: ['passkey'],
  totp_or_passkey: ['totp', 'passkey'],
};

export const methodsOf = (choice: Choice): Method[] => [...METHODS[choice]];

/** Which choice a stored list is (the order does not matter), or null for a list this screen does not offer. */
export function choiceOf(methods: readonly Method[]): Choice | null {
  const set = new Set(methods);
  if (set.size !== methods.length) return null;
  return CHOICES.find((c) => METHODS[c].length === set.size && METHODS[c].every((m) => set.has(m))) ?? null;
}

/**
 * Does moving to `next` hold a session that the current policy lets through? A session satisfies a policy with any one
 * of its listed methods, and `email_otp` needs no extra factor, so everybody satisfies it. Moving off `email_otp` holds
 * every admin session; moving to a list that drops a method holds the sessions that verified only that method.
 * (Admins, the caller's own session among them. The server holds the sessions; this only decides whether to warn first.)
 */
export function isTighter(current: readonly Method[], next: readonly Method[]): boolean {
  const wanted = new Set(next);
  if (wanted.has('email_otp')) return false;
  if (current.includes('email_otp')) return true;
  return current.some((m) => !wanted.has(m));
}
