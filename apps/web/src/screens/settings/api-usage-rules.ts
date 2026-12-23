// The rules of the API usage screen (M12-15): sums over the days the API answered. Plain functions, checked in plain node.
// The counts are approximate (written about once a minute, a restart can lose up to a minute) and are never a bill.
import type { components } from '@/api/schema.gen';

export type UsageDay = components['schemas']['ServiceClientUsageDay'];
export type Client = components['schemas']['ServiceClient'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `?client=` value is an id and nothing else: anything else is ignored and the list is shown. */
export const isClientId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

/** The windows offered (days, today included); the API keeps 90. */
export const WINDOWS = [7, 30, 90] as const;
export const DEFAULT_WINDOW = 30;
export const isWindow = (n: number): n is (typeof WINDOWS)[number] =>
  (WINDOWS as readonly number[]).includes(n);

export interface Totals {
  requests: number;
  replays: number;
  deprecated: number;
  errors: number;
}

export function totalsOf(days: readonly UsageDay[]): Totals {
  const sum: Totals = { requests: 0, replays: 0, deprecated: 0, errors: 0 };
  for (const d of days) {
    sum.requests += d.requests;
    sum.replays += d.idempotency_replays;
    sum.deprecated += d.deprecated_calls;
    for (const e of d.errors) sum.errors += e.count;
  }
  return sum;
}

/** Error codes over the window, the most frequent first (ties by code, so the order never jumps between reads). */
export function errorsByCode(days: readonly UsageDay[]): { code: string; count: number }[] {
  const by = new Map<string, number>();
  for (const d of days) for (const e of d.errors) by.set(e.code, (by.get(e.code) ?? 0) + e.count);
  return [...by]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/** The days that used a deprecated part, newest first as the API sends them: the notice names the last one. */
export const deprecatedDays = (days: readonly UsageDay[]): UsageDay[] =>
  days.filter((d) => d.deprecated_calls > 0);

/** Active clients first, then by name, so the clients that can still call come first. */
export function orderClients<T extends Pick<Client, 'status' | 'name' | 'created_at'>>(
  clients: readonly T[],
): T[] {
  return [...clients].sort(
    (a, b) =>
      Number(a.status === 'disabled') - Number(b.status === 'disabled') ||
      (a.name ?? '').localeCompare(b.name ?? '') ||
      b.created_at.localeCompare(a.created_at),
  );
}
