// Staff sign-in with an e-mailed code (PADR-071). Three steps in one screen: address → code → organisation
// (only for a person who belongs to several). The address lives in this component's memory only: never in the
// URL, the title or browser storage. Every refusal of a code is the same message, as the server answers.
import { i18n } from '@lingui/core';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { requestCode, signIn } from '@/api/auth';
import { ApiError, problemMessage } from '@/api/errors';
import { signInContext } from '@/api/session';
import { useAnnouncer } from '@/components/patterns/announcer';
import { authLinkClass } from '@/components/patterns/auth-link';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useSecondsLeft } from '@/lib/use-seconds-left';

const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

const RESEND_WAIT_S = 30;

type Step = { kind: 'email' } | { kind: 'code' } | { kind: 'choose'; tenantIds: string[] };

function messageFor(e: unknown, step: 'email' | 'code'): string {
  if (e instanceof ApiError) {
    if (step === 'code' && e.status === 401)
      return t('signIn.code.refused', 'That code is wrong, used or expired. Check it or ask for a new one.');
    if (step === 'email' && e.status === 400)
      return t('signIn.email.invalid', 'Enter a valid e-mail address.');
    return problemMessage(e);
  }
  return t('signIn.offline', 'We could not reach the server. Check your connection and try again.');
}

function noticeFor(reason: string | null): string | null {
  if (reason === 'session_ended')
    return t('signIn.notice.ended', 'Your session ended, so you were signed out. Sign in again to continue.');
  if (reason === 'signed_out_elsewhere')
    return t('signIn.notice.elsewhere', 'Your session changed in another tab. Sign in again to continue.');
  return null;
}

function Pending({ busy }: { busy: boolean }) {
  return busy ? <Spinner size="sm" tone="current" decorative /> : null;
}

export function Component() {
  const navigate = useNavigate();
  // why the person is here and where they were: read once, kept for this sign-in only (memory)
  const [context] = useState(() => signInContext.take());
  const [step, setStep] = useState<Step>({ kind: 'email' });
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<{ email?: string; code?: string }>({});
  const [resent, setResent] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const codeInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const { announce, region } = useAnnouncer();
  // counts the times a field must take the focus; the move runs after the page has drawn the new error
  const [focus, setFocus] = useState<{ n: number; to: 'email' | 'code' }>({ n: 0, to: 'code' });
  const focusField = (to: 'email' | 'code') => setFocus((f) => ({ n: f.n + 1, to }));

  const waitS = useSecondsLeft(resendAt);

  const sendCode = useMutation({
    mutationFn: () => requestCode(email.trim()),
    onError: () => {
      if (step.kind === 'code') verify.reset(); // the old wrong-code message is not the news any more
    },
    onSuccess: () => {
      setResendAt(Date.now() + RESEND_WAIT_S * 1000);
      if (step.kind === 'code') {
        verify.reset();
        setResent(true);
        focusField('code'); // the resend button is disabled for a while: the code input takes the focus
      } else setStep({ kind: 'code' });
      setCode('');
    },
  });
  const verify = useMutation({
    mutationFn: (tenantId?: string) => signIn(email.trim(), code, tenantId),
    onSuccess: (r) => {
      if (r.kind === 'choose_tenant') return setStep({ kind: 'choose', tenantIds: r.tenantIds });
      setEmail('');
      setCode('');
      void navigate(context.returnTo ?? '/', { replace: true });
    },
  });

  const codeRefused = verify.error instanceof ApiError && verify.error.status === 401;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a new answer to the code, nothing else
  useEffect(() => {
    if (!codeRefused) return;
    // after Enter the focus is already in the input and nothing would be read: say it. After a button press the focus
    // moves to the input, which reads its own error: not said twice
    if (document.activeElement === codeInput.current) announce(messageFor(verify.error, 'code'));
    codeInput.current?.select(); // typing again replaces the wrong code
  }, [verify.error]);
  // any other refusal (a rate limit, offline, a failed resend or request) goes to the summary and takes the focus
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    if (step.kind === 'choose') return;
    if (verify.error || sendCode.error) summaryRef.current?.focus();
  }, [verify.error, sendCode.error]);
  useEffect(() => {
    if (focus.n === 0) return;
    (focus.to === 'email' ? emailInput : codeInput).current?.focus();
  }, [focus]);
  useEffect(() => {
    if (step.kind === 'choose') firstChoice.current?.focus();
  }, [step.kind]);

  const submitEmail = (e: FormEvent) => {
    e.preventDefault();
    if (sendCode.isPending) return;
    if (!/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      const message = t('signIn.email.required', 'Enter your work e-mail address.');
      // Enter in the input: focus is already there, so nothing would be read; the focus move covers a button press
      if (document.activeElement === emailInput.current) announce(message);
      focusField('email');
      return setFieldError({ email: message });
    }
    setFieldError({});
    sendCode.mutate();
  };
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (verify.isPending) return;
    if (!/^[0-9]{6}$/.test(code)) {
      const message = t('signIn.code.required', 'Enter the 6-digit code from the e-mail.');
      // Enter in the input: focus is already there, so nothing would be read; the focus move below covers a button press
      if (document.activeElement === codeInput.current) announce(message);
      focusField('code');
      return setFieldError({ code: message });
    }
    setFieldError({});
    setResent(false);
    verify.mutate(undefined);
  };
  const restart = () => {
    sendCode.reset();
    verify.reset();
    setCode('');
    setResent(false);
    setFieldError({});
    setStep({ kind: 'email' });
  };

  const notice = noticeFor(context.reason);
  // a refused code is said on the Code field itself; the summary is for the other failures
  const codeStepError = verify.isError
    ? codeRefused
      ? null
      : messageFor(verify.error, 'code')
    : sendCode.isError
      ? messageFor(sendCode.error, 'email')
      : null;

  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--color-canvas)] p-4">
      <div className="flex w-full max-w-sm flex-col gap-6 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <div>
          <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">
            {t('signIn.heading', 'Sign in')}
          </h1>
          <div aria-live="polite" className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {step.kind === 'email' && <p>{t('signIn.email.intro', 'We will e-mail you a 6-digit code.')}</p>}
            {step.kind === 'code' && (
              <>
                <p>
                  {t(
                    'signIn.code.sentTo',
                    'If this address belongs to a staff account, a code is on its way to:',
                  )}
                </p>
                <p className="font-medium text-[var(--color-ink)]">
                  <bdi dir="ltr">{email.trim()}</bdi>
                </p>
                <p>{t('signIn.code.validity', 'It works once, for 10 minutes.')}</p>
              </>
            )}
            {step.kind === 'choose' && (
              <p>
                {t(
                  'signIn.choose.intro',
                  'You work for more than one organisation. Choose one for this session.',
                )}
              </p>
            )}
          </div>
        </div>
        {region}

        {notice && step.kind === 'email' && (
          <p
            role="status"
            className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
          >
            {notice}
          </p>
        )}

        {step.kind === 'email' && (
          <form className="flex flex-col gap-4" onSubmit={submitEmail} noValidate>
            <FormErrorSummary
              ref={summaryRef}
              message={sendCode.isError ? messageFor(sendCode.error, 'email') : null}
            />
            <FormField
              name="email"
              label={t('signIn.email.label', 'Work e-mail')}
              type="email"
              value={email}
              onChange={(v) => {
                setEmail(v);
                setFieldError({});
              }}
              error={fieldError.email}
              isRequired
              validationBehavior="aria"
              autoFocus
            >
              <Input
                ref={emailInput}
                dir="ltr"
                autoComplete="username"
                inputMode="email"
                spellCheck={false}
              />
            </FormField>
            <Button type="submit" isDisabled={sendCode.isPending}>
              <Pending busy={sendCode.isPending} />
              {t('signIn.email.submit', 'Send code')}
            </Button>
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('signIn.toSignup.lead', 'Setting up a new clinic?')}{' '}
              <Link to="/signup" className={authLinkClass}>
                {t('signIn.toSignup.link', 'Create a workspace')}
              </Link>
            </p>
          </form>
        )}

        {step.kind === 'code' && (
          <form className="flex flex-col gap-4" onSubmit={submitCode} noValidate>
            <FormErrorSummary ref={summaryRef} message={codeStepError} />
            {resent && !codeStepError && (
              <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {t('signIn.code.resent', 'We sent a new code. Earlier codes no longer work.')}
              </p>
            )}
            <FormField
              name="code"
              label={t('signIn.code.label', 'Code')}
              value={code}
              onChange={(v) => {
                setCode(v.replace(/\D/g, '').slice(0, 6));
                setFieldError({});
              }}
              error={fieldError.code ?? (codeRefused ? messageFor(verify.error, 'code') : undefined)}
              isInvalid={Boolean(fieldError.code) || codeRefused}
              isRequired
              validationBehavior="aria"
              autoFocus
            >
              <Input
                ref={codeInput}
                dir="ltr"
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={6}
              />
            </FormField>
            <Button type="submit" isDisabled={verify.isPending}>
              <Pending busy={verify.isPending} />
              {t('signIn.code.submit', 'Sign in')}
            </Button>
            <div className="flex flex-wrap justify-between gap-2">
              <Button
                variant="ghost"
                size="sm"
                onPress={() => sendCode.mutate()}
                isDisabled={waitS > 0 || sendCode.isPending}
              >
                {waitS > 0
                  ? t('signIn.code.resendIn', 'Send a new code ({seconds} s)', { seconds: waitS })
                  : t('signIn.code.resend', 'Send a new code')}
              </Button>
              <Button variant="ghost" size="sm" onPress={restart}>
                {t('signIn.code.otherAddress', 'Use another address')}
              </Button>
            </div>
            {/* The same hint for everyone, whether or not the address is a staff account: it must not tell a
                stranger which addresses exist (PADR-071). It gives a person whose code never arrives — spam
                folder, or a sender that failed — somewhere to go. */}
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'signIn.code.help',
                'Did not get a code? Check your spam folder, or ask your administrator whether your address is set up here.',
              )}
            </p>
          </form>
        )}

        {step.kind === 'choose' && (
          <div className="flex flex-col gap-3">
            <FormErrorSummary message={verify.isError ? messageFor(verify.error, 'code') : null} />
            <ul className="flex flex-col gap-2">
              {step.tenantIds.map((id, i) => (
                <li key={id}>
                  <Button
                    ref={i === 0 ? firstChoice : undefined}
                    variant="outline"
                    className="w-full justify-start"
                    isDisabled={verify.isPending}
                    onPress={() => verify.mutate(id)}
                  >
                    {t('signIn.choose.option', 'Organisation {n}', { n: i + 1 })}
                  </Button>
                </li>
              ))}
            </ul>
            <Button variant="ghost" size="sm" onPress={restart}>
              {t('signIn.code.otherAddress', 'Use another address')}
            </Button>
          </div>
        )}
      </div>
    </main>
  );
}
