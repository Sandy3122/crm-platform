// UI0-09: clearClientState empties the query cache, the session and every registered store, and tells the
// other tabs (logout, tenant switch, ended session; later lock-and-switch).
// M8-12 review, low: forgetCachedRecords is the erasure's half of the same job - every cached answer goes,
// because an erased person's name can be in any of them, but the session and the drafts stay.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const posted: unknown[] = [];
const listeners: ((e: { data: unknown }) => void)[] = [];
class FakeChannel {
  postMessage(m: unknown) {
    posted.push(m);
  }
  addEventListener(_type: string, fn: (e: { data: unknown }) => void) {
    listeners.push(fn);
  }
}
vi.stubGlobal('BroadcastChannel', FakeChannel);

const { clearClientState, forgetCachedRecords, listenForClears, registerClearable } = await import('./clear');
const { queryClient } = await import('./query');
const { sessionStore } = await import('./session');

afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  posted.length = 0;
});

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

describe('forgetCachedRecords (a Contact was erased)', () => {
  it('drops EVERY cached answer, not only the erased record, and keeps the session and the drafts', () => {
    // the erased person's name can be in any of these: their own record, the Leads list, a search page, a thread
    queryClient.setQueryData(['contacts', 'c-1'], { id: 'c-1' });
    queryClient.setQueryData(['inquiries'], [{ id: 'i-1', contact_id: 'c-1' }]);
    queryClient.setQueryData(['search', 'contact'], [{ id: 'c-1' }]);
    const session = { tenantId: 't', expiresAt: '', csrfToken: 'tok' };
    sessionStore.set(session);
    const draft = new Map([['note', 'synthetic draft']]);
    const unregister = registerClearable(() => draft.clear());

    forgetCachedRecords();

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    // an erasure is not a sign-out, and the review list the erase screen is about to show is a registered store
    expect(sessionStore.get()).toEqual(session);
    expect(draft.size).toBe(1);
    expect(posted).toEqual(['records-erased']); // ids are not in the message either
    unregister();
  });

  it('another tab that erased somebody clears this tab too, without signing it out', () => {
    const signedOut: string[] = [];
    listenForClears(() => signedOut.push('out'));
    const deliver = (data: unknown) => {
      for (const fn of listeners) fn({ data });
    };
    queryClient.setQueryData(['contacts', 'c-2'], { id: 'c-2' });
    sessionStore.set({ tenantId: 't', expiresAt: '', csrfToken: 'tok' });

    deliver('records-erased');

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(sessionStore.get()).not.toBeNull(); // still signed in, still on the same screen
    expect(signedOut).toEqual([]);
    expect(posted).toEqual([]); // and it does not tell the other tabs again (no message storm)

    // the other message is still a sign-out: one listener, two meanings, and they must not blur
    deliver('cleared');
    expect(sessionStore.get()).toBeNull();
    expect(signedOut).toEqual(['out']);
  });
});
