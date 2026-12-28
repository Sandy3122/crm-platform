// The notice calls of the console (M17-22); shapes as api/ops-openapi.yaml says (apps/ops never imports the server's code,
// so they are written out here). Titles and texts go to the server in request bodies only, never in an address.
import { ops } from '@ops/api/ops';

export type NoticeAudience = 'all' | 'plan' | 'country' | 'businesses';
export type NoticeState = 'scheduled' | 'live' | 'ended';

export interface Audience {
  audience: NoticeAudience;
  planCodes?: string[];
  countryCodes?: string[];
  businessIds?: string[];
}

export interface Notice {
  id: string;
  title: string;
  text: string;
  startsAt: string;
  endsAt: string;
  audience: NoticeAudience;
  planCodes: string[];
  countryCodes: string[];
  businessIds: string[];
  emailAdmins: boolean;
  state: NoticeState;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

export interface NoticeInput extends Audience {
  title: string;
  text: string;
  startsAt: string;
  endsAt: string;
  emailAdmins: boolean;
  reason: string;
}

export const notices = {
  list: () => ops.get<{ items: Notice[] }>('/notices'),
  /** one notice, with the names of its chosen businesses (for the edit form) */
  get: (id: string) =>
    ops.get<{ notice: Notice; businessNames?: { id: string; name: string }[] }>(
      `/notices/${encodeURIComponent(id)}`,
    ),
  count: (a: Audience) => ops.post<{ businesses: number; unreadable: number }>('/notices/audience-count', a),
  create: (input: NoticeInput) => ops.post<{ notice: Notice }>('/notices', input),
  edit: (id: string, input: NoticeInput) =>
    ops.post<{ notice: Notice }>(`/notices/${encodeURIComponent(id)}`, input),
  end: (id: string, reason: string) =>
    ops.post<{ notice: Notice }>(`/notices/${encodeURIComponent(id)}/end`, { reason }),
};
