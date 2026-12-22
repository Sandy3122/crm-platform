// Self-serve signup (M11-16 part C): the clinic's name, the administrator's e-mail and the country, then the 6-digit
// code that arrives by e-mail; a good code creates the workspace and signs the administrator in, and the first-run
// checklist waits on Today. The countries come from the server (GET /v1/signup/options): the client has no list, only
// the browser's own names for the codes. The clinic name and the address live in this component's memory only, between
// the two steps: never in the URL, the page title, browser storage or a log, and they are dropped when the page leaves.
import { i18n } from '@lingui/core';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, fieldMessage, problemMessage } from '@/api/errors';
import { signupOptions, startSignup, verifySignup } from '@/api/signup';
import { useAnnouncer } from '@/components/patterns/announcer';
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
  type DetailsField,
  type DetailsProblems,
  digitsOnly,
  readStartFailure,
  readVerifyFailure,
  type ServerCodes,
  type StartFailure,
  serverCodes,
  type VerifyFailure,
  waitWords,
} from './signup-rules';

const RESEND_WAIT_S = 30;
const OFFLINE = () =>
  t('signIn.offline', 'We could not reach the server. Check your connection and try again.');

function tooMany(retryAfterS: number | null, locale: string): string {
  const wait = waitWords(retryAfterS, locale);
  return wait
    ? t('signup.rateLimited.in', 'Too many attempts, or today’s sign-ups are full. Try again in {wait}.', {
        wait,
      })
    : t(
        'signup.rateLimited',
        'Too many attempts, or today’s sign-ups are full. Try again in a little while.',
      );
}

function startMessage(f: StartFailure, locale: string, leftover: boolean): string | null {
  switch (f.kind) {
    case 'not_offered':
      return null; // shown on the country field
    case 'rate_limited':
      return tooMany(f.retryAfterS, locale);
    case 'offline':
      return OFFLINE();
    case 'fields':
      return leftover ? t('signup.fields', 'Check the details and try again.') : null; // else shown on the fields
    case 'other':
      return problemMessage(f.error);
  }
}

function verifyMessage(f: VerifyFailure, locale: string): string {
  switch (f.kind) {
    case 'not_offered':
      return RESEND_NOT_OFFERED(); // on the code step there is no country field: point to the way back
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

// what a field says when the form itself (nothing sent yet) finds it missing or malformed
function detailsText(field: DetailsField, problem: 'required' | 'invalid'): string {
  switch (field) {
    case 'clinic':
      return t('signup.clinic.required', 'Enter the name of your clinic.');
    case 'email':
      return problem === 'invalid'
        ? t('signIn.email.invalid', 'Enter a valid e-mail address.')
        : t('signup.email.required', 'Enter your work e-mail address.');
    case 'country':
      return t('signup.country.required', 'Choose the country your clinic is in.');
  }
}
const DETAILS_ORDER: DetailsField[] = ['clinic', 'email', 'country'];
const INPUT_NAME: Record<DetailsField, string> = {
  clinic: 'clinic_name',
  email: 'email',
  country: 'country',
};
const CODE_REQUIRED = () => t('signup.code.required', 'Enter the 6-digit code from the e-mail.');
const NOT_OFFERED = () =>
  t('signup.country.notOffered', 'We cannot open a workspace in that country yet. Choose another.');

const RESEND_NOT_OFFERED = () =>
  t(
    'signup.resend.notOffered',
    'We cannot open a workspace in that country yet. Choose Change details to pick another.',
  );

// a refused "send a new code" on the code step has no country field to show it on: it goes in the summary, with the way back
function resendMessage(f: StartFailure, locale: string): string | null {
  switch (f.kind) {
    case 'not_offered':
      return RESEND_NOT_OFFERED();
    case 'fields':
      return t(
        'signup.resend.fields',
        'We could not send a new code for these details. Choose Change details to check them.',
      );
    default:
      return startMessage(f, locale, false);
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
  const { announce, region } = useAnnouncer();

  const options = useQuery({ queryKey: ['signup', 'options'], queryFn: signupOptions, staleTime: 60_000 });
  const countries = options.data ? countryOptions(options.data.countries, locale) : [];

  const send = useMutation({
    mutationFn: () => startSignup(clean(details)),
    onError: () => {
      if (step === 'code') {
        verify.reset(); // the old wrong-code message is not the news any more
        setCodeProblem(false);
        setResent(false);
      }
    },
    onSuccess: () => {
      setResendAt(Date.now() + RESEND_WAIT_S * 1000);
      if (step === 'code') {
        verify.reset();
        setResent(true);
        nudgeTo('code'); // the resend button is disabled for a while: the code input takes the focus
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

  // what the server said about each field; a field's answer goes when that field is edited, the others stay
  const { codes: serverFields, leftover } = useMemo(() => serverCodes(sendFailure), [sendFailure]);
  const [editedAfter, setEditedAfter] = useState<{ error: unknown; fields: DetailsField[] }>({
    error: null,
    fields: [],
  });
  const shownCodes: ServerCodes = { ...serverFields };
  if (editedAfter.error === send.error) for (const f of editedAfter.fields) delete shownCodes[f];
  const summary = sendFailure
    ? step === 'code'
      ? resendMessage(sendFailure, locale)
      : startMessage(sendFailure, locale, leftover)
    : null;

  // focus: the summary when there is one, else the first invalid field; a new code goes to the code input
  const summaryRef = useRef<HTMLDivElement>(null);
  const detailsForm = useRef<HTMLFormElement>(null);
  const focusFirstInvalid = () =>
    detailsForm.current?.querySelector<HTMLElement>('input[data-invalid], [data-invalid] > button')?.focus();
  const [nudge, setNudge] = useState<{ n: number; to: 'invalid' | 'code' }>({ n: 0, to: 'invalid' });
  const nudgeTo = (to: 'invalid' | 'code') => setNudge((c) => ({ n: c.n + 1, to }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a failed answer or a nudge, nothing else
  useEffect(() => {
    if (!send.error) return;
    if (summary) summaryRef.current?.focus();
    else {
      // Enter in the field the server then refuses: focus is already there and nothing would be read
      const first = detailsForm.current?.querySelector<HTMLElement>(
        'input[data-invalid], [data-invalid] > button',
      );
      const field = DETAILS_ORDER.find((f) => fieldProblem(f));
      if (first && field && document.activeElement === first) announce(fieldProblem(field) ?? '');
      first?.focus();
    }
    if (shownCodes.country === 'not_offered') void options.refetch(); // the list changed: read it again
  }, [send.error]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    if (!verify.error) return;
    if (!refused) summaryRef.current?.focus();
    // after Enter the focus is already in the input and nothing would be read: say it. After a button press the focus
    // moves to the input (below), which reads its own error: not said twice
    else if (document.activeElement === codeInput.current)
      announce(verifyMessage({ kind: 'refused' }, locale));
    if (verifyFailure?.kind === 'not_offered') void options.refetch(); // the list changed: read it again
  }, [verify.error]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    if (nudge.n === 0) return;
    if (nudge.to === 'code') codeInput.current?.focus();
    else focusFirstInvalid();
  }, [nudge]);
  useEffect(() => {
    if (refused) codeInput.current?.select(); // typing again replaces the wrong code
  }, [refused]);
  // a country the server no longer offers is not kept as the choice
  useEffect(() => {
    if (options.data && details.country && !options.data.countries.includes(details.country))
      setDetails((d) => ({ ...d, country: '' }));
  }, [options.data, details.country]);

  const set = (field: DetailsField, patch: Partial<Details>) => {
    setDetails((d) => ({ ...d, ...patch }));
    setProblems((p) => {
      const { [field]: _gone, ...rest } = p;
      return rest;
    });
    setEditedAfter((e) => ({
      error: send.error,
      fields: [...(e.error === send.error ? e.fields : []), field],
    }));
    if (send.isError && summary) send.reset(); // a summary-level answer (rate limit, offline) goes on the next edit
  };

  const submitDetails = (e: FormEvent) => {
    e.preventDefault();
    if (send.isPending) return;
    const found = checkDetails(details, options.data?.countries ?? []);
    setProblems(found);
    const first = DETAILS_ORDER.find((f) => found[f]);
    if (first) {
      // Enter in the field that is itself the first invalid one: focus is already there and nothing would be read
      const problem = found[first];
      const field = detailsForm.current?.querySelector<HTMLElement>(`input[name="${INPUT_NAME[first]}"]`);
      if (problem && field && document.activeElement === field) announce(detailsText(first, problem));
      return nudgeTo('invalid');
    }
    send.mutate();
  };
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (verify.isPending) return;
    const bad = !CODE.test(code);
    setCodeProblem(bad);
    if (bad) {
      // Enter in the input: focus is already there, so nothing would be read; a button press moves focus to the
      // input, which reads its error itself
      if (document.activeElement === codeInput.current) announce(CODE_REQUIRED());
      return nudgeTo('code');
    }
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

  const fieldProblem = (field: DetailsField): string | undefined => {
    const server = shownCodes[field];
    if (server) return field === 'country' && server === 'not_offered' ? NOT_OFFERED() : fieldMessage(server);
    const p = problems[field];
    return p ? detailsText(field, p) : undefined;
  };
  const codeError = codeProblem
    ? CODE_REQUIRED()
    : refused
      ? verifyMessage({ kind: 'refused' }, locale)
      : undefined;
  // everything else about a code (rate limit, offline) is for the summary above the form
  const codeSummary = verifyFailure && !refused ? verifyMessage(verifyFailure, locale) : null;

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
                <p>{t('signup.code.validity', 'It works once, for 10 minutes.')}</p>
              </>
            )}
          </div>
        </div>
        {region}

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
          <form ref={detailsForm} className="flex flex-col gap-4" onSubmit={submitDetails} noValidate>
            <FormErrorSummary ref={summaryRef} message={summary} />
            <FormField
              name="clinic_name"
              label={t('signup.clinic.label', 'Clinic name')}
              value={details.clinic}
              onChange={(v) => set('clinic', { clinic: v })}
              error={fieldProblem('clinic')}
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
              onChange={(v) => set('email', { email: v })}
              error={fieldProblem('email')}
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
              isRequired
              onChange={(v) => set('country', { country: v })}
              error={fieldProblem('country')}
            />
            <Button type="submit" isDisabled={send.isPending}>
              <Busy on={send.isPending} />
              {t('signup.submit', 'Send code')}
            </Button>
          </form>
        )}

        {step === 'code' && (
          <form className="flex flex-col gap-4" onSubmit={submitCode} noValidate>
            <FormErrorSummary ref={summaryRef} message={codeSummary ?? summary} />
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
                if (refused) verify.reset(); // the old refusal is about the old code
              }}
              error={codeError}
              isInvalid={Boolean(codeError)}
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
