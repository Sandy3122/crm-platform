// The workspace's standing as the client knows it (M11-16). Two things can limit what staff may do, and both leave
// reads working: suspended (the platform operator turned changes off) and maintenance (changes are paused for a
// while). The server tells the session on load (`tenant_state`, `tenant_mode`), and every refused change tells it
// again (403 `tenant_suspended`, 503 `tenant_maintenance`), so the bar appears without a reload. A change that the
// server accepts means the workspace is open, so the bar goes. Pure rules here; the bar draws them.
import { type ClientSession, sessionStore } from './session';

export type Standing = 'suspended' | 'maintenance' | null;

/** Suspended wins over maintenance: it is the longer and the stricter of the two. */
export function standingOf(session: Pick<ClientSession, 'tenantState' | 'tenantMode'> | null): Standing {
  if (!session) return null;
  if (session.tenantState === 'suspended') return 'suspended';
  return session.tenantMode === 'maintenance' ? 'maintenance' : null;
}

/** What a refused request says about the standing; null when it says nothing (any other refusal). */
export function standingFromRefusal(status: number, code: string): Standing {
  if (status === 403 && code === 'tenant_suspended') return 'suspended';
  if (status === 503 && code === 'tenant_maintenance') return 'maintenance';
  return null;
}

/**
 * A non-admin member of a suspended workspace gets 403 `tenant_suspended` on the session read itself (only admins get
 * 200 with `tenant_state`). That is "this workspace is suspended", never "signed out": the session check screen says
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
  const now = sessionStore.get();
  if (!next || !now) return;
  if (next === 'maintenance' && retryAfterSeconds) retryAfter = retryAfterSeconds;
  if (standingOf(now) === next) return;
  const kind: 'state' | 'mode' = next === 'suspended' ? 'state' : 'mode';
  sessionStore.set({
    ...now,
    ...(next === 'suspended' ? { tenantState: 'suspended' } : { tenantMode: 'maintenance' }),
    fromRefusal: [...new Set([...(now.fromRefusal ?? []), kind])],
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
  const now = sessionStore.get();
  if (!now?.fromRefusal?.length) return;
  const { tenantState, tenantMode, fromRefusal, ...rest } = now;
  sessionStore.set({
    ...rest,
    ...(tenantState && !fromRefusal.includes('state') ? { tenantState } : {}),
    ...(tenantMode && !fromRefusal.includes('mode') ? { tenantMode } : {}),
  });
}
