// The system health calls of the console (M17-19); shapes as api/ops-openapi.yaml (tag Health) says. Codes, counts and ages
// only: the server sends no payload, error text, phone number or person's name. apps/ops never imports the server's code.
import { ops } from '@ops/api/ops';
import type { BusinessState } from '@ops/lib/business-filters';

export const HEALTH_CODES = [
  'work_dead',
  'work_outcome_unknown',
  'work_expired',
  'work_stuck_lease',
  'webhook_endpoint_failing',
  'webhook_delivery_dead',
  'whatsapp_broken',
  'meta_page_broken',
  'meta_ads_broken',
  'google_ads_broken',
  'unite_broken',
  'messages_held',
] as const;
export type HealthCode = (typeof HEALTH_CODES)[number];

export interface HealthEntry {
  code: HealthCode;
  count: number;
  /** age of the oldest in whole seconds; null when unknown or none */
  oldestSeconds: number | null;
}

export interface BusinessHealthRow {
  id: string;
  name: string;
  state: BusinessState;
  mode: 'normal' | 'maintenance';
  /** the codes with a count above zero */
  signals: HealthEntry[];
}

export interface SystemHealth {
  checkedAt: string;
  /** every code, zeros included */
  totals: HealthEntry[];
  businesses: BusinessHealthRow[];
  opened: number;
  notOpened: number;
  unreadable: number;
  complete: boolean;
}

export interface OneBusinessHealth {
  checkedAt: string;
  businessId: string;
  /** every code, zeros included */
  signals: HealthEntry[];
}

export const health = {
  system: () => ops.get<SystemHealth>('/health'),
  business: (businessId: string) =>
    ops.get<OneBusinessHealth>(`/businesses/${encodeURIComponent(businessId)}/health`),
};
