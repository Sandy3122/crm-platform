// Whole seconds left until a fixed moment (a resend wait). One interval counts to the fixed time, so a delayed or
// throttled tick never stretches the wait. `until` is `Date.now()` plus the wait, or 0 for "no wait".
import { useEffect, useState } from 'react';

export function useSecondsLeft(until: number): number {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!until) {
      setLeft(0);
      return;
    }
    const tick = () => {
      const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) clearInterval(timer);
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
  }, [until]);
  return left;
}
