import { describe, expect, it, vi } from 'vitest';
import type { FounderLook, SupportGrant } from '../api/access';
import { createOpsClient } from '../api/client';
import { accessActionsFor, canOpenGrant, checkWhy, isLookOpen, openInNewWindow } from './access';
import { businessProblemWords } from './business-words';

const now = new Date('2026-12-26T10:00:00Z');
const grant = (over: Partial<SupportGrant>): SupportGrant => ({
  id: 'g',
  status: 'approved',
  mine: true,
  requestedMinutes: 60,
  reasonCode: 'customer_issue',
  ticket: 'OPS-1',
  createdAt: '2026-12-26T09:00:00Z',
  decidedAt: '2026-12-26T09:30:00Z',
  expiresAt: '2026-12-26T10:30:00Z',
  revokedAt: null,
  ...over,
});

describe('support access and founder look rules', () => {
  it('support access for owner and support; the look for owners only', () => {
    expect(accessActionsFor('owner')).toEqual({ support: true, look: true });
    expect(accessActionsFor('support')).toEqual({ support: true, look: false });
    expect(accessActionsFor('billing')).toEqual({ support: false, look: false });
    expect(accessActionsFor(undefined)).toEqual({ support: false, look: false });
  });

  it('only my approved, live grant opens; a look past its end is not open', () => {
    expect(canOpenGrant(grant({}), now)).toBe(true);
    expect(canOpenGrant(grant({ mine: false }), now)).toBe(false);
    expect(canOpenGrant(grant({ status: 'pending', expiresAt: null }), now)).toBe(false);
    expect(canOpenGrant(grant({ expiresAt: '2026-12-26T09:59:59Z' }), now)).toBe(false);
    const look = { status: 'open', expiresAt: '2026-12-26T11:00:00Z' } as FounderLook;
    expect(isLookOpen(look, now)).toBe(true);
    expect(isLookOpen({ ...look, expiresAt: '2026-12-26T09:00:00Z' }, now)).toBe(false);
  });

  it('reason, ticket and (for a look) the six-digit code are checked before sending', () => {
    expect(checkWhy({ reason: '', ticket: ' ' })).toEqual({ reason: 'required', ticket: 'required' });
    expect(checkWhy({ reason: 'customer_issue', ticket: 'ops 1', code: '12a' })).toEqual({
      ticket: 'format',
      code: 'format',
    });
    expect(checkWhy({ reason: 'customer_issue', ticket: 'OPS-12', code: '123456' })).toEqual({});
  });

  it('the window opens at the click, loses its opener, and is closed when the code cannot be made', async () => {
    const w = { opener: {} as unknown, location: { replace: vi.fn() }, close: vi.fn() };
    const win = { open: vi.fn(() => w as unknown as Window) };
    await expect(
      openInNewWindow(async () => ({ url: 'https://crm.test/handoff#abc' }), win),
    ).resolves.toEqual({
      opened: true,
    });
    expect(win.open).toHaveBeenCalledWith('', '_blank');
    expect(w.opener).toBeNull();
    expect(w.location.replace).toHaveBeenCalledWith('https://crm.test/handoff#abc');
    await expect(
      openInNewWindow(async () => {
        throw new Error('refused');
      }, win),
    ).rejects.toThrow('refused');
    expect(w.close).toHaveBeenCalled();
    const blocked = { open: vi.fn(() => null) };
    await expect(openInNewWindow(async () => ({ url: 'u' }), blocked)).resolves.toEqual({
      opened: false,
      url: 'u',
    });
  });
});

describe('ending a look that has already ended', () => {
  it('the real 409 Problem body reads as its own words, not a general conflict', async () => {
    // the body the ops router sends for LookRefused('look_ended') (access-routes.ts lookAnswer, router.ts sendOps)
    const body = {
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      code: 'conflict',
      errors: [{ field: 'request', code: 'look_ended' }],
    };
    const client = createOpsClient({
      fetch: async () =>
        new Response(JSON.stringify(body), {
          status: 409,
          headers: { 'Content-Type': 'application/problem+json' },
        }),
      getCsrf: () => 'tokenone',
      setCsrf: () => {},
      onSessionEnded: vi.fn(),
      requestStepUp: async () => false,
    });
    const refused = await client.post('/businesses/b/looks/l/end').catch((e: unknown) => e);
    expect(businessProblemWords(refused)).toBe('This look has ended. Start a new one if you still need it.');
  });
});
