// Plans, State, Close account, moves and Needs a decision mocked at the network layer (M17-08 to M17-10), on top of
// mockOpsApi and mockBusinesses. Registered last, so these handlers run first and hand anything else on. Made-up values only.
import type { Page, Request } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B, ROWS } from './business-mock';

/** The business rows while BUSINESS_A is being closed (step 1 or later): the list and the page say so too. */
export const CLOSING_ROWS = ROWS.map((r) => (r.id === BUSINESS_A ? { ...r, state: 'offboarding' } : r));

/** The made-up export id the mocked export for a move and the Close account standing answer with. */
export const EXPORT_ID = '01900000-0000-7000-8000-0000000000e1';

export const LIMITS = [
  { name: 'locations', kind: 'cap', overridable: true },
  { name: 'staff', kind: 'cap', overridable: true },
  { name: 'ui_per_minute', kind: 'rate', overridable: false },
];
export const PLANS = [
  {
    code: 'plan1',
    limits: { locations: 3, staff: 10, ui_per_minute: 120 },
    bounds: {
      locations: { min: 1, max: 5 },
      staff: { min: 1, max: 25 },
      ui_per_minute: { min: 60, max: 600, overridable: false },
    },
  },
  {
    code: 'plan2',
    limits: { locations: 10, staff: 50, ui_per_minute: 300 },
    bounds: {
      locations: { min: 1, max: 20 },
      staff: { min: 1, max: 100 },
      ui_per_minute: { min: 60, max: 900, overridable: false },
    },
  },
];

export interface ActionsMockOptions {
  /** refusals by "METHOD path" (path without /ops/v1), answered once each */
  refuse?: Record<string, { status: number; code: string; errorCode?: string; ids?: string[]; count?: number }>;
  /** the Close account standing of BUSINESS_A */
  closeStep?: number | null;
  /** answer the first Close account step with 403 step_up_required */
  stepUpFirst?: boolean;
  decisionDue?: { businessId: string; name: string | null; state: string }[];
}

export async function mockBusinessActions(page: Page, opts: ActionsMockOptions = {}): Promise<{ sent: Request[] }> {
  const sent: Request[] = [];
  const refuse = { ...(opts.refuse ?? {}) };
  let stepUpPending = opts.stepUpFirst ?? false;
  const closeStep = opts.closeStep ?? null;
  const next = ['request', 'freeze', 'export', 'confirm', 'delete'][closeStep ?? 0] ?? null;
  await page.route('**/ops/v1/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    const method = req.method();
    const key = `${method} ${path}`;
    const mine =
      path === '/plans' ||
      path.startsWith('/plans/') ||
      path === '/decision-due' ||
      path.startsWith('/moves/') ||
      path === '/auth/step-up' ||
      /^\/businesses\/[^/]+\/(plan|state|close|clinic-phone)/.test(path);
    if (!mine) return route.fallback();
    sent.push(req);
    const r = refuse[key];
    if (r) {
      delete refuse[key];
      return route.fulfill({
        status: r.status,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          status: r.status,
          code: r.code,
          errors: r.errorCode ? [{ field: 'request', code: r.errorCode }] : [],
          ...(r.ids ? { ids: r.ids } : {}),
          ...(r.count !== undefined ? { count: r.count } : {}),
        }),
      });
    }
    if (key === 'POST /auth/step-up') {
      const ok = (req.postDataJSON() as { code?: string }).code === '135790';
      return ok
        ? route.fulfill({ json: { stepUpValidUntil: '2030-01-01T00:10:00.000Z' } })
        : route.fulfill({
            status: 400,
            contentType: 'application/problem+json',
            body: JSON.stringify({ status: 400, code: 'totp_invalid' }),
          });
    }
    if (key === 'GET /decision-due')
      return route.fulfill({
        json: {
          items: (opts.decisionDue ?? []).map((d) => ({
            ...d,
            bundleId: '01900000-0000-7000-8000-0000000000c1',
            bundleEndedOn: '2026-11-30',
            decisionDueOn: '2026-12-15',
          })),
        },
      });
    if (key === 'GET /plans') return route.fulfill({ json: { limits: LIMITS, plans: PLANS } });
    if (method === 'GET' && /\/plan$/.test(path))
      // the plan each business has in business-mock's rows: A on plan1 with a staff override, B on plan2 with none
      return route.fulfill({
        json: path.includes(BUSINESS_B)
          ? { planCode: 'plan2', overrides: {}, effectiveFrom: '2026-10-01', limits: PLANS[1]?.limits }
          : {
              planCode: 'plan1',
              overrides: { staff: 12 },
              effectiveFrom: '2026-11-02',
              limits: { locations: 3, staff: 12, ui_per_minute: 120 },
            },
      });
    if (method === 'POST' && /\/plan(\/preview)?$/.test(path)) {
      const body = req.postDataJSON() as { planCode: string; overrides: Record<string, number> };
      const plan = PLANS.find((p) => p.code === body.planCode) ?? PLANS[0];
      return route.fulfill({
        json: { planCode: body.planCode, overrides: body.overrides, limits: { ...plan?.limits, ...body.overrides } },
      });
    }
    if (method === 'POST' && /^\/plans\/[^/]+\/preview$/.test(path)) {
      const code = path.split('/')[2];
      const body = req.postDataJSON() as Record<string, unknown>;
      const exists = PLANS.some((p) => p.code === code);
      return route.fulfill({
        json: { code, created: !exists, ...body, businessesOnPlan: exists ? 7 : 0, overridesOutside: 0 },
      });
    }
    if (method === 'PUT' && path.startsWith('/plans/')) {
      const code = path.split('/')[2];
      const created = !PLANS.some((p) => p.code === code);
      return route.fulfill({ status: created ? 201 : 200, json: { code, created } });
    }
    const state = /^\/businesses\/([^/]+)\/state\/([a-z_]+)(\/preview)?$/.exec(path);
    if (method === 'POST' && state) {
      const from = state[1] === BUSINESS_B ? 'suspended' : 'active';
      const to = { suspend: 'suspended', reactivate: 'active', extend: 'suspended', start_maintenance: 'maintenance', end_maintenance: 'active' }[
        state[2] as string
      ];
      if (state[3])
        return route.fulfill({
          json: { command: state[2], from, to, impact: { remindersDueNext7Days: 14, openConversations: 3, queuedSends: 2 } },
        });
      return route.fulfill({
        json: { command: state[2], from, to, decisionDueOn: to === 'suspended' ? '2027-01-25' : null, notified: true, remindersPassed: [], messagesUnread: [] },
      });
    }
    if (method === 'POST' && path.endsWith('/clinic-phone'))
      return route.fulfill({ json: { set: (req.postDataJSON() as { phone: string | null }).phone !== null } });
    if (method === 'GET' && path.endsWith('/close'))
      return route.fulfill({
        json: {
          state: closeStep ? 'offboarding' : 'active',
          mode: 'normal',
          step: closeStep,
          nextStep: next,
          exportId: closeStep && closeStep >= 3 ? EXPORT_ID : null,
          receiptConfirmed: (closeStep ?? 0) >= 4,
          waitUntil: null,
          deletedAt: null,
          movedTo: null,
          moveSource: null,
          moveLoaded: false,
          notExported: closeStep === 4 ? [{ code: 'messages' }] : [],
        },
      });
    const close = /^\/businesses\/[^/]+\/close\/([a-z]+)(\/preview)?$/.exec(path);
    if (method === 'POST' && close) {
      if (close[2]) return route.fulfill({ json: { step: close[1], inOrder: close[1] === next, standing: {} } });
      if (stepUpPending) {
        stepUpPending = false;
        return route.fulfill({
          status: 403,
          contentType: 'application/problem+json',
          body: JSON.stringify({ status: 403, code: 'step_up_required' }),
        });
      }
      const n = ['request', 'freeze', 'export', 'confirm', 'delete'].indexOf(close[1] as string) + 1;
      return route.fulfill({
        json:
          n === 5
            ? { step: 5, alreadyDeleted: false, rows: 1200, tables: 40, files: 12, identitiesPending: 2 }
            : n === 4
              ? { step: 4, waitUntil: '2027-01-02T00:00:00.000Z', repeated: false }
              : { step: n },
      });
    }
    const move = /^\/moves\/([a-z_]+)(\/preview)?$/.exec(path);
    if (method === 'POST' && move)
      return route.fulfill({
        json:
          move[1] === 'export_for_move'
            ? {
                step: move[1],
                dryRun: Boolean(move[2]),
                exportId: move[2] ? null : EXPORT_ID,
                state: move[2] ? null : 'queued',
                errorCode: null,
                damaged: false,
                requested: !move[2],
                workInFlight: false,
              }
            : { step: move[1], dryRun: Boolean(move[2]), repeated: false, releaseStarted: !move[2], bookings: 4, entriesLeft: 0 },
      });
    return route.fallback();
  });
  return { sent };
}

export { BUSINESS_A, BUSINESS_B };
