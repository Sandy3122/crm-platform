// The staff invite link (M10-13b, PADR-071): `${origin}/invite#<token>`. The token sits in the URL FRAGMENT, which the
// browser never sends to a server. This page takes it from there and clears the address at once (history.replaceState), so
// it is not left in the address bar, the history, a bookmark or a page title; it goes to the server only in the body of
// POST /v1/auth/invite. It is never put in storage, a log, an error report, a query key or a route. Any 401 is ONE
// state, "This link is not valid": the page never says whether the link was used, replaced or too old (the server does
// not say either). After a good link the person has a session and goes where a code sign-in goes.
import { i18n } from '@lingui/core';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { acceptInvite } from '@/api/auth';
import { ApiError } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

const t = (id: string, message: string) => i18n._(id, undefined, { message });

type State = 'working' | 'invalid' | 'unreachable' | 'done';

// One attempt at a time, shared by every mount: React StrictMode mounts the effect twice in development, and the second
// look at the (already cleared) address must neither post again nor lose the answer.
let attempt: Promise<State> | null = null;

/** Takes the token out of the address (always, even when an attempt is running) and sends it, once. */
function redeem(): Promise<State> {
  const token = window.location.hash.replace(/^#/, '');
  // out of the address first, before anything is awaited; the router's own copy is dropped by the caller's navigate
  window.history.replaceState(window.history.state, '', window.location.pathname);
  if (attempt) return attempt;
  if (!token) return Promise.resolve('invalid'); // opened without a link: nothing to send
  attempt = acceptInvite(token).then(
    () => 'done' as const,
    (e: unknown) =>
      e instanceof ApiError && e.status === 401 ? ('invalid' as const) : ('unreachable' as const),
  );
  // the next link in this tab starts fresh; the token itself is not kept anywhere (the closure ends here)
  void attempt.finally(() => {
    attempt = null;
  });
  return attempt;
}

export function Component() {
  const navigate = useNavigate();
  const { hash, pathname } = useLocation();
  const [state, setState] = useState<State>('working');
  const alertRef = useRef<HTMLDivElement>(null);
  const seen = useRef(false);
  const latest = useRef(0); // the newest redeem run; an older answer never overwrites it
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Runs for the link the page was opened with, and again for a second link pasted into this open tab (a change of the
  // fragment alone does not reload the page). The router's own copy of the fragment is replaced at once, so the token
  // is not left in its in-memory location either; the run that follows (an empty fragment) does nothing.
  useEffect(() => {
    if (!hash && seen.current) return;
    seen.current = true;
    const mine = ++latest.current;
    setState('working');
    const answer = redeem();
    void navigate(pathname, { replace: true });
    void answer.then((s) => {
      if (!mounted.current || mine !== latest.current) return;
      if (s === 'done') void navigate('/', { replace: true });
      else setState(s);
    });
  }, [hash, pathname, navigate]);

  const failed = state === 'invalid' || state === 'unreachable';
  useEffect(() => {
    if (failed) alertRef.current?.focus();
  }, [failed]);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--color-canvas)] p-4">
      <div className="flex w-full max-w-sm flex-col gap-6 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">
          {t('invite.heading', 'Join your team')}
        </h1>
        {failed ? (
          <>
            <FormErrorSummary
              ref={alertRef}
              title={
                state === 'invalid'
                  ? t('invite.invalid.title', 'This link is not valid')
                  : t('invite.unreachable.title', 'We could not sign you in')
              }
              message={
                state === 'invalid'
                  ? t(
                      'invite.invalid.body',
                      'Ask your administrator to send you a new invite, or sign in with your e-mail address if you have signed in before.',
                    )
                  : t(
                      'invite.unreachable.body',
                      'We could not reach the server. Check your connection, then open the link in your e-mail again.',
                    )
              }
            />
            <Button variant="outline" onPress={() => void navigate('/sign-in', { replace: true })}>
              {t('invite.toSignIn', 'Go to sign-in')}
            </Button>
          </>
        ) : (
          <div className="flex items-center gap-3">
            <Spinner decorative />
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('invite.working', 'Signing you in…')}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
