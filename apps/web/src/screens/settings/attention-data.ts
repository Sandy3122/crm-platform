// What the Unite "Needs attention" queue reads and writes (M3-13). The list is one TanStack Query under a key of fixed
// words and ids (`unite-attention`, the state, a Location id): never a name, never free text. The server filters by
// `state` and `location_id`; the tabs (kinds) are grouped on the screen because the API's `kind` filter takes one kind.
//
// A resolve sends `{resolution}` and an Idempotency-Key and nothing else. After it, the open and the resolved lists are
// read again (the shared write path reads every query under `unite-attention`), and so is every booking read, because
// "It is gone in Unite" cancels the CRM booking and "Same visit, moved" links two of them.
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, unwrap } from '@/api/client';
import { type ApiError, apiErrorFrom, isForbidden } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { NAV } from '@/nav/config';
import { useCursorList } from '@/records/hooks';
import { chooseLocation } from '@/records/location-choice';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { localDateOf } from '../calendar/calendar-math';
import type { Kind, Resolution } from './attention-rules';

type S = components['schemas'];
export type AttentionItem = S['UniteAttentionItem'];
export type ItemState = 'open' | 'resolved';

export const ROOT = 'unite-attention';
const PAGE = 200;

/** GET /v1/integrations/unite/attention (`integrations.view`): one state, optionally one Location, all pages by cursor. */
export function useAttention(state: ItemState, locationId: string | null) {
  return useCursorList<AttentionItem>({
    key: [ROOT, 'list', state, locationId],
    fetcher: (cursor) =>
      api().GET('/v1/integrations/unite/attention', {
        params: {
          query: {
            state,
            limit: PAGE,
            ...(locationId ? { location_id: locationId } : {}),
            ...(cursor ? { cursor } : {}),
          },
        },
      }),
  });
}

/**
 * The API's field code `resolution_not_allowed` lifted to the body's own `code` (and the field errors dropped), so the
 * row words it, not the shared "Check this field". Any other body is returned as it is; no value is copied out of it.
 */
export function liftNotAllowed(body: unknown): unknown {
  const errors = body && typeof body === 'object' ? (body as { errors?: unknown }).errors : undefined;
  if (!Array.isArray(errors)) return body;
  const hit = errors.some((e) => (e as { code?: unknown })?.code === 'resolution_not_allowed');
  return hit ? { ...(body as object), code: 'resolution_not_allowed', errors: [] } : body;
}

/** The refusal of a resolve, kept as the API sent it so the row can branch on its status and code. */
function useLastRefusal() {
  const last = useRef<ApiError | null>(null);
  return last;
}

/**
 * POST /v1/integrations/unite/attention/{id}/resolve (`integrations.manage`). One hook per row, so each item has its
 * own Idempotency-Key. `refusal` holds the last refusal's status and code for the row to word.
 */
export function useResolve(item: Pick<AttentionItem, 'id'>) {
  const refusal = useLastRefusal();
  const write = useWrite<{ resolution: Resolution }, AttentionItem>({
    resource: ROOT,
    recordId: item.id,
    precondition: 'none',
    also: [['bookings']],
    place: () => null,
    messageFor: (error) => refusalWords(error),
    send: async (body, headers) => {
      refusal.current = null;
      const result = await api().POST('/v1/integrations/unite/attention/{id}/resolve', {
        params: { path: { id: item.id }, header: { 'Idempotency-Key': headers.idempotencyKey } },
        body: { resolution: body.resolution },
      });
      if (result.response.ok) return result;
      refusal.current = await apiErrorFrom(result.response, result.error);
      return { ...result, error: liftNotAllowed(result.error) };
    },
  });
  return { write, refusal };
}

const hasField = (error: ApiError, code: string) => error.fieldErrors.some((f) => f.code === code);

/** Another person already resolved it, or it never existed for this clinic: the API answers both with the same 404. */
export const isAlreadyDone = (error: ApiError | null): boolean => !!error && error.status === 404;

/** The note and the row message for an item someone else already resolved. */
export const goneWords = (): string =>
  t('attention.error.gone', 'Someone else has already dealt with this item. The list now shows the latest.');

/** The words of the refusals this screen knows; null leaves the shared words (429, 500 and the rest). */
export function refusalWords(error: ApiError): string | null {
  if (error.status === 404) {
    return goneWords();
  }
  if (
    error.status === 400 &&
    (error.code === 'resolution_not_allowed' || hasField(error, 'resolution_not_allowed'))
  ) {
    return t(
      'attention.error.notAllowed',
      'That action does not fit this item. The list now shows the latest.',
    );
  }
  // an address refusal (403 ip_not_allowed) is not a permission: null leaves it to the shared words
  if (isForbidden(error)) {
    return t(
      'attention.error.forbidden',
      'You can see this list but not resolve items. Ask someone who manages integrations.',
    );
  }
  return null;
}

/** After a 404 or a refused fit, the list is read again so it agrees with the server. */
export const refreshList = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ queryKey: [ROOT] });

/** The Calendar's path, from the one navigation config. */
const calendarPath = (): string => `/${NAV.find((item) => item.id === 'calendar')?.path ?? 'calendar'}`;

/**
 * "Open in calendar": the booking's day is not in the item, so one booking is read (GET /v1/bookings/{id}, the same
 * query key the booking sheet uses, so the answer is shared). The Calendar then opens on that Location and day; the day
 * travels in the navigation state, never in the address. Resolves with the path and state, or rejects with the read's
 * own error for the row to say in words.
 */
export function useCalendarTarget() {
  const queryClient = useQueryClient();
  return async (
    bookingId: string,
    zoneOf: (locationId: string) => string,
  ): Promise<{ to: string; state: { date: string } }> => {
    const booking = await queryClient.fetchQuery({
      queryKey: ['bookings', bookingId],
      staleTime: 15_000,
      queryFn: async () =>
        unwrap(await api().GET('/v1/bookings/{id}', { params: { path: { id: bookingId } } })),
    });
    chooseLocation(booking.location_id);
    return {
      to: calendarPath(),
      state: { date: localDateOf(booking.starts_at, zoneOf(booking.location_id)) },
    };
  };
}

export type { Kind, Resolution };
