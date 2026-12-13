// Settings > Account > Second factor (M10-09). API: GET /v1/me/second-factor/totp, POST .../totp/enroll, .../totp/confirm,
// DELETE .../totp/{id}, POST .../verify. It is about the signed-in person's own account, so it needs no permission.
// - Set up: "Set up an authenticator app" asks the server for a secret and shows it ONCE, as text to type into the app
//   (and a link that opens it on a phone). The secret lives in this screen's state only: never in storage, the address
//   or the title, and it is dropped when the app is confirmed, when setup is cancelled and when the screen closes. A
//   person at most holds two apps; the server says so, and the screen passes it on in words.
// - Confirm: the first code from the app makes it active.
// - Verify now: a code from an app marks THIS session as verified for ten minutes, which approving operator access
//   needs. A wrong code is worded here; too many wrong codes in a row are blocked by the server (429).
// - Remove: ends one app (needs a verification from the last ten minutes; the screen tells the person to verify first).
// - What counts as active comes from the list, and also from a confirmation made on this screen, so the app that was
//   just confirmed shows at once even while the list is read again.
import { KeyRound, Smartphone, Trash2 } from 'lucide-react';
import { type FormEvent, useRef, useState } from 'react';
import { ApiError, problemMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime } from '@/lib/format';
import { EmptyPlace } from '@/records/display';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import {
  useBeginTotpEnrollment,
  useConfirmTotp,
  useRemoveTotp,
  useTotpCredentials,
  useVerifySecondFactor,
} from '@/records/second-factor';
import { t } from '@/records/t';
import { SettingsPage } from './frame';

interface Credential {
  id: string;
  created_at: string;
  confirmed_at: string;
}

interface Pending {
  id: string;
  secret: string;
  uri: string | null;
  expires_at: string;
}

/** Words for a refusal on this screen. */
function refusal(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return t(
      'settings.secondFactor.offline',
      'We could not reach the server. Check your connection and try again.',
    );
  }
  if (error.status === 403 && error.code === 'second_factor_required') {
    return t(
      'settings.secondFactor.needsVerify',
      'This needs a second factor verified in the last 10 minutes. Verify your second factor under Verify now, then try again.',
    );
  }
  const first = error.fieldErrors[0];
  if (first?.field === 'code' && first.code === 'not_accepted') {
    return t(
      'settings.secondFactor.notAccepted',
      'That code was not accepted. Check the code in your app and try again.',
    );
  }
  if (first?.field === 'id' && first.code === 'expired') {
    return t(
      'settings.secondFactor.expired',
      'This setup took longer than 10 minutes and has expired. Start again.',
    );
  }
  if (first?.field === 'kind' && first.code === 'too_many_credentials') {
    return t(
      'settings.secondFactor.tooMany',
      'You already have two authenticator apps. Remove one before adding another.',
    );
  }
  if (error.status === 429) {
    return t('settings.secondFactor.blocked', 'Too many wrong codes. Wait about 15 minutes and try again.');
  }
  return problemMessage(error);
}

export function Component() {
  const list = useTotpCredentials();
  const place = useLocations().placeFor(null);
  const begin = useBeginTotpEnrollment();
  const confirm = useConfirmTotp();
  const remove = useRemoveTotp();
  const verify = useVerifySecondFactor();

  const [pending, setPending] = useState<Pending | null>(null);
  const [confirmCode, setConfirmCode] = useState('');
  const [verifyCode, setVerifyCode] = useState('');
  // apps confirmed or removed on this screen, so the list is right before it is read again
  const [added, setAdded] = useState<Credential[]>([]);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const verifyRef = useRef<HTMLInputElement>(null);

  const fromServer: Credential[] = list.data?.data ?? [];
  const credentials = [...fromServer, ...added.filter((a) => !fromServer.some((c) => c.id === a.id))].filter(
    (c) => !removed.has(c.id),
  );
  const stamp = (iso: string) => formatDateTime(iso, place);

  const start = () => {
    setStartError(null);
    setConfirmError(null);
    setConfirmCode('');
    begin.mutate(undefined, {
      onSuccess: (answer) => {
        setPending(
          answer.secret
            ? {
                id: answer.id,
                secret: answer.secret,
                uri: answer.otpauth_uri?.startsWith('otpauth://') ? answer.otpauth_uri : null,
                expires_at: answer.expires_at,
              }
            : null,
        );
        if (!answer.secret) {
          setStartError(
            t('settings.secondFactor.noSecret', 'The setup could not be shown again. Start again.'),
          );
        }
        begin.reset();
      },
      onError: (error) => setStartError(refusal(error)),
    });
  };

  const stop = () => {
    setPending(null);
    setConfirmCode('');
    setConfirmError(null);
  };

  const submitConfirm = (event: FormEvent) => {
    event.preventDefault();
    if (!pending || confirm.isPending) return;
    const code = confirmCode.trim();
    if (code === '') {
      setConfirmError(t('settings.secondFactor.codeRequired', 'Enter the code your app shows.'));
      return;
    }
    setConfirmError(null);
    confirm.mutate(
      { id: pending.id, code },
      {
        onSuccess: (done) => {
          const at = new Date().toISOString();
          setAdded((all) => [...all, { id: done.id, created_at: at, confirmed_at: at }]);
          stop();
        },
        onError: (error) => {
          setConfirmError(refusal(error));
          requestAnimationFrame(() => confirmRef.current?.focus());
        },
      },
    );
  };

  const submitVerify = (event: FormEvent) => {
    event.preventDefault();
    if (verify.isPending) return;
    const code = verifyCode.trim();
    if (code === '') {
      setVerifyError(t('settings.secondFactor.codeRequired', 'Enter the code your app shows.'));
      return;
    }
    setVerifyError(null);
    verify.mutate(code, {
      onSuccess: (done) => {
        setVerifiedAt(done.verified_at);
        setVerifyCode('');
        setRemoveError(null);
      },
      onError: (error) => {
        setVerifiedAt(null);
        setVerifyError(refusal(error));
      },
    });
  };

  const takeOut = (id: string) => {
    if (remove.isPending) return;
    setRemoveError(null);
    remove.mutate(id, {
      onSuccess: () => {
        setRemoved((all) => new Set(all).add(id));
        setAdded((all) => all.filter((a) => a.id !== id));
      },
      onError: (error) => {
        setRemoveError(refusal(error));
        verifyRef.current?.focus();
      },
    });
  };

  return (
    <SettingsPage
      title={t('settings.secondFactor.title', 'Second factor')}
      description={t(
        'settings.secondFactor.description',
        'An authenticator app on your phone gives a code that proves it is you. Some actions, such as approving operator access, ask for one.',
      )}
    >
      <div className="flex max-w-3xl flex-col gap-6">
        <section aria-labelledby="sf-apps" className="flex flex-col gap-3">
          <h2 id="sf-apps" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
            {t('settings.secondFactor.apps', 'Your authenticator apps')}
          </h2>
          {removeError ? <Alert>{removeError}</Alert> : null}
          {credentials.length > 0 ? (
            <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
              <Table aria-label={t('settings.secondFactor.table', 'Authenticator apps')}>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('settings.secondFactor.col.app', 'App')}</TableHead>
                    <TableHead scope="col">{t('settings.secondFactor.col.state', 'State')}</TableHead>
                    <TableHead scope="col">{t('settings.secondFactor.col.added', 'Added')}</TableHead>
                    <TableHead scope="col">
                      <span className="sr-only">{t('settings.secondFactor.col.actions', 'Actions')}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {credentials.map((c, index) => (
                    <TableRow key={c.id}>
                      <TableCell className="font-medium">
                        {t('settings.secondFactor.appName', 'Authenticator app {n}', { n: index + 1 })}
                      </TableCell>
                      <TableCell>
                        <Badge variant="success">{t('settings.secondFactor.active', 'Active')}</Badge>
                      </TableCell>
                      <TableCell>{stamp(c.confirmed_at)}</TableCell>
                      <TableCell>
                        <div className="flex justify-end">
                          <Button
                            size="sm"
                            variant="outline"
                            aria-label={t(
                              'settings.secondFactor.remove.label',
                              'Remove authenticator app {n}',
                              { n: index + 1 },
                            )}
                            isPending={remove.isPending && remove.variables === c.id}
                            onPress={() => takeOut(c.id)}
                          >
                            <Icon icon={Trash2} name="Trash2" className="size-4" />
                            {t('settings.secondFactor.remove', 'Remove')}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : list.status === 'pending' ? (
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('settings.secondFactor.loading', 'Loading your authenticator apps…')}
            </p>
          ) : list.status === 'error' ? (
            <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
          ) : (
            <EmptyPlace
              icon={Smartphone}
              iconName="Smartphone"
              title={t('settings.secondFactor.empty.title', 'No authenticator app yet')}
              description={t(
                'settings.secondFactor.empty.description',
                'Set one up to approve operator access and other protected actions.',
              )}
            />
          )}
        </section>

        <section aria-labelledby="sf-setup" className="flex flex-col gap-3">
          <h2 id="sf-setup" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
            {t('settings.secondFactor.setup.heading', 'Add an authenticator app')}
          </h2>
          {startError ? <Alert>{startError}</Alert> : null}
          {pending ? (
            <form
              noValidate
              onSubmit={submitConfirm}
              className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
            >
              <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {t(
                  'settings.secondFactor.setup.steps',
                  'In your authenticator app, add an account by entering this key. It is shown only now. Then type the code the app shows to finish. You have 10 minutes.',
                )}
              </p>
              <div className="flex flex-col gap-1">
                <span className="text-[length:var(--text-xs)] font-medium text-[var(--color-muted)]">
                  {t('settings.secondFactor.setup.key', 'Setup key')}
                </span>
                <code
                  dir="ltr"
                  className="block select-all break-all rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 font-mono text-[length:var(--text-base)] tracking-wider text-[var(--color-ink)]"
                >
                  {pending.secret}
                </code>
                {pending.uri ? (
                  <a href={pending.uri} className={`${textLink} w-fit text-[length:var(--text-sm)]`}>
                    {t('settings.secondFactor.setup.open', 'Open in an app on this device')}
                  </a>
                ) : null}
              </div>
              {confirmError ? (
                <div ref={confirmRef} tabIndex={-1} className="outline-none">
                  <Alert>{confirmError}</Alert>
                </div>
              ) : null}
              <FormField
                name="confirm-code"
                label={t('settings.secondFactor.confirmCode', 'Confirmation code')}
                description={t('settings.secondFactor.confirmCode.help', 'The 6 digits your app shows.')}
                value={confirmCode}
                onChange={setConfirmCode}
                validationBehavior="aria"
              >
                <Input autoComplete="off" inputMode="numeric" spellCheck={false} dir="ltr" />
              </FormField>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" isPending={confirm.isPending}>
                  {t('settings.secondFactor.confirm', 'Confirm')}
                </Button>
                <Button variant="outline" onPress={stop} isDisabled={confirm.isPending}>
                  {t('settings.secondFactor.cancel', 'Cancel setup')}
                </Button>
              </div>
            </form>
          ) : (
            <div>
              <Button
                variant={credentials.length > 0 ? 'outline' : 'default'}
                isPending={begin.isPending}
                onPress={start}
              >
                <Icon icon={KeyRound} name="KeyRound" className="size-4" />
                {t('settings.secondFactor.setup', 'Set up an authenticator app')}
              </Button>
            </div>
          )}
        </section>

        {credentials.length > 0 ? (
          <section aria-labelledby="sf-verify" className="flex flex-col gap-3">
            <h2
              id="sf-verify"
              className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]"
            >
              {t('settings.secondFactor.verify.heading', 'Verify your second factor')}
            </h2>
            <form
              noValidate
              onSubmit={submitVerify}
              className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
            >
              <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t(
                  'settings.secondFactor.verify.help',
                  'Enter a code from your app. This session then counts as verified for 10 minutes.',
                )}
              </p>
              {verifyError ? <Alert>{verifyError}</Alert> : null}
              {verifiedAt ? (
                <p
                  role="status"
                  className="text-[length:var(--text-sm)] font-medium text-[var(--color-success)]"
                >
                  {t('settings.secondFactor.verified', 'Verified at {when}. It counts for 10 minutes.', {
                    when: stamp(verifiedAt),
                  })}
                </p>
              ) : null}
              <FormField
                name="verify-code"
                label={t('settings.secondFactor.verifyCode', 'Verification code')}
                value={verifyCode}
                onChange={setVerifyCode}
                validationBehavior="aria"
              >
                <Input ref={verifyRef} autoComplete="off" inputMode="numeric" spellCheck={false} dir="ltr" />
              </FormField>
              <div>
                <Button type="submit" isPending={verify.isPending}>
                  {t('settings.secondFactor.verify', 'Verify now')}
                </Button>
              </div>
            </form>
          </section>
        ) : null}
      </div>
    </SettingsPage>
  );
}

function Alert({ children }: { children: string }) {
  return (
    <p
      role="alert"
      className="rounded-[var(--radius-control)] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-danger)]"
    >
      {children}
    </p>
  );
}
