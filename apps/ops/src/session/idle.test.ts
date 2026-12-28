import { describe, expect, it } from 'vitest';
import { IDLE_MS, idlePhase, KEEPALIVE_MS, needsKeepAlive, WARN_MS } from './idle.ts';

describe('idle sign-out', () => {
  const t0 = 1_000_000;
  it('warns two minutes before the 30 minutes are over, then signs out', () => {
    expect(idlePhase(t0 + IDLE_MS - WARN_MS - 1, t0)).toEqual({ kind: 'active' });
    expect(idlePhase(t0 + IDLE_MS - WARN_MS, t0)).toEqual({ kind: 'warning', secondsLeft: 120 });
    expect(idlePhase(t0 + IDLE_MS - 500, t0)).toEqual({ kind: 'warning', secondsLeft: 1 });
    expect(idlePhase(t0 + IDLE_MS, t0)).toEqual({ kind: 'expired' });
  });
  it('touches the server at most every five minutes while active', () => {
    expect(needsKeepAlive(t0 + KEEPALIVE_MS - 1, t0)).toBe(false);
    expect(needsKeepAlive(t0 + KEEPALIVE_MS, t0)).toBe(true);
  });
});
