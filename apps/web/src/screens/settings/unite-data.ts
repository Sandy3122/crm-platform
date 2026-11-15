// What the Unite connection settings read and write (M3-12). Every read is a TanStack Query under a key that starts
// with `unite-connections` and holds ids only (never a name, never a credential); every write goes through useWrite
// with the same first key, so a save reads the list, the detail, the visit types and the doctors again.
//
// The credential is write-only: it exists in the form's React state and in the one request body, and nowhere else.
// No result here carries it (the server never returns it), no key holds it, and an error is worded from its code
// and status only (the shared ApiError keeps no body text and no request).
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { liftRefusal, type Op } from './unite-rules';
import { notHealthyWords } from './unite-sync-words';
import { bookingsWord, bookingWord } from './unite-words';

type S = components['schemas'];
export type Connection = S['UniteConnection'];
export type ConnectionDetail = S['UniteConnectionDetail'];
export type Binding = S['UniteBinding'];
export type VisitType = S['UniteVisitType'];
export type Doctor = S['UniteDoctor'];

export const ROOT = 'unite-connections';
const PAGE = 200;

/** GET /v1/integrations/unite/connections (`integrations.view`), all pages by cursor. */
export function useConnections() {
  return useCursorList<Connection>({
    key: [ROOT, 'list'],
    fetcher: (cursor) =>
      api().GET('/v1/integrations/unite/connections', {
        params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
  });
}

/** One connection with its bound Locations: the list cards and the detail page read the same entry. */
export function useConnection(id: string) {
  return useQuery({
    queryKey: [ROOT, id],
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/unite/connections/{id}', { params: { path: { id } } })),
  });
}

export function useVisitTypes(id: string) {
  return useCursorList<VisitType>({
    key: [ROOT, id, 'visit-types'],
    fetcher: (cursor) =>
      api().GET('/v1/integrations/unite/connections/{id}/visit-types', {
        params: { path: { id }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
  });
}

export function useDoctors(id: string) {
  return useCursorList<Doctor>({
    key: [ROOT, id, 'doctors'],
    fetcher: (cursor) =>
      api().GET('/v1/integrations/unite/connections/{id}/doctors', {
        params: { path: { id }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
  });
}

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

/** The answer of a refused write with its known field code lifted for this action (unite-rules.ts). */
async function lifted<W>(op: Op, call: Promise<ApiResult<W>>): Promise<ApiResult<W>> {
  const result = await call;
  return result.response.ok ? result : { ...result, error: liftRefusal(op, result.error) };
}

/** The words of a refusal of one action; null leaves the shared words (403, 429, 500 and the rest). */
export function refusalWords(op: Op, error: ApiError): string | null {
  switch (error.code) {
    case 'unite_name_in_use':
      return t('unite.error.nameInUse', 'A connection with this name already exists. Use another name.');
    case 'unite_bind_live_bookings':
      return t(
        'unite.error.bindLiveBookings',
        'This Location still has {bookings} made in Scheduling. Finish or cancel them, then connect it.',
        { bookings: bookingsWord() },
      );
    case 'unite_already_bound':
      return t(
        'unite.error.alreadyBound',
        'This Location is already connected to a {booking} system, or this clinic is already connected here.',
        { booking: bookingWord() },
      );
    case 'unite_unbind_bookings_ahead':
      return t(
        'unite.error.unbindBookingsAhead',
        'This Location still has {bookings} from Unite ahead. Disconnect it once they have passed or been cancelled in Unite.',
        { bookings: bookingsWord() },
      );
    case 'unite_sync_not_healthy':
      return notHealthyWords(false);
    case 'unite_sync_no_locations':
      return t('unite.error.syncNoLocations', 'Connect a Location first.');
    case 'unite_sync_too_soon':
      return t('unite.error.syncTooSoon', 'Sync now was pressed a moment ago. Try again in a few minutes.');
  }
  // 503 (`database_unavailable`): the API does not say why, so neither does this blame one cause
  if (error.status === 503 && (op === 'create' || op === 'rotate')) {
    return t(
      'unite.error.noSecretStore',
      'Could not save the connection. Secret storage may not be set up yet, or the service is busy. Try again; if it keeps happening, ask your administrator.',
    );
  }
  if (error.status === 404) {
    return t(
      'unite.error.gone',
      'This connection or Location could not be found. It may have been removed. Go back to the list and try again.',
    );
  }
  return null;
}

interface WriteSpec<B extends object, W> {
  op: Op;
  /** the connection the action is on; a create has none */
  id?: string;
  /** which rendered field a server field belongs to (null: the form shows none) */
  place?: (field: string) => string | null;
  /** words of this screen's own for a refusal, tried before the shared ones (null: the shared ones) */
  words?: (error: ApiError) => string | null;
  call: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>;
}

/**
 * One write of the Unite settings. None of them is version-checked (`precondition: 'none'`: the contract has no
 * If-Match here), each carries one Idempotency-Key per submit, and a refusal is worded for its action.
 */
export function useUniteWrite<B extends object, W>(spec: WriteSpec<B, W>) {
  return useWrite<B, W>({
    resource: ROOT,
    ...(spec.id ? { recordId: spec.id } : {}),
    precondition: 'none',
    place: spec.place ?? (() => null),
    messageFor: (error) => spec.words?.(error) ?? refusalWords(spec.op, error),
    send: (body, headers) => lifted(spec.op, spec.call(body, headers)),
  });
}

/* ---- the calls (bodies are exactly the contract's; headers: the key of the submit) ---- */

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export type CreateBody = S['UniteConnectionCreate'];
export const createConnection = (body: CreateBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections', { params: { header: key(h) }, body });

export type CredentialsBody = S['UniteCredentials'];
export const rotateCredentials = (id: string) => (body: CredentialsBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/credentials', {
    params: { path: { id }, header: key(h) },
    body,
  });

export const pauseConnection = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/pause', {
    params: { path: { id }, header: key(h) },
  });

export const resumeConnection = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/resume', {
    params: { path: { id }, header: key(h) },
  });

export type BindBody = S['UniteBindRequest'];
export const bindLocation = (id: string) => (body: BindBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/bind', {
    params: { path: { id }, header: key(h) },
    body,
  });

export const unbindLocation = (id: string) => (body: { location_id: string }, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/unbind', {
    params: { path: { id }, header: key(h) },
    body: { location_id: body.location_id, cutover_confirmed: true },
  });

export const mapVisitType =
  (id: string, visitTypeId: string) => (body: { service_id: string | null }, h: WriteHeaders) =>
    api().PUT('/v1/integrations/unite/connections/{id}/visit-types/{visitTypeId}', {
      params: { path: { id, visitTypeId }, header: key(h) },
      body,
    });

export type ScheduleBody = { mode: 'continuous' | 'scheduled' | 'manual'; times?: string[]; days?: number[] };

export const setSyncSchedule = (id: string) => (body: ScheduleBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/sync-schedule', {
    params: { path: { id }, header: key(h) },
    body,
  });

export const syncNow = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/integrations/unite/connections/{id}/sync-now', {
    params: { path: { id }, header: key(h) },
  });
