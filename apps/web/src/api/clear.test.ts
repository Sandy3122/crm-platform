// UI0-09: clearClientState empties the query cache, the session and every registered store, and tells the
// other tabs (logout, tenant switch, ended session; later lock-and-switch).
import { afterAll, describe, expect, it, vi } from 'vitest';

const posted: unknown[] = [];
class FakeChannel {
  postMessage(m: unknown) {
    posted.push(m);
  }
  addEventListener() {}
}
vi.stubGlobal('BroadcastChannel', FakeChannel);

const { clearClientState, registerClearable } = await import('./clear');
const { queryClient } = await import('./query');
const { sessionStore } = await import('./session');

afterAll(() => vi.unstubAllGlobals());

describe('clearClientState', () => {
  it('forgets cached records, the session and drafts, and tells the other tabs', () => {
    queryClient.setQueryData(['patients', 'p-1'], { id: 'p-1' });
    queryClient.setQueryData(['locations'], []); // lookups of records/lookups.ts live in the same cache
    queryClient.setQueryData(['inquiry-stages'], []);
    sessionStore.set({ tenantId: 't', expiresAt: '', csrfToken: 'tok' });
    const draft = new Map([['note', 'synthetic draft']]);
    const unregister = registerClearable(() => draft.clear());

    clearClientState();

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(sessionStore.get()).toBeNull();
    expect(draft.size).toBe(0);
    expect(posted).toEqual(['cleared']); // no data in the message
    unregister();
  });
});
