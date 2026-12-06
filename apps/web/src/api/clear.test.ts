// UI0-09: clearClientState empties the query cache, the session and every registered store, and tells the
// other tabs (logout, tenant switch, ended session; later lock-and-switch).
// M8-12 review, low: forgetCachedRecords is the erasure's half of the same job - every cached answer goes,
// because an erased person's name can be in any of them, but the session and the drafts stay.
import { QueryObserver } from '@tanstack/react-query';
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
    // nothing was being watched here, so every answer was inactive and all of them went. The case that matters
    // for a screen on display is the next test.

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

describe('a screen that is ON DISPLAY when somebody is erased', () => {
  // UI review 2026-12-06, proved in a browser: queryClient.clear() empties the cache but tells no screen that is
  // already drawn, so a second tab went on showing an erased person's name and phone for as long as nobody
  // navigated. The two tests above cannot catch that: an answer nobody is watching is dropped either way.
  const watch = (key: string, answer: () => Promise<unknown>) => {
    const observer = new QueryObserver(queryClient, {
      queryKey: [key],
      queryFn: answer,
      staleTime: 60_000, // would never refetch on its own: only an explicit refetch can bring it back
      retry: false,
    });
    // every state the screen was actually drawn in, not only the one it ended on: "no skeleton while it waits" is
    // a claim about the middle of the wait, and an assertion made afterwards cannot see it
    const drawn: string[] = [];
    const unsubscribe = observer.subscribe((r) => drawn.push(r.status));
    return { observer, drawn, unsubscribe };
  };

  it('reads again instead of keeping the erased person, and is not reset to pending', async () => {
    let answers = 0;
    const { observer, drawn, unsubscribe } = watch('leads', () => {
      answers += 1;
      return Promise.resolve([{ id: 'c-1', name: `answer ${answers}` }]);
    });
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('success'));
    drawn.length = 0; // from here on, only what the erasure did

    await forgetCachedRecords();

    expect(answers).toBe(2); // it asked the API again
    // and it was never put back to pending on the way, so the screen showed no skeleton, a sheet drawn inside it
    // is not unmounted, and nothing somebody was in the middle of typing is lost
    expect(drawn).not.toContain('pending');
    expect(observer.getCurrentResult().status).toBe('success');
    unsubscribe();
  });

  it('does not let a read that was already in flight land the erased person on the screen afterwards', async () => {
    // the dangerous order: the screen asked for the list BEFORE the erasure, so the answer on its way can still
    // name the person. If that answer is allowed to land after our refetch, the screen shows the erased name and
    // nothing will ever read again (staleTime). So the in-flight read is cancelled first, then re-asked.
    const answers: string[] = [];
    let release: ((v: unknown) => void) | undefined;
    const { observer, unsubscribe } = watch('inquiries-in-flight', () => {
      const nth = answers.length;
      answers.push(nth === 0 ? 'the erased person' : 'without them');
      return nth === 0
        ? new Promise((resolve) => {
            release = resolve;
          }).then(() => [{ id: 'c-1', name: 'the erased person' }])
        : Promise.resolve([{ id: 'c-2', name: 'somebody else' }]);
    });
    await vi.waitFor(() => expect(answers).toHaveLength(1));

    const erased = forgetCachedRecords();
    release?.({}); // the first read comes back, erased person and all, while the erasure is being handled
    await erased;

    expect(answers).toHaveLength(2); // it was re-asked
    const rows = observer.getCurrentResult().data as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual(['somebody else']); // and the erased name is not what is on screen
    unsubscribe();
  });
});
