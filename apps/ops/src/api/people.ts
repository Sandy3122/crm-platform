// The calls of People, Our team and the activity log, through the one console client. The address typed on People goes
// in a request body only (never a URL); answers carry ids, names of businesses and roles, never a staff address.
import { NETWORK, OPS_BASE, OpsError } from '@ops/api/client';
import { ops } from '@ops/api/ops';
import type { ActivityFilters } from '@ops/lib/people-rules';
import { activityQuery } from '@ops/lib/people-rules';
import type { OpsRole } from '@ops/nav/menu';
import { session } from '@ops/session/store';

export interface StaffBusiness {
  businessId: string;
  businessName: string;
  businessState: string;
  membership: 'active' | 'removed' | 'expired';
  roles: string[];
}
export interface StaffUser {
  staffUserId: string;
  signInBlocked: boolean;
  businesses: StaffBusiness[];
}
export type StaffAction = 'second-factor-reset' | 'sign-out-everywhere' | 'sign-in-block' | 'sign-in-unblock';
export interface Why {
  reason: string;
  ticket: string;
}

export const people = {
  lookup: (email: string, why: Why) => ops.post<StaffUser>('/staff-users/lookup', { email, ...why }),
  act: (staffUserId: string, action: StaffAction, why: Why) =>
    ops.post<StaffUser>(`/staff-users/${encodeURIComponent(staffUserId)}/${action}`, why),
};

export interface Operator {
  operatorId: string;
  role: OpsRole;
  state: 'invited' | 'active' | 'disabled';
  email: string | null;
  authenticatorSet: boolean;
  createdAt: string;
  /** for an invited operator: when the invite stops working (it can be sent again); null otherwise */
  inviteExpiresAt: string | null;
}
export const team = {
  list: () => ops.get<{ items: Operator[] }>('/operators'),
  /** a new operator, or the invite sent again to an address that is still invited (the server tells them apart) */
  invite: (email: string, role: OpsRole, reason: string) =>
    ops.post<Operator>('/operators', { email, role, reason }),
  setRole: (id: string, role: OpsRole, reason: string) =>
    ops.post<Operator>(`/operators/${encodeURIComponent(id)}/role`, { role, reason }),
  disable: (id: string, reason: string) =>
    ops.post<Operator>(`/operators/${encodeURIComponent(id)}/disable`, { reason }),
  resetAuthenticator: (id: string, why: Why) =>
    ops.post<Operator>(`/operators/${encodeURIComponent(id)}/second-factor-reset`, why),
};

export interface ActivityEntry {
  id: string;
  at: string;
  operatorId: string;
  operatorRole: string;
  action: string;
  businessId: string | null;
  /** the business's name for the list; null when it cannot be read (the id is still there) */
  businessName: string | null;
  reasonCode: string | null;
  ticket: string | null;
  result: string;
  resultCode: string | null;
}
export const activity = {
  list: (f: ActivityFilters, cursor: string | null) =>
    ops.get<{ items: ActivityEntry[]; nextCursor: string | null }>(
      `/activity${activityQuery(f, { cursor })}`,
    ),
  /**
   * The CSV download. A file, not JSON, so it is read here as text (a read: no CSRF header). Same refusals as the client:
   * 401 ends the session, anything else comes back as an OpsError by its code.
   */
  async csv(f: ActivityFilters): Promise<{ text: string; truncated: boolean }> {
    let res: Response;
    try {
      res = await window.fetch(`${OPS_BASE}/activity/export${activityQuery(f)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'text/csv' },
      });
    } catch {
      throw new OpsError(0, NETWORK);
    }
    if (res.ok) return { text: await res.text(), truncated: res.headers.get('x-rows-truncated') === 'true' };
    if (res.status === 401 && session.get()) session.clear('session_ended');
    let code = `http_${res.status}`;
    try {
      const body = (await res.json()) as { code?: unknown };
      if (typeof body.code === 'string') code = body.code;
    } catch {
      // not JSON: the status code is all there is
    }
    throw new OpsError(res.status, code);
  },
};

/** Hands a text file to the browser as a download, with no address in its name. */
export function saveFile(text: string, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
