// What the Standard messages screen reads and writes (M6-18). Keys start with `notification-types` and carry a type
// code only - the codes are the platform's own five, so no tenant text and no personal data ever enters a key.
//
// The reads: the five types, and per type the impact of switching it on, what the backfill would arm, the last 14
// days of sends, and the bookings whose message fell due while the type was off. The writes: the wording and timing,
// the "old sender is off" confirmation, switch on, switch off, and arming the backfill.
import { useQueries, useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useWrite, type WriteHeaders } from '@/records/write';
import { refusalWords } from './notification-types-words';
import { type Template, useConnections, ROOT as WHATSAPP_ROOT } from './whatsapp-data';

type S = components['schemas'];
export type NotificationType = S['NotificationType'];
export type NotificationImpact = S['NotificationImpact'];
export type NotificationBackfill = S['NotificationBackfill'];
export type TypeCode = NotificationType['code'];

export const ROOT = 'notification-types';
export const LIST_PATH = '/settings/automations/standard-messages';

/** The five codes the platform owns; anything else in the address is treated as "no message asked for". */
export const TYPE_CODES = [
  'booking_confirmation',
  'reminder',
  'same_day_reminder',
  'reschedule_notice',
  'cancellation_notice',
] as const;
export const isTypeCode = (value: string | null | undefined): value is TypeCode =>
  typeof value === 'string' && (TYPE_CODES as readonly string[]).includes(value);

export function useNotificationTypes() {
  return useQuery({
    queryKey: [ROOT, 'list'],
    queryFn: async () => (await unwrap(await api().GET('/v1/notification-types'))).data,
  });
}

/** What switching it on would mean. `startAt` asks about a start time the tenant is considering. */
export function useImpact(code: TypeCode | null, startAt?: string) {
  return useQuery({
    queryKey: [ROOT, 'impact', code ?? '', startAt ?? ''],
    enabled: code !== null,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/notification-types/{code}/impact', {
          params: { path: { code: code ?? 'reminder' }, query: startAt ? { start_at: startAt } : {} },
        }),
      ),
  });
}

/** What the backfill would arm: the future visits that already exist. Only a type that waits for the visit has any. */
export function useBackfillPreview(code: TypeCode | null, enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'backfill', code ?? ''],
    enabled: code !== null && enabled,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/notification-types/{code}/backfill', {
          params: { path: { code: code ?? 'reminder' } },
        }),
      ),
  });
}

/** One line per day for the last 14 days, from what was actually sent: the duplicate watch. */
export function useSendReport(code: TypeCode | null, enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'send-report', code ?? ''],
    enabled: code !== null && enabled,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/notification-types/{code}/send-report', {
            params: { path: { code: code ?? 'reminder' } },
          }),
        )
      ).data,
  });
}

/** The call list after a rollback: the visits whose message fell due while the type was off. Ids and times only. */
export function useRollbackList(code: TypeCode | null, enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'rollback-list', code ?? ''],
    enabled: code !== null && enabled,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/notification-types/{code}/rollback-list', {
            params: { path: { code: code ?? 'reminder' } },
          }),
        )
      ).data,
  });
}

/**
 * The approved templates a message can use, read from the WhatsApp numbers: only those the platform may send (approved
 * and classified as a message about a booking). `unavailable` means the read was refused or failed (the person may
 * manage messages without being allowed to see the WhatsApp settings): the screen then lets them type the name.
 */
export function useApprovedTemplates(category: 'transactional' | 'marketing' = 'transactional'): {
  status: 'loading' | 'ready' | 'unavailable';
  templates: Template[];
} {
  const connections = useConnections({ quiet: true });
  const active = (connections.data ?? []).filter((c) => c.status === 'active');
  const reads = useQueries({
    queries: active.map((c) => ({
      queryKey: [WHATSAPP_ROOT, 'templates', c.id],
      retry: false,
      queryFn: async () =>
        (
          await unwrap(
            await api().GET('/v1/integrations/whatsapp/connections/{id}/templates', {
              params: { path: { id: c.id } },
            }),
          )
        ).data,
    })),
  });
  if (connections.status === 'pending') return { status: 'loading', templates: [] };
  if (connections.status === 'error' || active.length === 0) return { status: 'unavailable', templates: [] };
  if (reads.some((r) => r.status === 'pending')) return { status: 'loading', templates: [] };
  if (reads.some((r) => r.status === 'error')) return { status: 'unavailable', templates: [] };
  const seen = new Set<string>();
  const templates: Template[] = [];
  for (const read of reads) {
    for (const tpl of read.data ?? []) {
      const key = `${tpl.name}|${tpl.language}`;
      if (!tpl.sendable || tpl.effective_category !== category || seen.has(key)) continue;
      seen.add(key);
      templates.push(tpl);
    }
  }
  return { status: 'ready', templates };
}

/* ---- writes ---- */

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

export function useNotificationWrite<B extends object, W>(opts: {
  call: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>;
  place?: (field: string) => string | null;
}) {
  return useWrite<B, W>({
    resource: ROOT,
    precondition: 'none',
    place: opts.place ?? (() => null),
    messageFor: (error: ApiError) => refusalWords(error),
    send: opts.call,
  });
}

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export const setType = (code: TypeCode) => (body: S['NotificationTypeSet'], h: WriteHeaders) =>
  api().PUT('/v1/notification-types/{code}', { params: { path: { code }, header: key(h) }, body });

export const confirmOldSenderOff = (code: TypeCode) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/notification-types/{code}/old-sender-off', {
    params: { path: { code }, header: key(h) },
  });

export const switchOn = (code: TypeCode) => (body: { start_at: string }, h: WriteHeaders) =>
  api().POST('/v1/notification-types/{code}/switch-on', {
    params: { path: { code }, header: key(h) },
    body,
  });

export const switchOff = (code: TypeCode) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/notification-types/{code}/switch-off', { params: { path: { code }, header: key(h) } });

export const armBackfill = (code: TypeCode) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/notification-types/{code}/backfill', { params: { path: { code }, header: key(h) } });

/** "The patient got this twice", from a staff thread: one flag per type per thread. */
export const flagDuplicate = (code: TypeCode) => (body: { conversation_id: string }, h: WriteHeaders) =>
  api().POST('/v1/notification-types/{code}/duplicate-flags', {
    params: { path: { code }, header: key(h) },
    body,
  });

/** Everything about one type goes stale together: the list and that type's four reads. */
export const alsoKeys = (code: TypeCode): readonly (readonly unknown[])[] => [
  [ROOT, 'list'],
  [ROOT, 'impact', code],
  [ROOT, 'backfill', code],
  [ROOT, 'send-report', code],
  [ROOT, 'rollback-list', code],
];
