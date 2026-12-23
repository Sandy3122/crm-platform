// The workspace's standing as the client knows it (M11-16). Two things can limit what staff may do, and both leave
// reads working: suspended (the platform operator turned changes off) and maintenance (changes are paused for a
// while). The server tells it on its own read (GET /v1/auth/session/standing, auth.ts), and every refused change tells it
// again (403 `tenant_suspended`, 503 `tenant_maintenance`), so the bar appears without a reload. A change that the
// server accepts means the workspace is open, so the bar goes. Pure rules here; the bar draws them.
import { useSyncExternalStore } from 'react';
import { registerClearable } from './clear';

export type Standing = 'suspended' | 'maintenance' | null;

/** The two facts the server reports, and which of them came from a refused change (only those may be cleared). */
export interface StandingState {
  tenantState?: 'active' | 'suspended';
  tenantMode?: 'normal' | 'maintenance';
  /** M12-19: a partner's sandbox; it never changes, so no refused or accepted change touches it */
  tenantKind?: 'standard' | 'sandbox';
  fromRefusal?: ('state' | 'mode')[];
}

let current: StandingState = {};
const listeners = new Set<() => void>();

/** Memory only, like the session; emptied on sign-out and tenant switch with the rest of the client state. */
export const standingStore = {
  get: (): StandingState => current,
  set(next: StandingState): void {
    current = next;
    for (const l of listeners) l();
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};
registerClearable(() => standingStore.set({}));

/** Suspended wins over maintenance: it is the longer and the stricter of the two. */
export function standingOf(state: StandingState | null): Standing {
  if (!state) return null;
  if (state.tenantState === 'suspended') return 'suspended';
  return state.tenantMode === 'maintenance' ? 'maintenance' : null;
}

/** What the shell draws: re-renders only when the answer changes (it is a plain string). */
export const useStanding = (): Standing =>
  useSyncExternalStore(
    standingStore.subscribe,
    () => standingOf(current),
    () => null,
  );

/** Whether the shell says that this workspace is a partner's sandbox. */
export const useSandbox = (): boolean =>
  useSyncExternalStore(
    standingStore.subscribe,
    () => current.tenantKind === 'sandbox',
    () => false,
  );

/** What a refused request says about the standing; null when it says nothing (any other refusal). */
export function standingFromRefusal(status: number, code: string): Standing {
  if (status === 403 && code === 'tenant_suspended') return 'suspended';
  if (status === 503 && code === 'tenant_maintenance') return 'maintenance';
  return null;
}

/**
 * A non-admin member of a suspended workspace gets 403 `tenant_suspended` on the session read itself (the standing read
 * is open to every member). That is "this workspace is suspended", never "signed out": the session check screen says
 * so and offers sign-out, and does not read again in a loop.
 */
export const isSuspendedSessionCheck = (e: unknown): boolean =>
  typeof e === 'object' &&
  e !== null &&
  standingFromRefusal((e as { status?: number }).status ?? 0, String((e as { code?: unknown }).code)) ===
    'suspended';

let retryAfter: number | null = null;

/** Seconds to wait before asking the server again whether maintenance is over (the 503's Retry-After, else 300). */
export const maintenanceRecheckSeconds = (): number => Math.min(Math.max(retryAfter ?? 300, 5), 3600);

/** A refused change was a standing refusal: remember it (and that it came from a refusal), so the bar shows. */
export function noteRefusal(status: number, code: string, retryAfterSeconds?: number | null): void {
  const next = standingFromRefusal(status, code);
  if (!next) return;
  if (next === 'maintenance' && retryAfterSeconds) retryAfter = retryAfterSeconds;
  if (standingOf(current) === next) return;
  const kind: 'state' | 'mode' = next === 'suspended' ? 'state' : 'mode';
  standingStore.set({
    ...current,
    ...(next === 'suspended' ? { tenantState: 'suspended' } : { tenantMode: 'maintenance' }),
    fromRefusal: [...new Set([...(current.fromRefusal ?? []), kind])],
  });
}

/**
 * Requests that succeed in maintenance and suspension without changing anything: a search or a preview (POSTs that
 * only read, the same list as the server's READ_ONLY_POSTS), the auth routes and every second-factor route (verify,
 * and the enrol and remove calls, which the server lets through in some standings). They say nothing about whether
 * changes are open, so they never take the bar away.
 */
const NOT_A_CHANGE =
  /^\/v1\/(auth\/|search|inquiries\/bulk\/preview|inquiry-settings\/inactivity\/preview|me\/second-factor\/)/;
export const isChange = (method: string, path: string): boolean =>
  method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !NOT_A_CHANGE.test(path);

/**
 * A change was accepted: the workspace is open, so a standing that CAME FROM a refusal goes. One the server reported
 * in the session read stays until the next session read says otherwise.
 */
export function noteAccepted(): void {
  const { tenantState, tenantMode, tenantKind, fromRefusal } = current;
  if (!fromRefusal?.length) return;
  standingStore.set({
    ...(tenantKind ? { tenantKind } : {}),
    ...(tenantState && !fromRefusal.includes('state') ? { tenantState } : {}),
    ...(tenantMode && !fromRefusal.includes('mode') ? { tenantMode } : {}),
  });
}
