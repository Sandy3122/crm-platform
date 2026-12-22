import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { add, DEFAULT_MS, dismiss, getQueued, getShown, hold, MAX_SHOWN } from './toast-store';

describe('toast store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    dismiss();
    vi.useRealTimers();
  });
  const texts = () => getShown().map((t) => t.message);

  it('shows the last three and queues the rest; closing one brings the next into view', () => {
    for (const m of ['a', 'b', 'c', 'd', 'e']) add('default', m);
    expect(MAX_SHOWN).toBe(3);
    expect(texts()).toEqual(['c', 'd', 'e']);
    expect(getQueued()).toHaveLength(5); // none was thrown away
    dismiss(getShown()[2]?.id);
    expect(texts()).toEqual(['b', 'c', 'd']);
  });

  it('a toast with an action or no timeout is never dropped, however many come after it', () => {
    add('default', 'update', { action: { label: 'Reload', onClick: () => undefined } });
    add('info', 'forever', { duration: Number.POSITIVE_INFINITY });
    for (let i = 0; i < 60; i++) add('default', `n${i}`);
    const kept = getQueued().map((t) => t.message);
    expect(kept).toContain('update');
    expect(kept).toContain('forever');
    vi.advanceTimersByTime(60 * DEFAULT_MS);
    expect(
      getQueued()
        .map((t) => t.message)
        .sort(),
    ).toEqual(['forever', 'update']);
  });

  it('a notice leaves after its time, and its time stops while it is held by the pointer or the focus', () => {
    const id = add('success', 'saved');
    hold(id, true);
    vi.advanceTimersByTime(DEFAULT_MS * 3);
    expect(texts()).toEqual(['saved']);
    hold(id, false);
    vi.advanceTimersByTime(DEFAULT_MS - 1);
    expect(texts()).toEqual(['saved']);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual([]);
  });

  it('a queued notice starts its time when it is shown, not before', () => {
    add('default', 'first', { duration: 1000 });
    add('default', 'x');
    add('default', 'y');
    add('default', 'z'); // pushes "first" out of view
    vi.advanceTimersByTime(5000);
    expect(getQueued().map((t) => t.message)).toContain('first');
  });

  it('a toast that holds the focus stays in view when a fourth arrives; the oldest one not held waits instead', () => {
    const first = add('default', 'a');
    add('default', 'b');
    add('default', 'c');
    hold(first, true); // the focus is on the oldest
    add('default', 'd');
    expect(texts()).toEqual(['a', 'c', 'd']);
    hold(first, false);
    expect(texts()).toEqual(['b', 'c', 'd']);
  });
});
