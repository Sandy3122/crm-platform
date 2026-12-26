// The window of rows for DataTable (components/patterns/data-table.tsx), as a small hook of our own.
//
// What the table asks of it, and nothing more (written down when it replaced `@tanstack/react-virtual`, M16-19):
//   * every row has ONE fixed height (`rowHeight`: comfortable or compact density), never measured;
//   * the rows are drawn from `first` to `last`, with 8 rows more on each side (`overscan`), and two spacer rows
//     (`padStart`, `padEnd`) stand for the others, so the table stays a real <table> (header, sticky head, screen readers);
//   * the scroll place is that of ONE element (the table's own box), read from `scrollTop` and its height from
//     `clientHeight`; the page has a vertical list only, so right-to-left changes nothing here;
//   * `scrollToIndex(i)` moves the least that shows row i, like the library's default (`align: 'auto'`): nothing when it
//     is inside, up when it is above, down when it is below, and to the very end for the last row; the table then
//     focuses the row (the row may have been outside the window a moment before: it is drawn at once, the focus is set
//     one frame later by the table);
//   * the box is measured when it appears and when it is resized (ResizeObserver); the number of rows may change at
//     any time (a page is added, a filter, a sort): the scroll place is never touched by the hook except by
//     `scrollToIndex`, so adding a page does not move what the person sees;
//   * the row count for screen readers is the table's own `aria-rowcount`, not this hook's.
// Not needed, so not here: measured or changing row heights, horizontal windows, several columns of items, smooth
// scrolling, a window on the page itself.
import { type RefCallback, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

interface View {
  top: number;
  size: number;
}

/** The first and last row to draw (overscan included), or null when nothing can be seen (no rows, or a box of no height). */
export function windowOf(
  top: number,
  size: number,
  count: number,
  rowHeight: number,
  overscan: number,
): [number, number] | null {
  if (count === 0 || size === 0) return null;
  const last = count - 1;
  const first = Math.max(0, Math.min(last, Math.floor(top / rowHeight)));
  const end = Math.max(first, Math.min(last, Math.ceil((top + size) / rowHeight) - 1));
  return [Math.max(first - overscan, 0), Math.min(end + overscan, last)];
}

/** Where to scroll so row `index` is seen with the least movement; null when it already is. Same rule as the library's `auto`. */
export function offsetFor(
  index: number,
  top: number,
  size: number,
  count: number,
  rowHeight: number,
  maxTop: number,
): number | null {
  const i = Math.max(0, Math.min(index, count - 1));
  const start = i * rowHeight;
  const end = start + rowHeight;
  const clamp = (n: number) => Math.max(Math.min(maxTop, n), 0);
  if (end >= top + size) return i === count - 1 ? clamp(maxTop) : clamp(end - size);
  if (start <= top) return clamp(start);
  return null;
}

export interface FixedRows {
  /** Put on the scrolling box. */
  ref: RefCallback<HTMLElement>;
  /** The scrolling box, once it is on the page. */
  element: () => HTMLElement | null;
  /** Rows to draw, `first` to `last` including both; none when `first` is above `last`. */
  first: number;
  last: number;
  /** Height of the rows left out above and below. */
  padStart: number;
  padEnd: number;
  scrollToIndex: (index: number) => void;
}

export function useFixedRows({
  count,
  rowHeight,
  overscan,
}: {
  count: number;
  rowHeight: number;
  overscan: number;
}): FixedRows {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<View>({ top: 0, size: 0 });
  const latest = useRef({ count, rowHeight, overscan });
  latest.current = { count, rowHeight, overscan };
  const seen = useRef<View>({ top: 0, size: 0 });
  const elRef = useRef<HTMLElement | null>(null);
  elRef.current = el;
  const element = useCallback(() => elRef.current, []);

  const read = useCallback((box: HTMLElement, sync: boolean) => {
    const next = { top: box.scrollTop, size: box.clientHeight };
    const { count: n, rowHeight: h, overscan: o } = latest.current;
    const a = windowOf(seen.current.top, seen.current.size, n, h, o);
    const b = windowOf(next.top, next.size, n, h, o);
    if (a && b && a[0] === b[0] && a[1] === b[1]) return;
    if (!a && !b) return;
    seen.current = next;
    // while scrolling the rows are drawn before the next paint, so a fast scroll never shows a blank gap
    if (sync) flushSync(() => setView(next));
    else setView(next);
  }, []);

  useLayoutEffect(() => {
    if (!el) return;
    read(el, false);
    const onScroll = () => read(el, true);
    el.addEventListener('scroll', onScroll, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => read(el, false));
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [el, read]);

  // the rows or their height changed: the box may now be scrolled somewhere else than the window was drawn for
  // biome-ignore lint/correctness/useExhaustiveDependencies: count and rowHeight are the reason to read again
  useLayoutEffect(() => {
    if (el) read(el, false);
  }, [el, read, count, rowHeight]);

  const scrollToIndex = useCallback(
    (index: number) => {
      const box = el;
      const { count: n, rowHeight: h } = latest.current;
      if (!box || n === 0) return;
      const to = offsetFor(
        index,
        box.scrollTop,
        box.clientHeight,
        n,
        h,
        Math.max(box.scrollHeight - box.clientHeight, 0),
      );
      if (to !== null) box.scrollTo({ top: to });
    },
    [el],
  );

  const range = windowOf(view.top, view.size, count, rowHeight, overscan);
  const [first, last] = range ?? [0, -1];
  return {
    ref: setEl,
    element,
    first,
    last,
    padStart: range ? first * rowHeight : 0,
    padEnd: range ? (count - 1 - last) * rowHeight : 0,
    scrollToIndex,
  };
}
