// Idle sign-out (PADR-102 point 5, owner point 6: 30 minutes idle). The server ends an idle session on its own; this is
// the screen's side: a warning two minutes before, then sign-out, so nobody finds a console open on a desk. Activity in
// any tab of the console counts (BroadcastChannel), and while a person is active a light GET /me at most every five
// minutes keeps the server's idle clock in step with the screen's.

export const IDLE_MS = 30 * 60_000;
export const WARN_MS = 2 * 60_000;
export const KEEPALIVE_MS = 5 * 60_000;

export type IdlePhase = { kind: 'active' } | { kind: 'warning'; secondsLeft: number } | { kind: 'expired' };

/** Where a session stands, from the last activity seen in any tab. */
export function idlePhase(now: number, lastActivity: number): IdlePhase {
  const left = lastActivity + IDLE_MS - now;
  if (left <= 0) return { kind: 'expired' };
  if (left <= WARN_MS) return { kind: 'warning', secondsLeft: Math.ceil(left / 1000) };
  return { kind: 'active' };
}

/** Whether an activity should also reach the server (its idle clock moves only on requests). */
export function needsKeepAlive(now: number, lastServerTouch: number): boolean {
  return now - lastServerTouch >= KEEPALIVE_MS;
}
