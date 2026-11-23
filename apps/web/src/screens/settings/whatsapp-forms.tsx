// The connect sheet of the WhatsApp settings (M4-10).
//
// WRITE-ONLY CREDENTIAL. The API key and secret are typed into password fields that live in this form's React state,
// are sent once in the request body, and exist nowhere else: not in the address, not in browser storage, not in a query
// key, not in a log, not in an error (a refusal is worded from its code, never from what was sent). They are cleared
// after EVERY submit, whatever the answer, so a refused try never leaves them on the screen. Nothing is kept as a draft.
// The connect call is asynchronous: it answers 202 with a request, and the page polls that request.
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { type ConnectionRequest, connectNumber, useWhatsAppWrite } from './whatsapp-data';
import { type Check, checkId, checkPhone, checkSecret } from './whatsapp-rules';

const words = (check: Check): string | undefined =>
  check === 'required'
    ? fieldMessage('required')
    : check === 'tooLong'
      ? fieldMessage('maxLength')
      : check === 'format'
        ? t('whatsapp.field.idFormat', 'Use letters, numbers, hyphens and underscores only.')
        : undefined;

/** Fields that hold a credential: never filled in by the browser, never spell-checked, never offered to a manager. */
const SECRET = {
  autoComplete: 'new-password',
  spellCheck: false,
  autoCapitalize: 'off',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

export function ConnectForm({
  onClose,
  onStarted,
}: {
  onClose: () => void;
  onStarted: (request: ConnectionRequest) => void;
}) {
  const [accountId, setAccountId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [phone, setPhone] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useWhatsAppWrite(connectNumber, (field) =>
    ['account_id', 'channel_id', 'api_key', 'api_secret', 'display_phone'].includes(field) ? field : null,
  );
  const submit = async () => {
    const found = {
      account_id: words(checkId(accountId)),
      channel_id: words(checkId(channelId)),
      api_key: words(checkSecret(apiKey)),
      api_secret: words(checkSecret(apiSecret)),
      display_phone: words(checkPhone(phone)),
    };
    setErrors(found);
    if (Object.values(found).some(Boolean)) return;
    const body = {
      account_id: accountId.trim(),
      channel_id: channelId.trim(),
      api_key: apiKey,
      api_secret: apiSecret,
      display_phone: phone.trim(),
    };
    // the secret leaves the screen the moment it is sent, whatever the answer is
    setApiKey('');
    setApiSecret('');
    const request = await write.submit(body);
    if (request) {
      onStarted(request);
      onClose();
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('whatsapp.connect.submit', 'Connect number')}
      pendingLabel={t('whatsapp.connect.pending', 'Connecting…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="account_id"
        label={t('whatsapp.field.accountId', 'Gallabox account ID')}
        value={accountId}
        onChange={setAccountId}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.account_id ? { error: errors.account_id } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <FormField
        name="channel_id"
        label={t('whatsapp.field.channelId', 'Channel ID')}
        description={t('whatsapp.field.channelId.help', 'The WhatsApp channel of this number in Gallabox.')}
        value={channelId}
        onChange={setChannelId}
        isRequired
        validationBehavior="aria"
        {...(errors.channel_id ? { error: errors.channel_id } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <FormField
        name="api_key"
        label={t('whatsapp.field.apiKey', 'API key')}
        description={t(
          'whatsapp.field.apiKey.help',
          'Kept on the server. You can replace it later, but not read it.',
        )}
        type="password"
        value={apiKey}
        onChange={setApiKey}
        isRequired
        validationBehavior="aria"
        {...(errors.api_key ? { error: errors.api_key } : {})}
      >
        <Input {...SECRET} />
      </FormField>
      <FormField
        name="api_secret"
        label={t('whatsapp.field.apiSecret', 'API secret')}
        description={t(
          'whatsapp.field.apiSecret.help',
          'Kept on the server. If Gallabox refuses the connection, enter it again.',
        )}
        type="password"
        value={apiSecret}
        onChange={setApiSecret}
        isRequired
        validationBehavior="aria"
        {...(errors.api_secret ? { error: errors.api_secret } : {})}
      >
        <Input {...SECRET} />
      </FormField>
      <FormField
        name="display_phone"
        label={t('whatsapp.field.displayPhone', 'Number to display')}
        description={t(
          'whatsapp.field.displayPhone.help',
          'How this number is shown to your team, with its country code.',
        )}
        type="tel"
        value={phone}
        onChange={setPhone}
        isRequired
        validationBehavior="aria"
        {...(errors.display_phone ? { error: errors.display_phone } : {})}
      >
        <Input dir="ltr" autoComplete="off" />
      </FormField>
    </SheetForm>
  );
}
