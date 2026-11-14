// Moving a booking by dragging its block (M2-11). The gesture comes from React Aria's `useMove` (imported by the block;
// only its pointer handler is used), which reports pointer movement for mouse and pen. Everything else is here:
// - Not the keyboard: arrow keys in the grid scroll it and never move a booking (the block does not use useMove's
//   key handler, and moves of pointerType "keyboard" are ignored here). The Move dialog is the keyboard and
//   single-pointer way to do the same (WCAG 2.2, 2.5.7); drag is never the only way.
// - Not touch: a touch on a block has to be able to scroll the grid, so touch (and any coarse-pointer device) does not
//   drag. The press still opens the sheet. Pen is allowed but UNTESTED (a pen on a tablet may pan the grid instead of
//   dragging, because the blocks set no `touch-action`): the Move dialog is the way there.
// - A drag starts after the pointer has moved 4 px; a plain press (or a slip of a pixel or two) opens the sheet as it
//   always did. After a real drag the press that follows is swallowed (`consumePress`).
// - The drop target is found by hit-testing the element under the pointer for `data-column-key` (grid.tsx), never by
//   x-maths, so right-to-left, a scrolled grid and a changed column width need nothing. Day view: the booking's own
//   column only (a reschedule cannot change the resource). Week view: any day of the week, same resource.
// - The block does not move while dragging: a dashed outline shows where it would land, with the time written in it,
//   in the target column; over anything that is not a target the cursor says "not allowed" and a drop sends nothing.
// - Near the edge of the scrolling grid it scrolls by itself. Escape, a cancelled pointer, the window losing focus, a
//   context menu and a hidden tab stop the drag (and the scrolling) for good: a pointer-up that never arrives must not
//   leave the screen unable to drag again.
// - The write itself is the screen's (`commit`): this hook only decides what to ask for. While it runs the outline
//   stays, marked pending, and the block cannot be dragged again.
import type { RefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Place } from '@/lib/format';
import { t } from '@/records/t';
import type { BlockDrag, BlockView } from './booking-block';
import {
  type DropTarget,
  edgeScroll,
  type LocalDate,
  type MinuteRange,
  movedStart,
  resolveTarget,
  startInstant,
} from './calendar-math';
import { clockText } from './time-text';

/** How far the pointer has to travel before a press becomes a drag. */
export const DRAG_THRESHOLD_PX = 4;

const labelOf = (target: DropTarget, place: Place): string =>
  t('calendar.drag.range', '{from} – {to}', {
    from: clockText(target.startMin, place),
    to: clockText(target.endMin, place),
  });

export interface DragView {
  sourceId: string;
  /** where it would land; null over anything that is not a place it can go */
  target: (DropTarget & { label: string }) | null;
  /** the request is running */
  pending: boolean;
}

export interface DragApi extends BlockDrag {
  view: DragView | null;
  /** true (once) for the press that ends a drag, so it opens nothing */
  consumePress: (pointerType: string) => boolean;
}

interface Session {
  block: BlockView;
  columnKey: string;
  sourceDate: LocalDate;
  x: number;
  y: number;
  /** where the press began, to tell a drag from a press by the distance travelled */
  startX: number;
  startY: number;
  grabMin: number;
  moved: boolean;
  cancelled: boolean;
  target: DropTarget | null;
  /** starts the edge-scroll loop (once the drag has really begun) */
  loop: () => void;
  stop: () => void;
}

export function useBlockDrag(o: {
  view: 'day' | 'week';
  /** the first (Day: the only) date on screen */
  firstDay: LocalDate;
  zone: string;
  place: Place;
  axis: MinuteRange;
  step: number;
  regionRef: RefObject<HTMLElement | null>;
  /** off: coarse pointer, nothing loaded, or a move already running */
  enabled: boolean;
  /** send the move; resolves true when it was made */
  commit: (move: {
    bookingId: string;
    date: LocalDate;
    startMin: number;
    startsAt: string | null;
  }) => Promise<boolean>;
}): DragApi {
  const [view, setView] = useState<DragView | null>(null);
  const session = useRef<Session | null>(null);
  const swallow = useRef(false);
  const latest = useRef(o);
  latest.current = o;

  const show = useCallback((next: DragView | null) => {
    setView((prev) =>
      prev === next ||
      (prev &&
        next &&
        prev.sourceId === next.sourceId &&
        prev.pending === next.pending &&
        prev.target?.columnKey === next.target?.columnKey &&
        prev.target?.startMin === next.target?.startMin)
        ? prev
        : next,
    );
  }, []);

  /** Where the pointer is now: the column under it and the start that gives. Run on every move and every scroll step. */
  const refresh = useCallback(() => {
    const s = session.current;
    if (!s?.moved || s.cancelled) return;
    const c = latest.current;
    const column = document.elementFromPoint(s.x, s.y)?.closest<HTMLElement>('[data-column-key]') ?? null;
    let target: DropTarget | null = null;
    if (column) {
      const box = column.getBoundingClientRect();
      const durationMin = s.block.endMin - s.block.startMin;
      target = resolveTarget({
        view: c.view,
        sourceKey: s.columnKey,
        sourceDate: s.sourceDate,
        hitKey: column.dataset.columnKey ?? null,
        startMin: movedStart({
          pointerY: s.y,
          columnTop: box.top,
          columnHeight: box.height,
          grabMin: s.grabMin,
          durationMin,
          axis: c.axis,
          step: c.step,
        }),
        durationMin,
      });
    }
    s.target = target;
    // dropped where it started: nothing to show and nothing to send
    const same = !!target && target.date === s.sourceDate && target.startMin === s.block.startMin;
    show({
      sourceId: s.block.bookingId,
      pending: false,
      target: target && !same ? { ...target, label: labelOf(target, c.place) } : null,
    });
  }, [show]);

  const press: DragApi['press'] = useCallback(
    (block, columnKey, e) => {
      const c = latest.current;
      if (!c.enabled || session.current || e.button !== 0) return false;
      if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return false;
      const element = e.currentTarget;
      const column = element.closest<HTMLElement>('[data-column-key]');
      if (!column) return false;
      swallow.current = false;
      const box = column.getBoundingClientRect();
      const span = c.axis.to - c.axis.from;
      const pxPerMin = box.height / span;
      const duration = block.endMin - block.startMin;
      const grabMin = pxPerMin > 0 ? (e.clientY - element.getBoundingClientRect().top) / pxPerMin : 0;

      let frame = 0;
      const tick = () => {
        const s = session.current;
        const region = latest.current.regionRef.current;
        if (!s?.moved || s.cancelled || !region) return;
        const header = region.querySelector('[data-grid-header]');
        const scroll = edgeScroll({ x: s.x, y: s.y }, region.getBoundingClientRect(), {
          edge: 40,
          max: 18,
          topInset: header?.getBoundingClientRect().height ?? 0,
        });
        if (scroll.dx !== 0 || scroll.dy !== 0) {
          region.scrollBy({ left: scroll.dx, top: scroll.dy, behavior: 'instant' });
          refresh();
        }
        frame = requestAnimationFrame(tick);
      };
      const cancel = () => {
        const s = session.current;
        if (!s) return;
        s.cancelled = true;
        cancelAnimationFrame(frame);
        show(null);
      };
      const onKey = (k: KeyboardEvent) => {
        if (k.key === 'Escape') cancel();
      };
      // the pointer-up may never come (the window lost focus, a context menu opened, the tab was hidden): end for good
      const abort = () => {
        if (session.current !== mine) return;
        cancel();
        mine.stop();
        session.current = null;
        swallow.current = false;
      };
      const hidden = () => {
        if (document.hidden) abort();
      };
      // useMove reports the end only when the pointer moved. A press that never moved (an ordinary click) ends here,
      // a turn later: by then `end` has already closed a real drag, so this only cleans up the press that went nowhere
      const released = () => {
        window.setTimeout(() => {
          if (session.current !== mine) return;
          mine.stop();
          session.current = null;
          swallow.current = false;
        }, 0);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('blur', abort);
      window.addEventListener('contextmenu', abort);
      document.addEventListener('visibilitychange', hidden);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('pointerup', released);
      window.addEventListener('pointercancel', released);
      const mine: Session = {
        block,
        columnKey,
        sourceDate: c.view === 'week' ? columnKey : c.firstDay,
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        grabMin: Math.min(Math.max(grabMin, 0), duration),
        moved: false,
        cancelled: false,
        target: null,
        loop: () => {
          frame = requestAnimationFrame(tick);
        },
        stop: () => {
          cancelAnimationFrame(frame);
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('blur', abort);
          window.removeEventListener('contextmenu', abort);
          document.removeEventListener('visibilitychange', hidden);
          window.removeEventListener('pointercancel', cancel);
          window.removeEventListener('pointerup', released);
          window.removeEventListener('pointercancel', released);
        },
      };
      session.current = mine;
      return true;
    },
    [refresh, show],
  );

  const move: DragApi['move'] = useCallback(
    (e) => {
      const s = session.current;
      if (!s || e.pointerType === 'keyboard' || s.cancelled) return;
      s.x += e.deltaX;
      s.y += e.deltaY;
      if (!s.moved) {
        if (Math.hypot(s.x - s.startX, s.y - s.startY) < DRAG_THRESHOLD_PX) return;
        s.moved = true;
        swallow.current = true;
        s.loop();
      }
      refresh();
    },
    [refresh],
  );

  const end: DragApi['end'] = useCallback(
    (e) => {
      const s = session.current;
      if (!s || e.pointerType === 'keyboard') return;
      session.current = null;
      s.stop();
      // the press that belongs to this pointer-up has already run (or never will): forget the flag next turn
      window.setTimeout(() => {
        swallow.current = false;
      }, 0);
      const target = s.target;
      const changed = !!target && !(target.date === s.sourceDate && target.startMin === s.block.startMin);
      if (s.cancelled || !s.moved || !target || !changed) {
        show(null);
        return;
      }
      const c = latest.current;
      show({
        sourceId: s.block.bookingId,
        pending: true,
        target: { ...target, label: labelOf(target, c.place) },
      });
      void c
        .commit({
          bookingId: s.block.bookingId,
          date: target.date,
          startMin: target.startMin,
          startsAt: startInstant(target.date, target.startMin, c.zone),
        })
        .finally(() => show(null));
    },
    [show],
  );

  // a drag in progress when the screen goes away stops with it
  useEffect(
    () => () => {
      session.current?.stop();
      session.current = null;
    },
    [],
  );

  const consumePress = useCallback((pointerType: string) => {
    if (pointerType === 'keyboard' || pointerType === 'virtual') return false;
    return swallow.current;
  }, []);

  return { view, press, move, end, consumePress };
}
