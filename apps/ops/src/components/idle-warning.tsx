// Idle sign-out on the screen (rules in session/idle.ts): a warning two minutes before the 30 minutes are over, then
// sign-out with a notice on the sign-in page. Activity in any open tab of the console counts.

import { auth } from '@ops/api/ops';
import { t } from '@ops/lib/t';
import { type IdlePhase, idlePhase, needsKeepAlive } from '@ops/session/idle';
import { session } from '@ops/session/store';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const CHANNEL = 'crm-ops-activity';
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
/** How often one tab tells the others about activity (the warning needs minutes, not milliseconds). */
const SHARE_EVERY_MS = 15_000;

export function IdleWatch() {
  const lastActivity = useRef(Date.now());
  const lastServerTouch = useRef(Date.now());
  const lastShared = useRef(0);
  const channel = useRef<BroadcastChannel | null>(null);
  const [phase, setPhase] = useState<IdlePhase>({ kind: 'active' });

  const keepAlive = (force = false) => {
    const now = Date.now();
    if (!force && !needsKeepAlive(now, lastServerTouch.current)) return;
    lastServerTouch.current = now;
    // a 401 here ends the session through the client; any other failure leaves the screen as it is
    auth.me().then(
      (me) => session.set(me),
      () => undefined,
    );
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: set up once for the signed-in layout
  useEffect(() => {
    const ch = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
    channel.current = ch;
    if (ch) {
      ch.onmessage = (e: MessageEvent<unknown>) => {
        const at =
          typeof e.data === 'object' && e.data !== null ? (e.data as { at?: unknown }).at : undefined;
        if (typeof at === 'number' && at > lastActivity.current)
          lastActivity.current = Math.min(at, Date.now());
      };
    }
    const onActivity = () => {
      const now = Date.now();
      lastActivity.current = now;
      if (now - lastShared.current >= SHARE_EVERY_MS) {
        lastShared.current = now;
        ch?.postMessage({ at: now });
      }
      keepAlive();
    };
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, onActivity, { passive: true });
    const timer = window.setInterval(() => {
      const next = idlePhase(Date.now(), lastActivity.current);
      setPhase((prev) =>
        prev.kind === next.kind &&
        (prev.kind !== 'warning' || prev.secondsLeft === (next as typeof prev).secondsLeft)
          ? prev
          : next,
      );
    }, 1000);
    return () => {
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, onActivity);
      window.clearInterval(timer);
      ch?.close();
      channel.current = null;
    };
  }, []);

  useEffect(() => {
    if (phase.kind !== 'expired') return;
    // the server ends the session on its own as well; this makes sure the cookie is gone now
    auth.signOut().catch(() => undefined);
    session.clear('idle');
  }, [phase.kind]);

  if (phase.kind !== 'warning') return null;
  const stay = () => {
    lastActivity.current = Date.now();
    channel.current?.postMessage({ at: lastActivity.current });
    keepAlive(true);
    setPhase({ kind: 'active' });
  };
  const signOutNow = () => {
    auth.signOut().catch(() => undefined);
    session.clear('signed_out');
  };
  return (
    <DialogContent isOpen onOpenChange={(o) => (o ? undefined : stay())} role="alertdialog">
      <DialogHeader>
        <DialogTitle>{t('ops.idle.title', 'You will be signed out soon')}</DialogTitle>
        <DialogDescription>
          {t(
            'ops.idle.description',
            'Nothing has happened in the console for a while. You will be signed out in {seconds} seconds.',
            { seconds: phase.secondsLeft },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" onPress={signOutNow}>
          {t('ops.idle.signOut', 'Sign out now')}
        </Button>
        <Button onPress={stay} autoFocus>
          {t('ops.idle.stay', 'Stay signed in')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
