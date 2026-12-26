// The sheet that connects a Meta dataset, or replaces the token of a connection (M16-12b). A first Connect sends no If-Match; a
// replace (a Swap) sends the version of the connection it replaces, and a connection that waits for its token is mended the same
// way. The server asks for a second factor verified in the last 10 minutes: the sheet then says so with the link, keeps what was
// typed, and the person presses the button again.
//
// WRITE-ONLY TOKEN (the same rule as the Facebook Page form): the token lives in this form's React state, is sent once in the
// request body and is cleared as soon as the send is over, whatever the answer. It is not in the address, in browser storage,
// in a query key, in a log or in an error, and it is never shown back. Meta is not asked here: "saved" does not mean "works",
// the first result shows that. A warning in the answer is a note, never a stop.
import { useQueryClient } from '@tanstack/react-query';
import { CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { type ConnectBody, connectMeta, ROOT, useAdWrite } from './results-data';
import { Notes, stepUpAction } from './results-parts';
import type { AdConnection, AdPlatformRow, Purpose } from './results-rules';
import { platformName, purposeHelp, savedNothingSent } from './results-words';

type Made = components['schemas']['AdResultConnectionMade'];

/** Fields that hold a credential: never filled in by the browser, never spell-checked, never offered to a password manager. */
const SECRET = {
  autoComplete: 'new-password',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  dir: 'ltr',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

const ACCOUNT_MAX = 64;
const TOKEN_MAX = 2_000;

export function ConnectionForm({
  platform,
  purpose,
  connection,
  sendingAvailable,
  onClose,
}: {
  platform: AdPlatformRow['platform'];
  purpose: Purpose;
  /** the connection this replaces as it was when the sheet opened; none: the first Connect */
  connection?: AdConnection;
  sendingAvailable: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const swap = connection !== undefined;
  const whatsapp = purpose === 'whatsapp';
  // the version the person started from; it moves on only after Reload, never because the list behind the sheet was read again
  const [base, setBase] = useState<{ id: string; version: number } | null>(
    connection ? { id: connection.id, version: connection.version } : null,
  );
  const [account, setAccount] = useState(connection?.account_id ?? '');
  const [waAccount, setWaAccount] = useState(connection?.wa_account_id ?? '');
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [stepUp, setStepUp] = useState(false);
  const [made, setMade] = useState<Made | null>(null);
  const write = useAdWrite<ConnectBody, Made>({
    ...(base ? { recordId: base.id, version: base.version } : {}),
    send: connectMeta(purpose),
    place: (f) => (['account_id', 'wa_account_id', 'token'].includes(f) ? f : null),
    inSheet: true,
    typed: 'token',
    onStepUp: setStepUp,
  });

  const submit = async () => {
    setStepUp(false);
    const found: Record<string, string | undefined> = {
      account_id:
        account.trim() === '' || account.trim().length > ACCOUNT_MAX ? fieldMessage('required') : undefined,
      wa_account_id:
        whatsapp && (waAccount.trim() === '' || waAccount.trim().length > ACCOUNT_MAX)
          ? fieldMessage('required')
          : undefined,
      token:
        token.trim() === ''
          ? fieldMessage('required')
          : token.trim().length > TOKEN_MAX
            ? fieldMessage('maxLength')
            : undefined,
    };
    setErrors(found);
    if (found.account_id || found.wa_account_id || found.token) return;
    const body: ConnectBody = {
      account_id: account.trim(),
      ...(whatsapp ? { wa_account_id: waAccount.trim() } : {}),
      token: token.trim(),
    };
    const answer = await write.submit(body);
    // the token leaves this form's state as soon as the send is over, whatever the answer
    setToken('');
    if (answer) setMade(answer);
  };

  // 412: read the page again; the next save carries the newest version of the connection for this purpose (or none, when it is gone)
  const reload = async () => {
    await write.refresh();
    const rows = queryClient.getQueryData<{ rows: AdPlatformRow[] }>([ROOT, 'platforms'])?.rows;
    const latest = rows
      ?.find((p) => p.platform === platform)
      ?.connections.find(
        (c) => c.purpose === purpose && (c.status === 'active' || c.status === 'needs_token'),
      );
    setBase(latest ? { id: latest.id, version: latest.version } : null);
    write.reset();
  };

  if (made) {
    return (
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p role="status" className="flex items-start gap-2 font-medium text-[var(--color-ink)]">
          <Icon
            icon={CircleCheck}
            name="CircleCheck"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-success)]"
          />
          <span>
            {sendingAvailable
              ? t('ads.results.connect.saved', 'Saved. The first result will show whether it works.')
              : savedNothingSent()}
          </span>
        </p>
        <Notes codes={made.warnings} label={t('ads.results.connect.notes', 'Notes about this connection')} />
        <div className="mt-auto flex justify-end">
          <Button onPress={onClose}>{t('ads.results.connect.done', 'Done')}</Button>
        </div>
      </div>
    );
  }

  return (
    <SheetForm
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      submitLabel={
        swap ? t('ads.results.connect.replace', 'Replace token') : t('ads.results.connect.submit', 'Connect')
      }
      pendingLabel={t('ads.results.connect.pending', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {purposeHelp(platform, purpose)}
      </p>
      <FormField
        name="account_id"
        label={t('ads.results.connect.account', 'Dataset number')}
        description={t(
          'ads.results.connect.account.help',
          'The number of the dataset in Events Manager. Spaces and dashes are fine.',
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
      {whatsapp ? (
        <FormField
          name="wa_account_id"
          label={t('ads.results.connect.waAccount', 'WhatsApp business account number')}
          description={t(
            'ads.results.connect.waAccount.help',
            'The number of the WhatsApp business account that runs the ads.',
          )}
          value={waAccount}
          onChange={setWaAccount}
          isRequired
          validationBehavior="aria"
          {...(errors.wa_account_id ? { error: errors.wa_account_id } : {})}
        >
          <Input dir="ltr" inputMode="numeric" autoComplete="off" spellCheck={false} />
        </FormField>
      ) : null}
      <FormField
        name="token"
        label={t('ads.results.connect.token', 'Access token')}
        description={t(
          'ads.results.connect.token.help',
          'Made in Events Manager for this dataset. It is kept safe and never shown again. It is cleared from this form once you send it. {platform} is not asked yet: the first result shows whether it works.',
          { platform: platformName(platform) },
        )}
        type="password"
        value={token}
        onChange={setToken}
        isRequired
        validationBehavior="aria"
        {...(errors.token ? { error: errors.token } : {})}
      >
        <Input {...SECRET} />
      </FormField>
    </SheetForm>
  );
}
