// Leaving a page with work that is not saved (M16-08d). While `dirty`, a move inside the app to another page and a
// reload or a closed tab ask first. The app asks with its own dialog (`blocked`, `stay`, `leave`); the browser's own
// question (`beforeunload`) is the one thing a page cannot word, and it cannot be shown any text at all.
// With no session (it ended), nothing is asked: there is nothing left to save to.
// A move that only changes the part after `?` of the same page does not ask (the builder does not move).
import { useEffect } from 'react';
import { useBlocker } from 'react-router';
import { sessionStore } from '@/api/session';

export function useLeaveGuard(dirty: boolean): { blocked: boolean; stay: () => void; leave: () => void } {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      // read when the move is made, not at the last draw: when the session has ended (a 401) the move to sign-in must go through
      sessionStore.get() !== null &&
      (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search),
  );
  useEffect(() => {
    if (!dirty) return;
    const ask = (event: BeforeUnloadEvent) => {
      if (sessionStore.get() === null) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [dirty]);
  return {
    blocked: blocker.state === 'blocked',
    stay: () => {
      if (blocker.state === 'blocked') blocker.reset();
    },
    leave: () => {
      if (blocker.state === 'blocked') blocker.proceed();
    },
  };
}
