// What the page Meaning of values reads and writes (M16-07, A3a). API: /v1/tracking/value-maps, /v1/tracking/source-rules
// (each with /order and /{id}) and /v1/tracking/fields (`tracking.manage`). Every read is a TanStack Query in memory (emptied
// with the rest of the client state, api/clear.ts) under a key that holds nothing a person typed. Every write goes through
// useWrite: one Idempotency-Key per submit, If-Match on a change. The order route has no If-Match: its list of ids is the check.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useWrite, type WriteHeaders } from '@/records/write';
import { meaningFieldWords, meaningRefusal } from './meaning-words';
import { etagOfVersion } from './rules';

type S = components['schemas'];
export type MapRow = S['TrackingValueMap'];
export type RuleRow = S['TrackingSourceRule'];
export type ChoiceField = S['TrackingField'];
export type Written = S['TrackingWritten'];
export type Ordered = S['TrackingOrdered'];

export const MAPS = 'tracking-maps';
export const RULES = 'tracking-rules';
export const FIELDS = 'tracking-fields';
export type Kind = 'map' | 'rule';
export const RESOURCE: Record<Kind, string> = { map: MAPS, rule: RULES };

export const useMaps = () =>
  useQuery({
    queryKey: [MAPS, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/value-maps'))).data,
  });

export const useRules = () =>
  useQuery({
    queryKey: [RULES, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/source-rules'))).data,
  });

/** The choice fields a meaning may set, with their active options (the one catalogue decides who may read a field). */
export const useChoiceFields = () =>
  useQuery({
    queryKey: [FIELDS, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/fields'))).data,
  });

type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const matched = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });

/** One write each for a meaning and a rule; the body is checked by the form and by the server. */
const POST = { map: '/v1/tracking/value-maps', rule: '/v1/tracking/source-rules' } as const;
export const addOne =
  (kind: Kind) =>
  (body: object, h: WriteHeaders): Result<Written> =>
    api().POST(POST[kind], { params: { header: plain(h) }, body: body as never });
export const changeOne =
  (kind: Kind, id: string) =>
  (body: object, h: WriteHeaders): Result<Written> =>
    api().PATCH(`${POST[kind]}/{id}`, { params: { path: { id }, header: matched(h) }, body: body as never });
export const orderOne =
  (kind: Kind) =>
  (body: { ids: string[] }, h: WriteHeaders): Result<Ordered> =>
    api().PUT(`${POST[kind]}/order`, { params: { header: plain(h) }, body });
export const deleteOne =
  (kind: Kind, id: string) =>
  (_body: object, h: WriteHeaders): Result<undefined> =>
    api().DELETE(`${POST[kind]}/{id}`, { params: { path: { id }, header: plain(h) } });

const FORM_FIELDS = ['url_name', 'match', 'pattern', 'case_sensitive', 'field_id', 'option_id', 'category'];

/** A write of a meaning or a rule. `version` set: a change (If-Match; a 412 offers Reload). Unset: add, order or delete. */
export function useMeaningWrite<B extends object, W = Written>(opts: {
  kind: Kind;
  id?: string;
  version?: number;
  send: (body: B, h: WriteHeaders) => Result<W>;
  inSheet?: boolean;
  /** the words of a refusal this write answers itself (ordering has its own) */
  messageFor?: (error: ApiError) => string | null;
  /** a refusal the screen answers itself (true: handled, nothing is shown) */
  answers?: (error: ApiError) => boolean;
}) {
  return useWrite<B, W>({
    resource: RESOURCE[opts.kind],
    ...(opts.id !== undefined ? { recordId: opts.id } : {}),
    ...(opts.version !== undefined
      ? { etag: etagOfVersion(opts.version) }
      : opts.id !== undefined
        ? { precondition: 'none' as const }
        : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    place: (field) => (FORM_FIELDS.includes(field) ? field : null),
    fieldWords: meaningFieldWords,
    send: opts.send,
    messageFor: opts.messageFor ?? meaningRefusal,
    ...(opts.answers ? { answers: opts.answers } : {}),
  });
}
