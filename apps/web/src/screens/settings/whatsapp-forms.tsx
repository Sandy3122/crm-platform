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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import {
  type ConnectionRequest,
  connectNumber,
  setConnectionRegion,
  useWhatsAppWrite,
} from './whatsapp-data';
import { type Check, checkId, checkPhone, checkSecret } from './whatsapp-rules';
import { type Region, regionHint, regionLabel, regionWords } from './whatsapp-words';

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
  const [region, setRegion] = useState<Region>('default');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useWhatsAppWrite(connectNumber, (field) =>
    ['account_id', 'channel_id', 'api_key', 'api_secret', 'display_phone', 'region'].includes(field)
      ? field
      : null,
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
      region,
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
      <RegionSelect value={region} onChange={setRegion} />
    </SheetForm>
  );
}

/** M15-S8: the Gallabox region, Standard by default. A visible label and the hint under it (react-aria wires both). */
function RegionSelect({
  value,
  onChange,
  isDisabled = false,
}: {
  value: Region;
  onChange: (region: Region) => void;
  isDisabled?: boolean;
}) {
  return (
    <Select
      name="region"
      label={regionLabel()}
      description={regionHint()}
      selectedKey={value}
      isDisabled={isDisabled}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key) === 'ae' ? 'ae' : 'default');
      }}
    >
      <SelectItem id="default">{regionWords('default')}</SelectItem>
      <SelectItem id="ae">{regionWords('ae')}</SelectItem>
    </Select>
  );
}

/**
 * M15-S8: change the region of a connected number. Saved only on the button (never on a change of the list), and the
 * page reads the connection again after the save. A refusal (no right, gone, busy) is said in words under it.
 */
export function RegionSetting({
  connectionId,
  region,
  isDisabled,
  onClose,
}: {
  connectionId: string;
  region: Region;
  isDisabled: boolean;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<Region>(region);
  const write = useWhatsAppWrite(setConnectionRegion(connectionId));
  const save = async () => {
    const done = await write.submit({ region: choice });
    if (done) {
      toast(t('whatsapp.region.saved', 'Gallabox region saved'));
      onClose();
    }
  };
  return (
    <div data-state="region-setting" className="flex flex-col gap-2">
      <div className="w-full sm:max-w-80">
        <RegionSelect value={choice} onChange={setChoice} isDisabled={isDisabled || write.pending} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          isDisabled={isDisabled || choice === region}
          isPending={write.pending}
          onPress={() => void save()}
        >
          {t('whatsapp.region.save', 'Save region')}
        </Button>
        <Button variant="ghost" size="sm" isDisabled={write.pending} onPress={onClose}>
          {t('whatsapp.region.cancel', 'Cancel')}
        </Button>
      </div>
      {write.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
    </div>
  );
}
