// The sheet that signs a business in with Google (M16-14a). The person types the Google Ads account number (10 digits) and, when the
// account is reached through a manager account, that number too, then presses "Sign in with Google": the server answers with
// Google's own address and this page opens it. Google sends the person back to /ads/connections?google=..., where the page tells
// how it ended. Nothing is stored by this form: no token and no code are ever typed or seen here, and nothing but the two numbers
// is sent. A first sign-in sends no If-Match; signing in again (other numbers, or after the access ended) sends the version of the
// connection that is shown. The server asks for a second factor verified in the last 10 minutes: the sheet says so with the link,
// keeps what was typed, and the person presses the button again.
//
// There is no "developer token" anywhere: Google ended it for this kind of sending (2026-09-09), so it is never asked for.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { type GoogleStart, ROOT, startGoogleSignIn, useAdWrite } from './results-data';
import { stepUpAction } from './results-parts';
import type { AdConnection, AdPlatformRow } from './results-rules';
import { googleFieldWords } from './results-words';

const DIGITS = /^\d{10}$/;
/** Google Ads shows the number as 123-456-7890; spaces and dashes are fine, the digits must be ten. */
const digitsOf = (v: string): string => v.replace(/[\s-]/g, '');

/** Only an https address is opened: the server's answer is Google's page, and nothing else is ever followed. */
function opened(address: string): boolean {
  try {
    return new URL(address).protocol === 'https:';
  } catch {
    return false;
  }
}

export function GoogleForm({
  connection,
  onClose,
}: {
  /** the connection this signs in again for, as it was when the sheet opened; none: the first sign-in */
  connection?: AdConnection;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [base, setBase] = useState<{ id: string; version: number } | null>(
    connection ? { id: connection.id, version: connection.version } : null,
  );
  const [account, setAccount] = useState(connection?.account_id ?? '');
  const [login, setLogin] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [stepUp, setStepUp] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const write = useAdWrite<GoogleStart, { address: string }>({
    ...(base ? { recordId: base.id, version: base.version } : {}),
    send: startGoogleSignIn,
    place: (f) => (['account_id', 'login_account_id'].includes(f) ? f : null),
    words: googleFieldWords,
    inSheet: true,
    typed: 'kept',
    onStepUp: setStepUp,
  });

  const submit = async () => {
    setStepUp(false);
    const found: Record<string, string | undefined> = {
      account_id: DIGITS.test(digitsOf(account.trim()))
        ? undefined
        : account.trim() === ''
          ? fieldMessage('required')
          : (googleFieldWords('account_id', 'invalid') ?? undefined),
      login_account_id:
        login.trim() === '' || DIGITS.test(digitsOf(login.trim()))
          ? undefined
          : (googleFieldWords('login_account_id', 'invalid') ?? undefined),
    };
    setErrors(found);
    if (found.account_id || found.login_account_id) return;
    const answer = await write.submit({
      account_id: digitsOf(account.trim()),
      ...(login.trim() !== '' ? { login_account_id: digitsOf(login.trim()) } : {}),
    });
    if (!answer) return;
    if (!opened(answer.address)) {
      setErrors({ account_id: googleFieldWords('platform', 'not_available') ?? undefined });
      return;
    }
    // the person leaves for Google; the button stays disabled until the page is gone
    setLeaving(true);
    window.location.assign(answer.address);
  };

  // 412: read the page again; the next sign-in carries the newest version of the connection (or none, when it is gone)
  const reload = async () => {
    await write.refresh();
    const rows = queryClient.getQueryData<{ rows: AdPlatformRow[] }>([ROOT, 'platforms'])?.rows;
    const latest = rows
      ?.find((p) => p.platform === 'google')
      ?.connections.find(
        (c) => c.purpose === 'results' && (c.status === 'active' || c.status === 'needs_token'),
      );
    setBase(latest ? { id: latest.id, version: latest.version } : null);
    write.reset();
  };

  return (
    <SheetForm
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      submitLabel={
        leaving
          ? t('ads.google.sheet.leaving', 'Going to Google…')
          : t('ads.google.sheet.submit', 'Sign in with Google')
      }
      pendingLabel={t('ads.google.sheet.pending', 'Starting…')}
      onSubmit={() => {
        if (!leaving) void submit();
      }}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'ads.google.sheet.intro',
          'You leave for Google, sign in there and come back here. Google asks for the permission to send results. Nothing is changed until you are back.',
        )}
      </p>
      <FormField
        name="account_id"
        label={t('ads.google.sheet.account', 'Google Ads account number')}
        description={t(
          'ads.google.sheet.account.help',
          'The 10-digit number at the top of Google Ads, for example 123-456-7890.',
        )}
        value={account}
        onChange={setAccount}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.account_id ? { error: errors.account_id } : {})}
      >
        <Input dir="ltr" inputMode="numeric" autoComplete="off" spellCheck={false} />
      </FormField>
      <FormField
        name="login_account_id"
        label={t('ads.google.sheet.login', 'Manager account number (only if you have one)')}
        description={t(
          'ads.google.sheet.login.help',
          'Fill it in when you reach the account above through a manager account. When you sign in again, type it again.',
        )}
        value={login}
        onChange={setLogin}
        validationBehavior="aria"
        {...(errors.login_account_id ? { error: errors.login_account_id } : {})}
      >
        <Input dir="ltr" inputMode="numeric" autoComplete="off" spellCheck={false} />
      </FormField>
    </SheetForm>
  );
}
