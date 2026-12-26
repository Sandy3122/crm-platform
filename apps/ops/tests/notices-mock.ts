// The notice calls of the ops API mocked at the network layer (M17-22), on top of mockOpsApi. Made-up notices only.
// Registered after mockOpsApi, so these handlers run first and hand everything else on with route.fallback().
import type { Page, Request } from '@playwright/test';

export const NOTICE_LIVE = '01900000-0000-7000-8000-0000000000c1';
export const NOTICE_ENDED = '01900000-0000-7000-8000-0000000000c2';
export const NOTICE_CHOSEN = '01900000-0000-7000-8000-0000000000c3';
const CHOSEN_BUSINESS = '01900000-0000-7000-8000-0000000000a1';

const notice = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: 'Planned work on Sunday',
  text: 'The CRM is read-only from 02:00 to 03:00.',
  startsAt: '2026-12-20T08:00:00.000Z',
  endsAt: '2099-12-28T08:00:00.000Z',
  audience: 'plan',
  planCodes: ['plan2'],
  countryCodes: [],
  businessIds: [],
  emailAdmins: true,
  state: 'live',
  createdAt: '2026-12-20T07:00:00.000Z',
  updatedAt: '2026-12-20T07:00:00.000Z',
  endedAt: null,
  ...extra,
});

export const NOTICES = [
  notice(NOTICE_LIVE),
  notice(NOTICE_ENDED, {
    title: 'New: saved views',
    audience: 'all',
    planCodes: [],
    emailAdmins: false,
    state: 'ended',
    endedAt: '2026-12-22T08:00:00.000Z',
  }),
  notice(NOTICE_CHOSEN, {
    title: 'Your new sign-in page',
    audience: 'businesses',
    planCodes: [],
    businessIds: [CHOSEN_BUSINESS],
    emailAdmins: false,
    state: 'scheduled',
    startsAt: '2099-01-02T08:00:00.000Z',
    endsAt: '2099-01-09T08:00:00.000Z',
  }),
];

export interface NoticeMock {
  sent: Request[];
}

export async function mockNotices(
  page: Page,
  opts: { items?: unknown[]; listStatus?: number; saveProblem?: { status: number; body: unknown } } = {},
): Promise<NoticeMock> {
  const sent: Request[] = [];
  let items = [...(opts.items ?? NOTICES)];
  await page.route('**/ops/v1/notices**', async (route) => {
    const req = route.request();
    sent.push(req);
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    const method = req.method();
    if (method === 'GET' && path === '/notices') {
      if (opts.listStatus)
        return route.fulfill({
          status: opts.listStatus,
          contentType: 'application/problem+json',
          body: JSON.stringify({ status: opts.listStatus, code: 'internal_error' }),
        });
      return route.fulfill({ json: { items } });
    }
    if (method === 'POST' && path === '/notices/audience-count') {
      const a = req.postDataJSON() as { audience: string };
      return route.fulfill({ json: { businesses: a.audience === 'all' ? 12 : 1, unreadable: 0 } });
    }
    if (method === 'POST' && path === '/notices') {
      if (opts.saveProblem)
        return route.fulfill({
          status: opts.saveProblem.status,
          contentType: 'application/problem+json',
          body: JSON.stringify(opts.saveProblem.body),
        });
      const body = req.postDataJSON() as Record<string, unknown>;
      const made = notice('01900000-0000-7000-8000-0000000000c9', { ...body, state: 'live' });
      items = [made, ...items];
      return route.fulfill({ status: 201, json: { notice: made } });
    }
    const one = /^\/notices\/([^/]+)$/.exec(path);
    if (method === 'GET' && one) {
      const found = items.find((n) => (n as { id: string }).id === one[1]) as { businessIds: string[] } | undefined;
      if (!found) return route.fulfill({ status: 404, json: { status: 404, code: 'not_found' } });
      return route.fulfill({
        json: {
          notice: found,
          businessNames: found.businessIds.map((id) => ({ id, name: 'Harbour Smile Studio' })),
        },
      });
    }
    const end = /^\/notices\/([^/]+)\/end$/.exec(path);
    if (method === 'POST' && end) {
      items = items.map((n) =>
        (n as { id: string }).id === end[1] ? { ...(n as object), state: 'ended', endedAt: '2026-12-26T09:00:00.000Z' } : n,
      );
      return route.fulfill({ json: { notice: items.find((n) => (n as { id: string }).id === end[1]) } });
    }
    return route.fallback();
  });
  return { sent };
}
