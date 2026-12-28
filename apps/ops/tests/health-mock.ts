// The system health calls of the ops API mocked at the network layer (M17-19), on top of mockOpsApi. Made-up businesses
// only; counts and ages, as the server sends them. Registered after mockBusinesses, so these handlers run first.
import type { Page, Request } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B } from './business-mock';

const CODES = [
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
type Code = (typeof CODES)[number];

const entries = (counts: Partial<Record<Code, readonly [count: number, oldestSeconds: number]>>) =>
  CODES.map((code) => {
    const c = counts[code];
    return { code, count: c?.[0] ?? 0, oldestSeconds: c ? c[1] : null };
  });

const B_SIGNALS = {
  work_dead: [5, 9 * 86400],
  webhook_endpoint_failing: [1, 8 * 86400],
  whatsapp_broken: [1, 3 * 3600],
  messages_held: [6, 2 * 86400],
} as const;
const A_SIGNALS = { work_stuck_lease: [1, 600], google_ads_broken: [1, 5 * 3600] } as const;

export const SYSTEM = {
  checkedAt: '2026-12-26T12:00:00.000Z',
  totals: entries({
    work_dead: [5, 9 * 86400],
    work_stuck_lease: [1, 600],
    webhook_endpoint_failing: [1, 8 * 86400],
    whatsapp_broken: [1, 3 * 3600],
    google_ads_broken: [1, 5 * 3600],
    messages_held: [6, 2 * 86400],
  }),
  businesses: [
    {
      id: BUSINESS_B,
      name: 'Northgate Fitness',
      state: 'suspended',
      mode: 'normal',
      signals: entries(B_SIGNALS).filter((e) => e.count > 0),
    },
    {
      id: BUSINESS_A,
      name: 'Harbour Smile Studio',
      state: 'active',
      mode: 'maintenance',
      signals: entries(A_SIGNALS).filter((e) => e.count > 0),
    },
  ],
  opened: 2,
  notOpened: 0,
  unreadable: 0,
  complete: true,
};

export const CALM = { ...SYSTEM, totals: entries({}), businesses: [] };

export async function mockHealth(
  page: Page,
  opts: { system?: unknown; status?: number; slowMs?: number } = {},
): Promise<{ sent: Request[] }> {
  const sent: Request[] = [];
  await page.route(/\/ops\/v1\/(health$|businesses\/[^/]+\/health$)/, async (route) => {
    const req = route.request();
    sent.push(req);
    if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
    if (opts.status)
      return route.fulfill({
        status: opts.status,
        contentType: 'application/problem+json',
        body: JSON.stringify({ status: opts.status, code: 'internal_error' }),
      });
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    if (path === '/health') return route.fulfill({ json: opts.system ?? SYSTEM });
    const id = path.split('/')[2] ?? '';
    const signals = entries(id === BUSINESS_B ? B_SIGNALS : id === BUSINESS_A ? A_SIGNALS : {});
    return route.fulfill({ json: { checkedAt: SYSTEM.checkedAt, businessId: id, signals } });
  });
  return { sent };
}
