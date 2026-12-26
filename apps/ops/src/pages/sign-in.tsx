// Operator sign-in (PADR-102 point 4, section 50): e-mail address -> e-mailed code -> authenticator code, or, at the
// first sign-in, authenticator enrolment (QR code drawn in the page, the key shown once) and its first code.
// The address lives in this component's memory only, until the e-mailed code is checked: never in the URL, the title,
// browser storage or a log, and it is not shown again after the code request. The enrolment secret is the same: memory
// only, gone when the page moves on.

import { OpsError } from '@ops/api/client';
import { auth } from '@ops/api/ops';
import { CodeField, isSixDigits } from '@ops/components/code-field';
import { QrCode } from '@ops/components/qr-code';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { type SignInReason, session } from '@ops/session/store';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { useAnnouncer } from '@/components/patterns/announcer';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';

type Step =
  | { kind: 'email' }
  | { kind: 'code' }
  | { kind: 'enrol'; otpauthUri: string | null; manualKey: string | null }
  | { kind: 'totp' };

function noticeFor(reason: SignInReason): string | null {
  if (reason === 'idle')
    return t(
      'ops.signIn.notice.idle',
      'You were signed out after 30 minutes without activity. Sign in again.',
    );
  if (reason === 'session_ended')
    return t('ops.signIn.notice.ended', 'Your session ended, so you were signed out. Sign in again.');
  if (reason === 'signed_out') return t('ops.signIn.notice.signedOut', 'You are signed out.');
  return null;
}

/** An answer that means the sign-in must start again from the address (the pre-sign-in cookie is gone). */
const mustRestart = (e: unknown) => e instanceof OpsError && e.status === 401;

function Pending({ busy }: { busy: boolean }) {
  return busy ? <Spinner size="sm" tone="current" decorative /> : null;
}

/** The authenticator key in groups of four, easier to type; spaces are ignored by authenticator apps. */
const grouped = (key: string) => key.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ');

export function SignInPage() {
  useTitle(t('ops.signIn.title', 'Sign in'));
  const me = useSyncExternalStore(session.subscribe, session.get);
  const navigate = useNavigate();
  const [reason] = useState(() => session.takeReason());
  const [step, setStep] = useState<Step>({ kind: 'email' });
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { announce, region } = useAnnouncer();

  // the CSRF token for the sign-in calls (GET /auth/start); the form waits for it
  useEffect(() => {
    let live = true;
    auth.start().then(
      () => live && setReady(true),
      (e) => {
        if (!live) return;
        setReady(true); // the form shows; the failure says what to do
        setFailure(problemWords(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (failure) summary.current?.focus();
  }, [failure]);

  // The set-up step replaces the form the person was in: focus goes to its heading, so a screen reader starts at the
  // top (heading, QR code, key) instead of losing its place; the other steps focus their field (autoFocus).
  useEffect(() => {
    if (step.kind === 'enrol') heading.current?.focus();
  }, [step.kind]);

  if (me) return <Navigate to="/" replace />;

  const fail = (message: string, onField: boolean) => {
    if (onField) {
      setFieldError(message);
      if (document.activeElement === field.current) announce(message);
      field.current?.focus();
      field.current?.select();
    } else setFailure(message);
  };
  const restart = (message?: string) => {
    setStep({ kind: 'email' });
    setCode('');
    setFieldError(undefined);
    setFailure(message ?? null);
  };
  const run = async (work: () => Promise<void>, codeStep: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await work();
    } catch (e) {
      if (codeStep && mustRestart(e)) restart(problemWords(e));
      else {
        const onField = e instanceof OpsError && (e.code === 'code_invalid' || e.code === 'totp_invalid');
        fail(problemWords(e), onField);
      }
    } finally {
      setBusy(false);
    }
  };
  const signedIn = (next: Awaited<ReturnType<typeof auth.verifyTotp>>) => {
    session.set(next);
    void navigate('/', { replace: true });
  };

  const submitEmail = (e: FormEvent) => {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      fail(t('ops.signIn.email.required', 'Enter your work e-mail address.'), true);
      return;
    }
    setFieldError(undefined);
    void run(async () => {
      await auth.requestCode(email.trim());
      setStep({ kind: 'code' });
      setCode('');
    }, false);
  };
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (!isSixDigits(code)) {
      fail(t('ops.signIn.code.required', 'Enter the 6-digit code from the e-mail.'), true);
      return;
    }
    setFieldError(undefined);
    void run(async () => {
      const answer = await auth.verifyCode(email.trim(), code);
      setEmail(''); // not needed any more: forget it
      setCode('');
      if (answer.next === 'totp_enrol') {
        setStep({ kind: 'enrol', otpauthUri: null, manualKey: null });
        let setup: Awaited<ReturnType<typeof auth.enrolStart>>;
        try {
          setup = await auth.enrolStart();
        } catch (err) {
          // without the key there is nothing to scan: the sign-in starts again with the reason
          restart(problemWords(err));
          return;
        }
        setStep({
          kind: 'enrol',
          otpauthUri: setup.otpauthUri.startsWith('otpauth://') ? setup.otpauthUri : null,
          manualKey: setup.manualKey,
        });
      } else setStep({ kind: 'totp' });
    }, true);
  };
  const submitTotp = (e: FormEvent) => {
    e.preventDefault();
    if (!isSixDigits(code)) {
      fail(t('ops.signIn.totp.required', 'Enter the 6-digit code from your authenticator app.'), true);
      return;
    }
    setFieldError(undefined);
    const enrolling = step.kind === 'enrol';
    void run(async () => {
      signedIn(enrolling ? await auth.enrolConfirm(code) : await auth.verifyTotp(code));
    }, true);
  };
  const resend = () => {
    void run(async () => {
      await auth.requestCode(email.trim());
      setCode('');
      setFieldError(undefined);
      announce(t('ops.signIn.code.resent', 'We sent a new code. Earlier codes no longer work.'));
    }, false);
  };

  const notice = step.kind === 'email' ? noticeFor(reason) : null;
  const codeOnChange = (v: string) => {
    setCode(v);
    setFieldError(undefined);
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--color-canvas)] p-4">
      <div className="flex w-full max-w-sm flex-col gap-6 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <div>
          <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-muted)]">
            {t('ops.app.name', 'Operator console')}
          </p>
          <h1
            ref={heading}
            tabIndex={-1}
            className="mt-1 text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)] outline-none"
          >
            {step.kind === 'enrol'
              ? t('ops.signIn.enrol.heading', 'Set up your authenticator app')
              : t('ops.signIn.heading', 'Sign in')}
          </h1>
          <div aria-live="polite" className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {step.kind === 'email' && (
              <p>
                {t(
                  'ops.signIn.email.intro',
                  'We will e-mail you a 6-digit code. You also need your authenticator app.',
                )}
              </p>
            )}
            {step.kind === 'code' && (
              <p>
                {t(
                  'ops.signIn.code.intro',
                  'If the address belongs to an operator account, a code is on its way. It works once, for 10 minutes.',
                )}
              </p>
            )}
            {step.kind === 'totp' && (
              <p>
                {t(
                  'ops.signIn.totp.intro',
                  'Open your authenticator app and enter the code it shows for the console.',
                )}
              </p>
            )}
            {step.kind === 'enrol' && (
              <p>
                {t(
                  'ops.signIn.enrol.intro',
                  'Your account needs an authenticator app before the first sign-in. Scan the code with the app, then enter the 6-digit code it shows.',
                )}
              </p>
            )}
          </div>
        </div>
        {region}

        {notice && (
          <p
            role="status"
            className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
          >
            {notice}
          </p>
        )}

        {step.kind === 'email' && (
          <form className="flex flex-col gap-4" onSubmit={submitEmail} noValidate aria-busy={!ready}>
            <FormErrorSummary ref={summary} message={failure} />
            <FormField
              name="email"
              label={t('ops.signIn.email.label', 'Work e-mail')}
              type="email"
              value={email}
              onChange={(v) => {
                setEmail(v);
                setFieldError(undefined);
              }}
              error={fieldError}
              isRequired
              validationBehavior="aria"
              autoFocus
            >
              <Input ref={field} dir="ltr" autoComplete="username" inputMode="email" spellCheck={false} />
            </FormField>
            <Button type="submit" isDisabled={busy || !ready}>
              <Pending busy={busy} />
              {t('ops.signIn.email.submit', 'Send code')}
            </Button>
          </form>
        )}

        {step.kind === 'code' && (
          <form className="flex flex-col gap-4" onSubmit={submitCode} noValidate>
            <FormErrorSummary ref={summary} message={failure} />
            <CodeField
              name="code"
              label={t('ops.signIn.code.label', 'Code from the e-mail')}
              value={code}
              onChange={codeOnChange}
              error={fieldError}
              inputRef={field}
              autoFocus
            />
            <Button type="submit" isDisabled={busy}>
              <Pending busy={busy} />
              {t('ops.signIn.code.submit', 'Continue')}
            </Button>
            <div className="flex flex-wrap justify-between gap-2">
              <Button variant="ghost" size="sm" onPress={resend} isDisabled={busy}>
                {t('ops.signIn.code.resend', 'Send a new code')}
              </Button>
              <Button variant="ghost" size="sm" onPress={() => restart()} isDisabled={busy}>
                {t('ops.signIn.code.otherAddress', 'Use another address')}
              </Button>
            </div>
          </form>
        )}

        {step.kind === 'enrol' && (
          <form className="flex flex-col gap-4" onSubmit={submitTotp} noValidate>
            <FormErrorSummary ref={summary} message={failure} />
            {step.manualKey === null ? (
              <div role="status" aria-busy="true" className="flex flex-col items-center gap-3">
                <span className="sr-only">
                  {t('ops.signIn.enrol.loading', 'Preparing your authenticator code')}
                </span>
                <Skeleton className="size-48" />
                <Skeleton className="h-4 w-48" />
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                {step.otpauthUri && (
                  <QrCode
                    value={step.otpauthUri}
                    label={t('ops.signIn.enrol.qr', 'QR code for your authenticator app')}
                  />
                )}
                <div className="w-full">
                  <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t('ops.signIn.enrol.manual', 'Cannot scan? Type this key into the app instead:')}
                  </p>
                  <code
                    dir="ltr"
                    data-testid="manual-key"
                    className="mt-1 block rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-3 py-2 text-center font-mono text-[length:var(--text-base)] text-[var(--color-ink)] select-all"
                  >
                    {grouped(step.manualKey)}
                  </code>
                  <p className="mt-1 text-[length:var(--text-xs)] text-[var(--color-muted)]">
                    {t(
                      'ops.signIn.enrol.once',
                      'This key is shown only now. Keep it only in your authenticator app.',
                    )}
                  </p>
                </div>
              </div>
            )}
            <CodeField
              name="totp"
              label={t('ops.signIn.totp.label', 'Authenticator code')}
              value={code}
              onChange={codeOnChange}
              error={fieldError}
              inputRef={field}
            />
            <Button type="submit" isDisabled={busy || step.manualKey === null}>
              <Pending busy={busy} />
              {t('ops.signIn.enrol.submit', 'Finish setup and sign in')}
            </Button>
          </form>
        )}

        {step.kind === 'totp' && (
          <form className="flex flex-col gap-4" onSubmit={submitTotp} noValidate>
            <FormErrorSummary ref={summary} message={failure} />
            <CodeField
              name="totp"
              label={t('ops.signIn.totp.label', 'Authenticator code')}
              value={code}
              onChange={codeOnChange}
              error={fieldError}
              inputRef={field}
              autoFocus
            />
            <Button type="submit" isDisabled={busy}>
              <Pending busy={busy} />
              {t('ops.signIn.totp.submit', 'Sign in')}
            </Button>
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'ops.signIn.totp.lost',
                'Lost your authenticator app? An owner can reset it for you in Our team.',
              )}
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
