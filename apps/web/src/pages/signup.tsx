// Self-serve signup (M11-16 part C): the clinic's name, the administrator's e-mail and the country, then the 6-digit
// code that arrives by e-mail; a good code creates the workspace and signs the administrator in, and the first-run
// checklist waits on Today. The countries come from the server (GET /v1/signup/options): the client has no list, only
// the browser's own names for the codes. The clinic name and the address live in this component's memory only, between
// the two steps: never in the URL, the page title, browser storage or a log, and they are dropped when the page leaves.
import { i18n } from '@lingui/core';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, problemMessage } from '@/api/errors';
import { signupOptions, startSignup, verifySignup } from '@/api/signup';
import { authLinkClass } from '@/components/patterns/auth-link';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { ErrorState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { isRtl } from '@/lib/i18n';
import { useSecondsLeft } from '@/lib/use-seconds-left';
import { SelectField } from '@/records/form-fields';
import { t } from '@/records/t';
import {
  CODE,
  checkDetails,
  clean,
  countryName,
  countryOptions,
  type Details,
  type DetailsProblems,
  digitsOnly,
  readStartFailure,
  readVerifyFailure,
  type StartFailure,
  type VerifyFailure,
  waitWords,
} from './signup-rules';

const RESEND_WAIT_S = 30;
const OFFLINE = () =>
  t('signIn.offline', 'We could not reach the server. Check your connection and try again.');

function tooMany(retryAfterS: number | null, locale: string): string {
  const wait = waitWords(retryAfterS, locale);
  return wait
    ? t('signup.rateLimited.in', 'Too many attempts. Try again in {wait}.', { wait })
    : t('signup.rateLimited', 'Too many attempts. Try again in a little while.');
}

function startMessage(f: StartFailure, locale: string): string | null {
  switch (f.kind) {
    case 'not_offered':
      return null; // shown on the country field
    case 'rate_limited':
      return tooMany(f.retryAfterS, locale);
    case 'offline':
      return OFFLINE();
    case 'fields':
      return t('signup.fields', 'Check the details above and try again.');
    case 'other':
      return problemMessage(f.error);
  }
}

function verifyMessage(f: VerifyFailure, locale: string): string {
  switch (f.kind) {
    case 'refused':
      return t(
        'signup.code.refused',
        'That code is wrong, used or expired. Check it, or send a new code and use the newest one.',
      );
    case 'rate_limited':
      return tooMany(f.retryAfterS, locale);
    case 'offline':
      return OFFLINE();
    case 'other':
      return problemMessage(f.error);
  }
}

function Busy({ on }: { on: boolean }) {
  return on ? <Spinner size="sm" tone="current" decorative /> : null;
}

export function Component() {
  const navigate = useNavigate();
  const locale = i18n.locale || 'en';
  const [step, setStep] = useState<'details' | 'code'>('details');
  const [details, setDetails] = useState<Details>({ clinic: '', email: '', country: '' });
  const [code, setCode] = useState('');
  const [problems, setProblems] = useState<DetailsProblems>({});
  const [codeProblem, setCodeProblem] = useState(false);
  const [resent, setResent] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const waitS = useSecondsLeft(resendAt);
  const codeInput = useRef<HTMLInputElement>(null);

  const options = useQuery({ queryKey: ['signup', 'options'], queryFn: signupOptions, staleTime: 60_000 });
  const countries = options.data ? countryOptions(options.data.countries, locale) : [];

  const send = useMutation({
    mutationFn: () => startSignup(clean(details)),
    onSuccess: () => {
      setResendAt(Date.now() + RESEND_WAIT_S * 1000);
      if (step === 'code') {
        verify.reset();
        setResent(true);
      } else setStep('code');
      setCode('');
    },
  });
  const verify = useMutation({
    mutationFn: () => verifySignup(clean(details), code),
    onSuccess: () => {
      setDetails({ clinic: '', email: '', country: '' });
      setCode('');
      void navigate('/', { replace: true });
    },
  });

  const sendFailure = send.isError ? readStartFailure(send.error) : null;
  const verifyFailure = verify.isError ? readVerifyFailure(verify.error) : null;
  const refused = verifyFailure?.kind === 'refused';
  useEffect(() => {
    if (refused) codeInput.current?.select(); // typing again replaces the wrong code
  }, [refused]);

  const set = (patch: Partial<Details>) => {
    setDetails((d) => ({ ...d, ...patch }));
    setProblems({});
    if (send.isError) send.reset();
  };

  const submitDetails = (e: FormEvent) => {
    e.preventDefault();
    if (send.isPending) return;
    const found = checkDetails(details, options.data?.countries ?? []);
    setProblems(found);
    if (Object.keys(found).length) return;
    send.mutate();
  };
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (verify.isPending) return;
    const bad = !CODE.test(code);
    setCodeProblem(bad);
    if (bad) return;
    setResent(false);
    verify.mutate();
  };
  const back = () => {
    send.reset();
    verify.reset();
    setCode('');
    setResent(false);
    setCodeProblem(false);
    setStep('details');
  };

  const message = (field: keyof DetailsProblems, required: string, invalid?: string): string | undefined => {
    const p = problems[field];
    if (p === 'invalid' && invalid) return invalid;
    return p ? required : undefined;
  };
  const notOffered = sendFailure?.kind === 'not_offered';
  const countryError = notOffered
    ? t('signup.country.notOffered', 'We cannot open a workspace in that country yet. Choose another.')
    : message('country', t('signup.country.required', 'Choose the country your clinic is in.'));
  const serverField = (name: string) =>
    sendFailure?.kind === 'fields' && sendFailure.fields.some((f) => f.field === name);

  // in a right-to-left page the name (often another script) is isolated, so the full stop stays where the sentence ends
  const hostingName = options.data ? countryName(options.data.hosting_country, locale) : null;
  const hosting = hostingName && isRtl(locale) ? `\u2068${hostingName}\u2069` : hostingName;

  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--color-canvas)] p-4">
      <div className="flex w-full max-w-md flex-col gap-6 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <div>
          <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">
            {t('signup.heading', 'Create your workspace')}
          </h1>
          <div aria-live="polite" className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {step === 'details' && (
              <>
                <p>{t('signup.intro', 'Tell us about your clinic. We will e-mail you a 6-digit code.')}</p>
                {hosting && (
                  <p className="mt-1">
                    {t('signup.hosting', 'Your data is stored in {country}.', { country: hosting })}
                  </p>
                )}
              </>
            )}
            {step === 'code' && (
              <>
                <p>{t('signup.code.sentTo', 'If we can set up this address, a code is on its way to:')}</p>
                <p className="font-medium text-[var(--color-ink)]">
                  <bdi dir="ltr">{details.email.trim()}</bdi>
                </p>
              </>
            )}
          </div>
        </div>

        {step === 'details' && options.isPending && (
          <div
            role="status"
            className="flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-muted)]"
          >
            <Spinner size="sm" decorative />
            {t('signup.loading', 'Loading…')}
          </div>
        )}

        {step === 'details' && options.isError && (
          <ErrorState
            title={t('signup.options.failed', 'We could not load the sign-up form')}
            description={options.error instanceof ApiError ? problemMessage(options.error) : OFFLINE()}
            onRetry={() => void options.refetch()}
            correlationId={
              options.error instanceof ApiError ? (options.error.correlationId ?? undefined) : undefined
            }
          />
        )}

        {step === 'details' && options.isSuccess && countries.length === 0 && (
          <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t(
              'signup.closed',
              'Sign-up is not open in any country yet. If you were invited, use the link in your invitation.',
            )}
          </p>
        )}

        {step === 'details' && options.isSuccess && countries.length > 0 && (
          <form className="flex flex-col gap-4" onSubmit={submitDetails} noValidate>
            <FormErrorSummary message={sendFailure ? startMessage(sendFailure, locale) : null} />
            <FormField
              name="clinic_name"
              label={t('signup.clinic.label', 'Clinic name')}
              value={details.clinic}
              onChange={(v) => set({ clinic: v })}
              error={
                message('clinic', t('signup.clinic.required', 'Enter the name of your clinic.')) ??
                (serverField('clinic_name')
                  ? t('signup.clinic.invalid', 'Check the clinic name.')
                  : undefined)
              }
              isRequired
              validationBehavior="aria"
              autoFocus
            >
              <Input autoComplete="organization" />
            </FormField>
            <FormField
              name="email"
              label={t('signup.email.label', 'Your work e-mail')}
              description={t('signup.email.help', 'You will be the first administrator.')}
              type="email"
              value={details.email}
              onChange={(v) => set({ email: v })}
              error={
                message(
                  'email',
                  t('signup.email.required', 'Enter your work e-mail address.'),
                  t('signIn.email.invalid', 'Enter a valid e-mail address.'),
                ) ??
                (serverField('email')
                  ? t('signIn.email.invalid', 'Enter a valid e-mail address.')
                  : undefined)
              }
              isRequired
              validationBehavior="aria"
            >
              <Input dir="ltr" autoComplete="email" inputMode="email" spellCheck={false} />
            </FormField>
            <SelectField
              name="country"
              label={t('signup.country.label', 'Country')}
              placeholder={t('signup.country.placeholder', 'Choose a country')}
              value={details.country}
              options={countries}
              onChange={(v) => set({ country: v })}
              error={countryError}
            />
            <Button type="submit" isDisabled={send.isPending}>
              <Busy on={send.isPending} />
              {t('signup.submit', 'Send code')}
            </Button>
          </form>
        )}

        {step === 'code' && (
          <form className="flex flex-col gap-4" onSubmit={submitCode} noValidate>
            <FormErrorSummary
              message={
                verifyFailure
                  ? verifyMessage(verifyFailure, locale)
                  : sendFailure
                    ? startMessage(sendFailure, locale)
                    : null
              }
            />
            {resent && !sendFailure && !verifyFailure && (
              <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {t('signup.code.resent', 'We sent a new code. Earlier codes no longer work.')}
              </p>
            )}
            <FormField
              name="code"
              label={t('signup.code.label', 'Code')}
              value={code}
              onChange={(v) => {
                setCode(digitsOnly(v));
                setCodeProblem(false);
              }}
              error={
                codeProblem ? t('signup.code.required', 'Enter the 6-digit code from the e-mail.') : undefined
              }
              isInvalid={codeProblem || refused}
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
              <Busy on={verify.isPending} />
              {t('signup.code.submit', 'Create workspace')}
            </Button>
            <div className="flex flex-wrap justify-between gap-2">
              <Button
                variant="ghost"
                size="sm"
                onPress={() => send.mutate()}
                isDisabled={waitS > 0 || send.isPending}
              >
                {waitS > 0
                  ? t('signup.code.resendIn', 'Send a new code ({seconds} s)', { seconds: waitS })
                  : t('signup.code.resend', 'Send a new code')}
              </Button>
              <Button variant="ghost" size="sm" onPress={back}>
                {t('signup.code.back', 'Change details')}
              </Button>
            </div>
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'signup.code.help',
                'Did not get a code? Check your spam folder, or go back and check the address.',
              )}
            </p>
          </form>
        )}

        {step === 'details' && (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('signup.toSignIn.lead', 'Already have a workspace?')}{' '}
            <Link to="/sign-in" className={authLinkClass}>
              {t('signup.toSignIn.link', 'Sign in')}
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
