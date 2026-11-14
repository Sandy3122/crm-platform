// The Calendar's one source of "now" (M2-10): the screen asks for the current instant here, never with `new Date()`
// in render code, so a test can pin the time and "today" is always worked out on the Location's clock from one
// instant. The browser's own zone plays no part: the instant is turned into a date by calendar-math.ts.
import { useEffect, useState } from 'react';

export const nowMs = (): number => Date.now();
/** An instant (milliseconds) as the ISO text the date helpers take. */
export const isoOf = (ms: number): string => new Date(ms).toISOString();
/** An instant as a Date, for the zone-name helper. */
export const dateOf = (ms: number): Date => new Date(ms);

/** The current instant, refreshed every `everyMs` (the line that marks "now" moves, and midnight rolls "today"). */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(nowMs);
  useEffect(() => {
    const id = window.setInterval(() => setNow(nowMs()), everyMs);
    return () => window.clearInterval(id);
  }, [everyMs]);
  return now;
}

/** True while the window matches the media query (the calendar shows one resource at a time on phones and tablets). */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}
