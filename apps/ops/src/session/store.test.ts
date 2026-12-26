// Ending a session reaches everything that still holds it: the open authenticator prompt and the other tabs
// (M17-05 review). Plain node: its BroadcastChannel joins instances in one process like tabs of one origin.
import { afterEach, describe, expect, it } from 'vitest';
import { stepUp } from './step-up';
import { type Me, session } from './store';

const ME: Me = {
  operatorId: 'op-one',
  role: 'support',
  sessionExpiresAt: '2026-12-26T12:00:00Z',
  idleExpiresAt: '2026-12-26T10:30:00Z',
  stepUpValidUntil: null,
  csrfToken: 'csrf-token-abc',
};

const otherTab = () => {
  const ch = new BroadcastChannel('crm-ops-activity');
  (ch as BroadcastChannel & { unref?: () => void }).unref?.();
  const seen: unknown[] = [];
  ch.onmessage = (e: MessageEvent) => seen.push(e.data);
  return { ch, seen };
};
const settle = () => new Promise((r) => setTimeout(r, 50));
const opened: BroadcastChannel[] = [];

afterEach(() => {
  for (const ch of opened.splice(0)) ch.close();
  if (session.get()) session.clear(null, 'other_tab');
});

describe('session end', () => {
  it('closes an open authenticator prompt, so the waiting request fails as cancelled', async () => {
    session.set(ME);
    const answer = stepUp.request();
    session.clear('session_ended');
    await expect(answer).resolves.toBe(false);
    expect(stepUp.isOpen()).toBe(false);
  });

  it('tells the other tabs on sign-out, and a word from another tab signs this one out without echoing it', async () => {
    const tab = otherTab();
    opened.push(tab.ch);
    session.set(ME);
    session.clear('signed_out');
    await settle();
    expect(tab.seen).toEqual([{ kind: 'signed_out' }]);

    tab.seen.length = 0;
    session.set(ME);
    tab.ch.postMessage({ kind: 'signed_out' });
    await settle();
    expect(session.get()).toBeNull();
    expect(session.csrf()).toBeNull();
    expect(session.takeReason()).toBe('signed_out');
    expect(tab.seen).toEqual([]);
  });
});
