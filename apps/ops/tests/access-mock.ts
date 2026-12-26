// The support access and founder look calls mocked at the network layer (M17-16/17). Registered after mockBusinesses, so
// these handlers run first. Made-up ids and tickets only; the hand-off address points at a page that does nothing.
import type { Page, Request } from '@playwright/test';

const GRANT = '01900000-0000-7000-8000-0000000000c1';
const LOOK = '01900000-0000-7000-8000-0000000000d1';

export async function mockAccess(
  page: Page,
  opts: {
    approved?: boolean;
    lookOpen?: boolean;
    /** the open look belongs to another owner */
    lookOthers?: boolean;
    startProblem?: { status: number; body: unknown };
  } = {},
): Promise<{ sent: Request[] }> {
  const sent: Request[] = [];
  const at = '2026-12-26T09:00:00.000Z';
  const until = new Date(Date.now() + 2 * 3600_000).toISOString();
  await page.route(/\/ops\/v1\/businesses\/[^/]+\/(support-access|looks)/, async (route) => {
    const req = route.request();
    sent.push(req);
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    const method = req.method();
    if (method === 'GET' && path.endsWith('/support-access'))
      return route.fulfill({
        json: {
          data: [
            {
              id: GRANT,
              status: opts.approved ? 'approved' : 'pending',
              mine: true,
              requestedMinutes: 120,
              reasonCode: 'customer_issue',
              ticket: 'OPS-41',
              createdAt: at,
              decidedAt: opts.approved ? at : null,
              expiresAt: opts.approved ? until : null,
              revokedAt: null,
            },
          ],
        },
      });
    if (method === 'GET' && path.endsWith('/looks'))
      return route.fulfill({
        json: {
          data: opts.lookOpen
            ? [
                {
                  id: LOOK,
                  mine: !opts.lookOthers,
                  status: 'open',
                  reasonCode: 'bug_investigation',
                  ticket: 'OPS-42',
                  durationMinutes: 120,
                  startedAt: at,
                  expiresAt: until,
                  endedAt: null,
                  endReason: null,
                },
              ]
            : [],
        },
      });
    if (method === 'POST' && path.endsWith('/support-access')) return route.fulfill({ status: 201, json: { id: GRANT } });
    if (method === 'POST' && path.endsWith('/looks')) {
      if (opts.startProblem)
        return route.fulfill({
          status: opts.startProblem.status,
          contentType: 'application/problem+json',
          body: JSON.stringify(opts.startProblem.body),
        });
      return route.fulfill({ status: 201, json: { id: LOOK, expiresAt: until } });
    }
    if (method === 'POST' && path.endsWith('/open'))
      return route.fulfill({ json: { url: 'about:blank#handoff', expiresAt: until } });
    if (method === 'POST' && path.endsWith('/end')) return route.fulfill({ status: 204, body: '' });
    return route.fallback();
  });
  return { sent };
}
