// The words the specs expect for a time left in the window (the platform clock is pinned, so they are exact).
/** `scenarioWindowText(320)` is "5 h 20 min left": whole hours, a space, minutes, "left" (minutes only under an hour). */
export function scenarioWindowText(minutesLeft: number): string {
  const h = Math.floor(minutesLeft / 60);
  const m = minutesLeft % 60;
  return h > 0 ? `${h} h ${m} min left` : `${m} min left`;
}
