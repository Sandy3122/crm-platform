// Where focus goes when the button that opened a dialog or a sheet is gone by the time it closes (M1-18c2). The
// library gives focus back to the opener; when that button was replaced meanwhile (Complete became Reopen, the row
// that was unlinked is gone) focus would fall to the page, so after the close it is put on `fallback` instead.
import { useEffect, useRef } from 'react';

export function useFallbackFocus(open: boolean, fallback?: () => HTMLElement | null): void {
  const wasOpen = useRef(false);
  const latest = useRef(fallback);
  latest.current = fallback;
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    // The library gives focus back once the exit animation is over, so look again until the overlay is gone: if focus
    // then rests on the page itself (the opener was replaced), it goes to the fallback; anywhere else is left alone.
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
      if (!active || active === document.body) latest.current?.()?.focus();
    };
    id = window.setTimeout(look, 100);
    return () => window.clearTimeout(id);
  }, [open]);
}
