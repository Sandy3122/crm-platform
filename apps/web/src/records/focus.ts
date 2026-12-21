// Where focus goes when a dialog or a sheet closes (M1-18c2, made reliable at the M10 close). The library gives focus
// back to the opener once the exit animation is over, in a frame of its own. Two things can go wrong around that:
// - the opener was replaced meanwhile (Complete became Reopen, the row that was unlinked is gone): focus would fall
//   to the page, so it goes to `fallback` instead;
// - our own look comes in the one-frame gap between the overlay leaving and the library's restore (a busy machine
//   stretches that frame). Focus is then on the page too, and the old code took it to the fallback (a row, a field),
//   after which the library saw focus elsewhere and no longer restored it: the opener never got it back.
// So the opener is remembered when the overlay opens, and when focus rests on the page it goes to the opener
// itself (what the library would do) and only to `fallback` when the opener is gone or cannot take focus.
import { useEffect, useRef } from 'react';

export function useFallbackFocus(open: boolean, fallback?: () => HTMLElement | null): void {
  const wasOpen = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const latest = useRef(fallback);
  latest.current = fallback;
  // Remember the opener in the render that opens the overlay: the overlay's own focus (set in a child effect of this
  // same commit) has not moved yet, so the active element is still the button that was pressed.
  if (open && !wasOpen.current) {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    // The library gives focus back once the exit animation is over, so look again until the overlay is gone: if focus
    // then rests on the page itself, it goes back to the opener, or to the fallback when the opener was replaced;
    // anywhere else is left alone.
    const target = opener.current;
    opener.current = null; // the next open remembers its own opener; do not hold a removed node until then
    let tries = 0;
    let id = 0;
    const look = () => {
      const active = document.activeElement;
      const leaving =
        Boolean(active?.closest('[data-exiting], [data-entering]')) ||
        document.querySelector('[data-exiting]');
      if (leaving && tries++ < 20) {
        id = window.setTimeout(look, 100);
        return;
      }
      if (active && active !== document.body) return;
      if (target?.isConnected) {
        target.focus();
        if (document.activeElement === target) return;
      }
      latest.current?.()?.focus();
    };
    id = window.setTimeout(look, 100);
    return () => window.clearTimeout(id);
  }, [open]);
}
