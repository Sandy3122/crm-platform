// M16-12a part 2b: the stop marker of operations in `slow_until` (ops-stop.ts writes it; turn.ts and sender.ts read it). Its own file
// so the sender can read it without importing ops-stop.ts (which imports the sender for the wake).
//   platform-wide: now + 100 years;  one business: now + 200 years;  anything beyond now + 50 years is a marker.
export type AdResultStopScope = 'platform' | 'business';

export const YEAR_MS = 365 * 86_400_000;
const MARKER_YEARS: Record<AdResultStopScope, number> = { platform: 100, business: 200 };

/** The marker of a scope, from `now`. */
export const stopMarker = (now: Date, scope: AdResultStopScope): Date =>
  new Date(now.getTime() + MARKER_YEARS[scope] * YEAR_MS);

/** Whether `slow_until` holds a stop marker of operations (either band), seen from `now`. */
export const isStopMarker = (slowUntil: Date | null, now: Date): boolean =>
  slowUntil !== null && slowUntil.getTime() > now.getTime() + 50 * YEAR_MS;
