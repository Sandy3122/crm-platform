// How an API answer becomes a screen state for a record (TASKS-M1.md:33, DESIGN_SYSTEM.md §5, PADR-013).
// Pure (no DOM, no router) so the rules are tested in plain node.
import { ApiError } from '../api/errors';

/**
 * - forbidden: 403, the caller lacks the permission. The designed "not permitted" state.
 * - ip_blocked: 403 `ip_not_allowed`. The workspace limits access to listed addresses and this one is not on the
 *   list (M9-08). Not the same as lacking a permission, so it has its own words and no retry.
 * - second_factor: 403 `second_factor_required` (M10-19). The sign-in policy holds this session until the person
 *   confirms a second factor; one app-wide dialog asks, so the screen only says it is waiting. Not a missing permission.
 * - not_found: 404. Unknown, not-yours and malformed ids all answer the same 404, so they share one state and
 *   one wording: the screen never reveals which of them it was.
 * - erased: 410. The record was erased; the screen shows that and no data.
 * - error: anything else (server, rate limit, network). Shown with a retry and the correlation id.
 */
export type RecordOutcome = 'forbidden' | 'ip_blocked' | 'second_factor' | 'not_found' | 'erased' | 'error';

export function outcomeOf(error: unknown): RecordOutcome {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      if (error.code === 'ip_not_allowed') return 'ip_blocked';
      return error.code === 'second_factor_required' ? 'second_factor' : 'forbidden';
    }
    if (error.status === 404) return 'not_found';
    if (error.status === 410) return 'erased';
  }
  return 'error';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A merged record answers 301 to the surviving record and the browser follows it, so the answer that arrives is
 * the survivor's, with `redirected` set. This reads the survivor's id from where the browser ended up: only an
 * id of the same resource counts (`/v1/{resource}/{uuid}`); anything else is ignored, so an odd address can never
 * send the person somewhere unexpected.
 */
export function survivorOf(res: { redirected: boolean; url: string }, resource: string): string | null {
  if (!res.redirected) return null;
  let pathname: string;
  try {
    pathname = new URL(res.url).pathname;
  } catch {
    return null;
  }
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length !== 3 || parts[0] !== 'v1' || parts[1] !== resource) return null;
  const id = parts[2] ?? '';
  return UUID.test(id) ? id : null;
}

/**
 * The survivor of a merged record, or null when nothing was redirected. A redirect that cannot be read (an address
 * of another shape, another kind of record, or back to the same record) is an error, never "no survivor": the
 * answer then holds some other record's data, and showing it under the address that was asked for would mix up
 * who the person is looking at.
 */
export function resolveSurvivor(
  res: { redirected: boolean; url: string },
  resource: string,
  requestedId: string,
): string | null {
  if (!res.redirected) return null;
  const survivorId = survivorOf(res, resource);
  if (!survivorId || survivorId === requestedId) {
    throw new ApiError({ status: 502, code: 'merge_redirect_unreadable' });
  }
  return survivorId;
}
