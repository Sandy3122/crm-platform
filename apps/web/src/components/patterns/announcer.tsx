// A polite live region for a message that no focus move will read: a refused or empty code submitted with Enter leaves
// focus in the Code input, so the field's own error text is silent. The region is in the page from the first render
// (a live region added together with its text is not announced), is hidden from sight only, and is emptied before each
// message, so the same refusal twice in a row is announced twice. Used by the sign-in and signup pages.
import { type ReactElement, useCallback, useEffect, useRef, useState } from 'react';

const GAP_MS = 100;

export function useAnnouncer(): { announce: (message: string) => void; region: ReactElement } {
  const [text, setText] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const announce = useCallback((message: string) => {
    clearTimeout(timer.current);
    setText('');
    timer.current = setTimeout(() => setText(message), GAP_MS);
  }, []);
  const region = (
    <div data-announcer aria-live="polite" aria-atomic="true" className="sr-only">
      {text}
    </div>
  );
  return { announce, region };
}
