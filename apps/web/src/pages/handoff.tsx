// The operator hand-off (M17-16/17, PADR-102 point 11): `${origin}/handoff#<code>`, opened by the operator console in a new
// window for one support access the business approved, or one founder look. As on the invite page, the code sits in the URL
// FRAGMENT (never sent to a server), is taken out of the address at once (history.replaceState) and goes to the server only
// in the body of POST /v1/auth/handoff. It is never stored, logged or put in a title, a route or a query key. Every refusal is
// ONE state, "This link is not valid" (used, older than 60 seconds, or its access ended): open it again from the console.
import { i18n } from '@lingui/core';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { acceptHandoff } from '@/api/auth';
import { ApiError } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Spinner } from '@/components/ui/spinner';

const t = (id: string, message: string) => i18n._(id, undefined, { message });

type State = 'working' | 'invalid' | 'unreachable' | 'done';

// one attempt at a time, shared by every mount (React StrictMode runs the effect twice in development)
let attempt: Promise<State> | null = null;

/** Takes the code out of the address (always, before anything is awaited) and sends it, once. */
function redeem(): Promise<State> {
  const code = window.location.hash.replace(/^#/, '');
  window.history.replaceState(window.history.state, '', window.location.pathname);
  if (attempt) return attempt;
  if (!code) return Promise.resolve('invalid');
  attempt = acceptHandoff(code).then(
    () => 'done' as const,
    (e: unknown) =>
      e instanceof ApiError && e.status === 401 ? ('invalid' as const) : ('unreachable' as const),
  );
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
  const latest = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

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
          {t('handoff.heading', 'Read-only view')}
        </h1>
        {failed ? (
          <FormErrorSummary
            ref={alertRef}
            title={
              state === 'invalid'
                ? t('handoff.invalid.title', 'This link is not valid')
                : t('handoff.unreachable.title', 'We could not open the view')
            }
            message={
              state === 'invalid'
                ? t(
                    'handoff.invalid.body',
                    'It works once, for one minute, while the access lasts. Open it again from the operator console.',
                  )
                : t(
                    'handoff.unreachable.body',
                    'We could not reach the server. Check your connection, then open it again from the operator console.',
                  )
            }
          />
        ) : (
          <div className="flex items-center gap-3">
            <Spinner decorative />
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('handoff.working', 'Opening the read-only view…')}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
