// The one "Confirm it's you" dialog (M10-19, PADR-095). While the workspace's sign-in policy holds this session, the API
// answers every read with 403 `second_factor_required`. The API client raises that once (api/hold.ts) and this dialog,
// mounted in the app shell, asks for a second factor instead of every screen showing a broken state.
// - It offers what the person has: a code from an authenticator app and/or a passkey (the paths the API allows while a
//   session is held). With neither, it says so and links to Settings > Account > Second factor. It is not shown on that
//   screen, where the person is doing exactly this.
// - Confirming ends the hold and every screen reads again. If the next read is held again, the method used is not one
//   the workspace requires: the dialog stays and says so in words.
// - It is answered, not dismissed (no Escape, no click outside): the screens behind it have nothing to show. Sign out is
//   always offered, so a person who cannot confirm is never trapped.
import { useQueryClient } from '@tanstack/react-query';
import { Fingerprint, RefreshCw } from 'lucide-react';
import { type FormEvent, useEffect, useState, useSyncExternalStore } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { logout } from '@/api/auth';
import { policyHold } from '@/api/hold';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { textLink } from '@/records/link-style';
import {
  passkeysSupported,
  usePasskeys,
  useTotpCredentials,
  useVerifySecondFactor,
  useVerifyWithPasskey,
} from '@/records/second-factor';
import { passkeyRefusal, refusal } from '@/records/second-factor-words';
import { t } from '@/records/t';

const SECOND_FACTOR_PAGE = '/settings/account/second-factor';

export function PolicyHoldDialog() {
  const held = useSyncExternalStore(policyHold.subscribe, policyHold.get, () => false);
  const here = useLocation().pathname;
  // `busy`: a confirmation is on its way or the screens are reading again. The client ends the hold the moment the
  // confirmation is accepted, so without this the dialog would close (and drop its own result) before the reads ran.
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(false);
  // the person is on the screen that sets a second factor up: asking here would be asking twice
  const open = (held || busy) && here !== SECOND_FACTOR_PAGE;
  useEffect(() => {
    if (!open) setAgain(false);
  }, [open]);

  return (
    <DialogContent
      isOpen={open}
      isDismissable={false}
      isKeyboardDismissDisabled
      onOpenChange={() => undefined}
    >
      <Body again={again} onAgain={setAgain} busy={busy} onBusy={setBusy} />
    </DialogContent>
  );
}

function Body({
  again,
  onAgain,
  busy,
  onBusy,
}: {
  again: boolean;
  onAgain: (again: boolean) => void;
  busy: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const totp = useTotpCredentials();
  const canPasskey = passkeysSupported();
  const passkeys = usePasskeys();
  const verify = useVerifySecondFactor();
  const verifyPasskey = useVerifyWithPasskey();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  // after a confirmation the client has already ended the hold; every screen reads again, and a read that is held
  // again means the method used is not one this workspace asks for
  const confirmed = async () => {
    setCode('');
    await queryClient.invalidateQueries();
    if (policyHold.get()) onAgain(true);
    onBusy(false);
  };

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const entered = code.trim();
    if (entered === '') {
      setError(t('settings.secondFactor.codeRequired', 'Enter the code your app shows.'));
      return;
    }
    setError(null);
    onAgain(false);
    onBusy(true);
    verify.mutate(entered, {
      onSuccess: () => void confirmed(),
      onError: (e) => {
        setError(refusal(e));
        onBusy(false);
      },
    });
  };

  const submitPasskey = () => {
    if (busy) return;
    setError(null);
    onAgain(false);
    onBusy(true);
    verifyPasskey.mutate(undefined, {
      onSuccess: () => void confirmed(),
      onError: (e) => {
        setError(passkeyRefusal(e)); // null: the person closed the browser's prompt, nothing to say
        onBusy(false);
      },
    });
  };

  const signOut = () => {
    void logout()
      .catch(() => undefined)
      .finally(() => navigate('/sign-in', { replace: true }));
  };

  const loading = totp.isPending || (canPasskey && passkeys.isPending);
  const failed = totp.isError || (canPasskey && passkeys.isError);
  const haveApp = (totp.data?.data.length ?? 0) > 0;
  const havePasskey = canPasskey && (passkeys.data?.data.length ?? 0) > 0;
  const message = again
    ? t(
        'policyHold.again',
        'That worked, but your workspace asks for a different second factor. Use the other one, or set it up in your account.',
      )
    : error;

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('policyHold.title', 'Confirm it’s you')}</DialogTitle>
        <DialogDescription>
          {t(
            'policyHold.description',
            'Your workspace asks admins for a second factor before they go on. Confirm it once and this page loads.',
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pt-4">
        {message ? (
          <p
            role="alert"
            className="rounded-[var(--radius-control)] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            {message}
          </p>
        ) : null}
        {loading ? (
          <Spinner size="sm" aria-label={t('policyHold.loading', 'Checking what you have set up')} />
        ) : failed ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-[length:var(--text-sm)] text-[var(--color-danger)]" role="alert">
              {t('policyHold.failed', 'We could not check what you have set up. Try again.')}
            </p>
            <Button
              variant="outline"
              size="sm"
              onPress={() => {
                void totp.refetch();
                if (canPasskey) void passkeys.refetch();
              }}
            >
              <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
              {t('form.retry', 'Try again')}
            </Button>
          </div>
        ) : haveApp || havePasskey ? (
          <>
            {haveApp ? (
              <form noValidate onSubmit={submitCode} className="flex flex-col gap-3">
                <FormField
                  name="policy-hold-code"
                  label={t('policyHold.code', 'Code from your authenticator app')}
                  value={code}
                  onChange={setCode}
                  validationBehavior="aria"
                >
                  <Input autoFocus autoComplete="off" inputMode="numeric" spellCheck={false} dir="ltr" />
                </FormField>
                <div>
                  <Button type="submit" isPending={busy}>
                    {t('policyHold.verify', 'Verify')}
                  </Button>
                </div>
              </form>
            ) : null}
            {havePasskey ? (
              <div className="flex flex-col gap-2">
                {haveApp ? (
                  <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t(
                      'policyHold.passkey.or',
                      'Or use a passkey. Your browser asks you to confirm on this device.',
                    )}
                  </p>
                ) : null}
                <div>
                  <Button
                    autoFocus={!haveApp}
                    variant={haveApp ? 'outline' : 'default'}
                    isPending={busy}
                    onPress={submitPasskey}
                  >
                    <Icon icon={Fingerprint} name="Fingerprint" className="size-4" />
                    {t('settings.secondFactor.verifyPasskey', 'Verify with a passkey')}
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t(
              'policyHold.none',
              'You have not set up an authenticator app or a passkey yet, so there is nothing to confirm with.',
            )}{' '}
            <Link to={SECOND_FACTOR_PAGE} className={textLink}>
              {t('policyHold.setUp', 'Set up a second factor')}
            </Link>
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={signOut}>
          {t('topbar.signOut', 'Sign out')}
        </Button>
      </DialogFooter>
    </>
  );
}
