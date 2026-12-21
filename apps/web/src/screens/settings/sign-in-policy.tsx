// Settings > Account > Sign-in policy (M10-19, PADR-095). API: GET and PUT /v1/sign-in-policy, both `sign_in_policy.manage`
// (a refusal shows the not-permitted state, and nothing is drawn). The policy says which second factor an ADMIN session
// must have verified: an authenticator app, a passkey, or either. Admins are the people who can manage roles, operator
// access, service clients or this policy; ordinary staff are never asked. A workspace that never set it uses the e-mail
// code alone.
// - Four choices in one radio group. Save is off until the choice differs from the saved policy.
// - A STRICTER choice asks first (the one ConfirmDialog): it holds every admin session at their next request, the
//   person's own included, and an admin with no such method set up must set it up first. The question links to Second
//   factor. A looser or equal-strength choice (back to the e-mail code, adding a method) is sent at once.
// - After a stricter save the page reads the policy again and the server holds this session, so the app-wide
//   "Confirm it's you" dialog (components/layout/policy-hold-dialog.tsx) opens; the page loads once it is confirmed.
import { ShieldCheck } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { FormErrorSummary, FormErrorsProvider } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { textLink } from '@/records/link-style';
import { RecordList } from '@/records/record-states';
import {
  CHOICES,
  type Choice,
  choiceOf,
  isTighter,
  methodsOf,
  putSignInPolicy,
  SIGN_IN_POLICY_KEY,
  type SignInPolicy,
  useSignInPolicy,
} from '@/records/sign-in-policy';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';

const SECOND_FACTOR_PAGE = '/settings/account/second-factor';

/** The label and the one line of who it applies to, for each choice. */
const WORDS: Record<Choice, { label: () => string; line: () => string }> = {
  email_otp: {
    label: () => t('settings.signInPolicy.email', 'E-mail code only'),
    line: () =>
      t(
        'settings.signInPolicy.email.line',
        'Everyone signs in with the code we e-mail them. Admins are not asked for anything more. This is the default.',
      ),
  },
  totp: {
    label: () => t('settings.signInPolicy.totp', 'Authenticator app'),
    line: () =>
      t(
        'settings.signInPolicy.totp.line',
        'Admins also confirm with a code from an authenticator app. Other staff sign in as before.',
      ),
  },
  passkey: {
    label: () => t('settings.signInPolicy.passkey', 'Passkey'),
    line: () =>
      t(
        'settings.signInPolicy.passkey.line',
        'Admins also confirm with a passkey, using their device’s own unlock or a security key. Other staff sign in as before.',
      ),
  },
  totp_or_passkey: {
    label: () => t('settings.signInPolicy.either', 'Authenticator app or passkey'),
    line: () =>
      t(
        'settings.signInPolicy.either.line',
        'Admins also confirm with either one, whichever they have set up. Other staff sign in as before.',
      ),
  },
};

export function Component() {
  const query = useSignInPolicy();
  return (
    <SettingsPage
      title={t('settings.signInPolicy.title', 'Sign-in policy')}
      description={t(
        'settings.signInPolicy.description',
        'Choose how admins confirm it is them when they sign in. Admins are people who can manage roles, operator access, service clients or this policy. Ordinary staff are never asked.',
      )}
    >
      <RecordList query={query} isEmpty={false} empty={null} padded={false}>
        {query.data ? <Policy policy={query.data} /> : null}
      </RecordList>
    </SettingsPage>
  );
}

function Policy({ policy }: { policy: SignInPolicy }) {
  const saved = choiceOf(policy.required_methods);
  const [choice, setChoice] = useState<Choice | null>(saved);
  const [open, setOpen] = useState(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const headingId = useId();

  const write = useWrite<SignInPolicy, SignInPolicy>({
    resource: SIGN_IN_POLICY_KEY,
    precondition: 'none',
    place: (field) => (field === 'required_methods' ? 'required_methods' : null),
    send: (body, h) => putSignInPolicy(body, h.idempotencyKey),
  });

  const send = async (next: Choice) => {
    const done = await write.submit({ required_methods: methodsOf(next) });
    if (done === null) return;
    setOpen(false);
    toast(t('settings.signInPolicy.saved', 'Sign-in policy saved'));
  };

  const save = () => {
    if (choice === null || choice === saved) return;
    if (isTighter(policy.required_methods, methodsOf(choice))) {
      write.reset();
      setOpen(true);
      return;
    }
    void send(choice);
  };

  const label = choice ? lower(WORDS[choice].label()) : '';

  return (
    <FormErrorsProvider errors={write.errors}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        className="flex max-w-3xl flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
      >
        <h2 id={headingId} className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          {t('settings.signInPolicy.heading', 'What admins confirm with')}
        </h2>
        <RadioGroup
          aria-labelledby={headingId}
          value={choice ?? ''}
          onChange={(value) => setChoice(CHOICES.find((c) => c === value) ?? null)}
          className="gap-4"
        >
          {CHOICES.map((c) => (
            <ChoiceRadio key={c} choice={c} />
          ))}
        </RadioGroup>
        {open ? null : <FormErrorSummary ref={alertRef} message={write.message} />}
        <div>
          <Button
            type="submit"
            isPending={write.pending && !open}
            isDisabled={choice === null || choice === saved}
          >
            {write.pending && !open
              ? t('settings.signInPolicy.saving', 'Saving…')
              : t('settings.signInPolicy.save', 'Save policy')}
          </Button>
        </div>
      </form>

      <p className="mt-4 flex max-w-3xl items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
        <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>
          {t(
            'settings.signInPolicy.own',
            'Admins confirm with a method they have set up in their own account.',
          )}{' '}
          <Link to={SECOND_FACTOR_PAGE} className={textLink}>
            {t('settings.signInPolicy.ownLink', 'Set up your second factor')}
          </Link>
        </span>
      </p>

      <ConfirmDialog
        open={open && choice !== null}
        onClose={() => {
          write.reset();
          setOpen(false);
        }}
        title={t('settings.signInPolicy.confirm.title', 'Require {method} for admins?', { method: label })}
        description={t(
          'settings.signInPolicy.confirm.description',
          'This applies to your own session too: you will be asked to confirm it is you right after saving. Admins who have not set up this method must set it up first, or they cannot use the CRM.',
        )}
        confirmLabel={t('settings.signInPolicy.confirm.confirm', 'Change policy')}
        pendingLabel={t('settings.signInPolicy.saving', 'Saving…')}
        write={write}
        onConfirm={() => {
          if (choice !== null) void send(choice);
        }}
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
      >
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          <Link to={SECOND_FACTOR_PAGE} className={textLink}>
            {t('settings.signInPolicy.confirm.link', 'Set up your second factor first')}
          </Link>
        </p>
      </ConfirmDialog>
    </FormErrorsProvider>
  );
}

function ChoiceRadio({ choice }: { choice: Choice }) {
  const lineId = useId();
  const words = WORDS[choice];
  return (
    <Radio
      value={choice}
      aria-label={words.label()}
      aria-describedby={lineId}
      className="items-start gap-3 [&>span:first-child]:mt-1"
    >
      <span className="flex flex-col gap-0.5">
        <span className="font-medium">{words.label()}</span>
        <span id={lineId} className="text-[length:var(--text-sm)] font-normal text-[var(--color-muted)]">
          {words.line()}
        </span>
      </span>
    </Radio>
  );
}
