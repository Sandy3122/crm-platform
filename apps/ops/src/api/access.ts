// Support access and the founder look (M17-16/17); shapes as api/ops-openapi.yaml says. "Open" answers a CRM address with a
// one-time code in its fragment: it is handed to a new window and never kept, logged or shown.
import { ops } from '@ops/api/ops';

export type SupportGrantStatus = 'pending' | 'approved' | 'denied' | 'revoked' | 'ended';

export interface SupportGrant {
  id: string;
  status: SupportGrantStatus;
  mine: boolean;
  requestedMinutes: number;
  reasonCode: string;
  ticket: string;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface FounderLook {
  id: string;
  mine: boolean;
  status: 'open' | 'ended';
  reasonCode: string;
  ticket: string;
  durationMinutes: number;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  endReason: 'ended' | 'expired' | 'operator_disabled' | null;
}

export interface Handoff {
  url: string;
  expiresAt: string;
}

const base = (businessId: string) => `/businesses/${encodeURIComponent(businessId)}`;

export const access = {
  supportList: (businessId: string) =>
    ops.get<{ data: SupportGrant[] }>(`${base(businessId)}/support-access`),
  requestSupport: (businessId: string, body: { minutes: number; reason: string; ticket: string }) =>
    ops.post<{ id: string }>(`${base(businessId)}/support-access`, body),
  openSupport: (businessId: string, grantId: string) =>
    ops.post<Handoff>(`${base(businessId)}/support-access/${encodeURIComponent(grantId)}/open`),
  looks: (businessId: string) => ops.get<{ data: FounderLook[] }>(`${base(businessId)}/looks`),
  startLook: (businessId: string, body: { minutes: number; reason: string; ticket: string; code: string }) =>
    ops.post<{ id: string; expiresAt: string }>(`${base(businessId)}/looks`, body),
  openLook: (businessId: string, lookId: string) =>
    ops.post<Handoff>(`${base(businessId)}/looks/${encodeURIComponent(lookId)}/open`),
  endLook: (businessId: string, lookId: string) =>
    ops.post<undefined>(`${base(businessId)}/looks/${encodeURIComponent(lookId)}/end`),
};
