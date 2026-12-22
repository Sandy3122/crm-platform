// The one toast (a short notice in the bottom corner): project code on a tiny store (toast-store.ts), no library. It
// replaces sonner (M11-16 part C, to make room in the bundle). What the screens use is kept: `toast(text)`,
// `toast.success`, `toast.error`, `toast.info`, `toast.dismiss`, `{ duration, action }`.
// - Every toast stays queued until closed or expired; the last three are shown; one with an action never expires.
// - The region is a landmark ("Notifications"), marked as a top layer, so React Aria does not hide it from screen readers
//   while a dialog or sheet is open. Only the message text is a polite live region (a notice's buttons are not read
//   with it). The text is drawn at once and is the one copy in the page (so it is also what a person browsing finds);
//   a moment later a hidden space is added inside the region, and because the region is atomic, the whole message is
//   announced then: text in a region that already exists is announced, a region added with its text is not.
// - Keyboard: F6 or Alt+T moves focus into the notices; Escape closes the focused one; a closed notice gives focus back
//   to where it was before (never to the page body). Time stops while the pointer or the focus is on a notice.
// - The text carries `data-title` (the marker the browser specs wait on). Colour is never the only signal: each tone
//   has an icon.
import { i18n } from '@lingui/core';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { type FocusEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { add, dismiss, getShown, hold, subscribe, type ToastItem, type ToastOptions } from './toast-store';

export type { ToastOptions };

export const toast = Object.assign(
  (message: string, options?: ToastOptions) => add('default', message, options),
  {
    success: (message: string, options?: ToastOptions) => add('success', message, options),
    error: (message: string, options?: ToastOptions) => add('error', message, options),
    info: (message: string, options?: ToastOptions) => add('info', message, options),
    dismiss,
  },
);

const TONE = {
  success: { icon: CircleCheck, name: 'CircleCheck', color: 'text-[var(--color-success)]' },
  error: { icon: CircleAlert, name: 'CircleAlert', color: 'text-[var(--color-danger)]' },
  info: { icon: Info, name: 'Info', color: 'text-[var(--color-info)]' },
} as const;

/** How long the message is in the page before the hidden space that makes screen readers announce it is added. */
const SAY_AFTER_MS = 100;

/** Where focus was before it went into the notices; set when it enters from outside. */
let returnTo: HTMLElement | null = null;

function giveFocusBack(): void {
  if (returnTo?.isConnected) {
    returnTo.focus();
    return;
  }
  // the place it came from is gone: the page's main area, never the document body
  const main = document.querySelector<HTMLElement>('main, [role="main"]');
  if (!main) return;
  if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  main.focus({ preventScroll: true });
}

function Toast({ item }: { item: ToastItem }) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const [announced, setAnnounced] = useState(false);
  const node = useRef<HTMLLIElement>(null);
  useEffect(() => {
    hold(item.id, pointer || focus);
  }, [pointer, focus, item.id]);

  useEffect(() => {
    const timer = setTimeout(() => setAnnounced(true), SAY_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  const close = () => {
    const had = node.current?.contains(document.activeElement);
    dismiss(item.id);
    if (had) requestAnimationFrame(giveFocusBack);
  };
  const tone = item.tone === 'default' ? null : TONE[item.tone];
  return (
    <li
      ref={node}
      className="pointer-events-auto flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)] shadow-[var(--shadow-elevated)]"
      onMouseEnter={() => setPointer(true)}
      onMouseLeave={() => setPointer(false)}
      onFocus={() => setFocus(true)}
      onBlur={(e: FocusEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      {tone ? (
        <Icon icon={tone.icon} name={tone.name} className={`mt-0.5 size-4 shrink-0 ${tone.color}`} />
      ) : null}
      <span data-title aria-live="polite" aria-atomic="true" className="min-w-0 flex-1 py-0.5">
        {item.message}
        {announced ? <span className="sr-only">{'\u00A0'}</span> : null}
      </span>
      {item.action ? (
        <Button
          variant="outline"
          size="sm"
          onPress={() => {
            item.action?.onClick();
            close();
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
        onPress={close}
      >
        <Icon icon={X} name="X" className="size-4" />
      </Button>
    </li>
  );
}

export function Toaster() {
  const shown = useSyncExternalStore(subscribe, getShown, getShown);
  const region = useRef<HTMLElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.key === 'F6' || (e.altKey && e.code === 'KeyT'))) return;
      const first = region.current?.querySelector<HTMLElement>('button');
      if (!first) return; // nothing to read: the key does what it always did
      e.preventDefault();
      first.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return (
    <section
      ref={region}
      data-react-aria-top-layer
      aria-label={i18n._('toast.region', undefined, { message: 'Notifications' })}
      aria-keyshortcuts="F6 Alt+T"
      className="pointer-events-none fixed end-4 bottom-4 z-[60] w-[min(24rem,calc(100vw-2rem))]"
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
          returnTo = e.relatedTarget as HTMLElement | null;
      }}
    >
      <ol className="flex flex-col gap-2">
        {shown.map((item) => (
          <Toast key={item.id} item={item} />
        ))}
      </ol>
    </section>
  );
}
