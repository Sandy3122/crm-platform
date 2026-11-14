// Puts focus on a field when a dialog that opens over the booking sheet has appeared (M2-12). `autoFocus` alone is not
// enough there: the dialog is a second modal over the sheet, and the field is not focusable while the dialog is still
// entering, so the browser leaves focus on the button that opened it. This waits until the entering transition is over
// (the same look as records/focus.ts), then moves focus, but only if it is not already inside the dialog (a person who
// already moved on is not pulled back).
import { type RefObject, useEffect } from 'react';

export function useFocusFirst(scope: RefObject<HTMLElement | null>, selector: string): void {
  useEffect(() => {
    let tries = 0;
    let id = 0;
    const look = () => {
      const root = scope.current;
      if (!root) return;
      if (root.closest('[data-entering]') && tries++ < 20) {
        id = window.setTimeout(look, 50);
        return;
      }
      if (!root.contains(document.activeElement)) root.querySelector<HTMLElement>(selector)?.focus();
    };
    id = window.setTimeout(look, 0);
    return () => window.clearTimeout(id);
  }, [scope, selector]);
}
