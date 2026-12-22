// The one toast (a short notice in the bottom corner): project code on a tiny store, no library. It replaces sonner
// (M11-16 part C, to make room in the bundle). What the screens use is kept: `toast(text)`, `toast.success`,
// `toast.error`, `toast.info`, `{ duration, action }`. A toast with an action stays until it is used or closed; any
// other leaves after a few seconds and stays while the pointer or the keyboard focus is on it. The region is a polite
// live region that exists before the first toast, so a screen reader announces each one. The text carries `data-title`
// (the marker the browser specs wait on). Colour is never the only signal: each tone has an icon.
import { i18n } from '@lingui/core';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';

type Tone = 'default' | 'success' | 'error' | 'info';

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

const MAX_SHOWN = 3;
const DEFAULT_MS = 5000;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

function add(tone: Tone, message: string, options: ToastOptions = {}): number {
  const id = nextId++;
  items = [...items, { ...options, id, message, tone }].slice(-MAX_SHOWN);
  emit();
  return id;
}

/** One toast, or all of them when no id is given. */
function dismiss(id?: number): void {
  items = id === undefined ? [] : items.filter((t) => t.id !== id);
  emit();
}

export const toast = Object.assign(
  (message: string, options?: ToastOptions) => add('default', message, options),
  {
    success: (message: string, options?: ToastOptions) => add('success', message, options),
    error: (message: string, options?: ToastOptions) => add('error', message, options),
    info: (message: string, options?: ToastOptions) => add('info', message, options),
    dismiss,
  },
);

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const snapshot = () => items;

const TONE = {
  success: { icon: CircleCheck, name: 'CircleCheck', color: 'text-[var(--color-success)]' },
  error: { icon: CircleAlert, name: 'CircleAlert', color: 'text-[var(--color-danger)]' },
  info: { icon: Info, name: 'Info', color: 'text-[var(--color-info)]' },
} as const;

function Toast({ item }: { item: ToastItem }) {
  const [held, setHeld] = useState(false);
  const ms = item.duration ?? (item.action ? Number.POSITIVE_INFINITY : DEFAULT_MS);
  useEffect(() => {
    if (held || !Number.isFinite(ms)) return;
    const timer = setTimeout(() => dismiss(item.id), ms);
    return () => clearTimeout(timer);
  }, [held, ms, item.id]);

  const tone = item.tone === 'default' ? null : TONE[item.tone];
  return (
    <li
      className="pointer-events-auto flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)] shadow-[var(--shadow-elevated)]"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      {tone ? (
        <Icon icon={tone.icon} name={tone.name} className={`mt-0.5 size-4 shrink-0 ${tone.color}`} />
      ) : null}
      <span data-title className="min-w-0 flex-1 py-0.5">
        {item.message}
      </span>
      {item.action ? (
        <Button
          variant="outline"
          size="sm"
          onPress={() => {
            item.action?.onClick();
            dismiss(item.id);
          }}
        >
          {item.action.label}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="icon"
        className="size-7 shrink-0"
        aria-label={i18n._('toast.close', undefined, { message: 'Close notification' })}
        onPress={() => dismiss(item.id)}
      >
        <Icon icon={X} name="X" className="size-4" />
      </Button>
    </li>
  );
}

export function Toaster() {
  const shown = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <section
      aria-label={i18n._('toast.region', undefined, { message: 'Notifications' })}
      className="pointer-events-none fixed end-4 bottom-4 z-[60] w-[min(24rem,calc(100vw-2rem))]"
    >
      <ol aria-live="polite" className="flex flex-col gap-2">
        {shown.map((item) => (
          <Toast key={item.id} item={item} />
        ))}
      </ol>
    </section>
  );
}
