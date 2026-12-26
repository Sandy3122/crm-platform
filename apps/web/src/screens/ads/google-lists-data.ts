// What "Choose from a list" reads and writes (M16-14c). These routes are in the server's api/openapi.yaml of the branch that adds
// them; until the generated types here include them the calls go through one loose client and the answers are typed below by hand
// (replace the types with the generated ones when they arrive; nothing else changes).
//
// A list is read live from Google and never kept: the query keys are outside the ad-result root (so a save elsewhere does not read
// them again, which would cost Google operations), nothing is cached after the sheet closes, and no id or name is in a key that
// outlives it. Names of accounts are business names: they stay in memory only, never in storage, an address or a log.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { WriteHeaders } from '@/records/write';

type Answer<W = unknown> = Promise<{ data?: W; error?: unknown; response: Response }>;
interface Loose {
  GET(path: string, init?: object): Answer;
  POST(path: string, init?: object): Answer<never>;
  PUT(path: string, init?: object): Answer<never>;
  DELETE(path: string, init?: object): Answer;
}
const loose = (): Loose => api() as unknown as Loose;

export interface GoogleAccount {
  id: string;
  name: string;
  manager: boolean;
  level: number;
  login_account_id: string | null;
  test_account: boolean;
}
export interface GoogleAccounts {
  data: GoogleAccount[];
  truncated: boolean;
  warnings: string[];
}
export interface GoogleAction {
  id: string;
  name: string;
  type: string;
  category: string;
  counting_type: string;
  click_window_days: number | null;
  warnings: string[];
}
export interface GoogleActions {
  owner_id: string;
  login_account_id: string | null;
  data: GoogleAction[];
  truncated: boolean;
  warnings: string[];
}

const KEY = 'google-lists';
const once = {
  retry: false,
  staleTime: Number.POSITIVE_INFINITY,
  gcTime: 0,
  refetchOnWindowFocus: false,
} as const;

export const useGoogleAccounts = (enabled: boolean) =>
  useQuery({
    queryKey: [KEY, 'accounts'],
    enabled,
    ...once,
    queryFn: async () =>
      (await unwrap(await loose().GET('/v1/ad-results/connections/google/accounts'))) as GoogleAccounts,
  });

export const useGoogleActions = (accountId: string | null, login: string | null) =>
  useQuery({
    queryKey: [KEY, 'actions', accountId, login],
    enabled: accountId !== null,
    ...once,
    queryFn: async () =>
      (await unwrap(
        await loose().GET('/v1/ad-results/connections/google/accounts/{id}/conversion-actions', {
          params: { path: { id: accountId }, query: login ? { login_account_id: login } : {} },
        }),
      )) as GoogleActions,
  });

/** "Pick from a list" is a second sign-in that also asks for Google Ads access: no numbers, no If-Match. */
export const startWiderSignIn = (_body: object, h: WriteHeaders): Answer<{ address: string }> =>
  loose().POST('/v1/ad-results/connections/google/sign-in', {
    params: { header: { 'Idempotency-Key': h.idempotencyKey } },
    body: { wider: true },
  });

export interface PickBody {
  account_id: string;
  login_account_id?: string | null;
}

/** Saves the picked account; a Swap sends the version of the connection that is shown, the first save none. */
export const savePick = (body: PickBody, h: WriteHeaders): Answer<{ warnings: string[] }> =>
  loose().PUT('/v1/ad-results/connections/google/account', {
    params: {
      header: { 'Idempotency-Key': h.idempotencyKey, ...(h.ifMatch ? { 'If-Match': h.ifMatch } : {}) },
    },
    body,
  });

/** Ends the person's unfinished pick (its token is deleted). Best effort: it also ends by itself after 30 minutes. */
export const endPick = (): void => {
  void loose()
    .DELETE('/v1/ad-results/connections/google/pick')
    .catch(() => undefined);
};
