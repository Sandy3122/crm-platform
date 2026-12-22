// The toast store (no React): every toast stays in the queue until it is closed or runs out; only the last MAX_SHOWN
// are on screen, and the others wait their turn (their time starts when they are shown). A toast with an action, or
// with no timeout, is never dropped. Time runs while a toast is shown and stops while it is held (pointer or focus);
// a held toast stays shown: a newer one takes the place of the oldest that is not held.

export type Tone = 'default' | 'success' | 'error' | 'info';

export interface ToastOptions {
  /** milliseconds; `Infinity` keeps it until closed. Default 5000, or until used or closed when it has an action. */
  duration?: number;
  action?: { label: string; onClick: () => void };
}

export interface ToastItem extends ToastOptions {
  id: number;
  message: string;
  tone: Tone;
}

export const MAX_SHOWN = 3;
export const DEFAULT_MS = 5000;
/** A runaway loop cannot grow the queue for ever: past this, the oldest notice that may expire is dropped. */
const MAX_QUEUED = 30;

const lifetime = (t: ToastItem): number => t.duration ?? (t.action ? Number.POSITIVE_INFINITY : DEFAULT_MS);
const isSticky = (t: ToastItem): boolean => !Number.isFinite(lifetime(t));

let items: ToastItem[] = [];
let shown: ToastItem[] = [];
let nextId = 1;
const held = new Set<number>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

/** The last MAX_SHOWN, except that a held toast (focus or pointer on it) stays in view: a newer one takes the place of the oldest that is not held. */
function visible(): ToastItem[] {
  const keep = items.filter((t) => held.has(t.id));
  let room = Math.max(MAX_SHOWN - keep.length, 0);
  const chosen = new Set(keep);
  for (let i = items.length - 1; i >= 0 && room > 0; i--) {
    const t = items[i];
    if (t && !chosen.has(t)) {
      chosen.add(t);
      room--;
    }
  }
  return items.filter((t) => chosen.has(t));
}

function sync(): void {
  const next = visible();
  // a new array only when what is shown changed, so the snapshot stays stable between changes
  if (next.length !== shown.length || next.some((t, i) => t !== shown[i])) shown = next;
  const showing = new Set(shown.map((t) => t.id));
  for (const [id, timer] of timers)
    if (!showing.has(id) || held.has(id)) {
      clearTimeout(timer);
      timers.delete(id);
    }
  for (const t of shown) {
    const ms = lifetime(t);
    if (held.has(t.id) || timers.has(t.id) || !Number.isFinite(ms)) continue;
    timers.set(
      t.id,
      setTimeout(() => dismiss(t.id), ms),
    );
  }
  for (const l of listeners) l();
}

export function add(tone: Tone, message: string, options: ToastOptions = {}): number {
  const id = nextId++;
  items = [...items, { ...options, id, message, tone }];
  if (items.length > MAX_QUEUED) {
    const drop = items.findIndex((t) => !isSticky(t));
    if (drop >= 0) items = items.filter((_, i) => i !== drop);
  }
  sync();
  return id;
}

/** One toast, or all of them when no id is given. */
export function dismiss(id?: number): void {
  items = id === undefined ? [] : items.filter((t) => t.id !== id);
  if (id === undefined) held.clear();
  else held.delete(id);
  sync();
}

/** The pointer or the keyboard focus is on a toast: its time stops until it is let go. */
export function hold(id: number, on: boolean): void {
  if (on === held.has(id)) return;
  if (on) held.add(id);
  else held.delete(id);
  sync();
}

export const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const getShown = (): ToastItem[] => shown;
/** Everything waiting, shown or not (for tests and the count of those still waiting). */
export const getQueued = (): ToastItem[] => items;
