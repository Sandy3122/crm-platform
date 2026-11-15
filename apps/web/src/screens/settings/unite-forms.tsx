// The three sheets of the Unite settings (M3-12): add a connection, replace its credentials, connect a Location.
//
// WRITE-ONLY CREDENTIAL. The App ID and the key are typed into fields that live in this form's React state, are sent
// once in the request body, and exist nowhere else: not in the address, not in browser storage, not in a query key,
// not in a log, not in an error (a refusal is worded from its code, never from what was sent). The sheet unmounts its
// form when it closes, which drops the state; nothing is kept as a draft and no field is ever filled in again. The
// key field is a password field with autocomplete off, so the browser neither shows it nor offers to remember it.
// The optional first token follows exactly the same rules as the key; it is sent only when something was typed.
import { CircleAlert } from 'lucide-react';
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import {
  type Binding,
  bindLocation,
  type Connection,
  createConnection,
  rotateCredentials,
  useUniteWrite,
} from './unite-data';
import { EnvironmentBadge } from './unite-parts';
import { type Check, checkOptional, checkText, credentialBody, LIMITS } from './unite-rules';
import { bookingsWord } from './unite-words';

const words = (check: Check): string | undefined =>
  check === 'required'
    ? fieldMessage('required')
    : check === 'tooLong'
      ? fieldMessage('maxLength')
      : undefined;

/** Fields that hold a credential: never filled in by the browser, never spell-checked, never offered to a manager. */
const SECRET = {
  autoComplete: 'off',
  spellCheck: false,
  autoCapitalize: 'off',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

function CredentialFields({
  appId,
  appKey,
  initialToken,
  setAppId,
  setAppKey,
  setInitialToken,
  errors,
}: {
  appId: string;
  appKey: string;
  initialToken: string;
  setAppId: (v: string) => void;
  setAppKey: (v: string) => void;
  setInitialToken: (v: string) => void;
  errors: Record<string, string | undefined>;
}) {
  return (
    <>
      <FormField
        name="app_id"
        label={t('unite.field.appId', 'App ID')}
        description={t(
          'unite.field.appId.help',
          'From your Unite account. It is not shown again after you save.',
        )}
        value={appId}
        onChange={setAppId}
        isRequired
        validationBehavior="aria"
        {...(errors.app_id ? { error: errors.app_id } : {})}
      >
        <Input {...SECRET} />
      </FormField>
      <FormField
        name="app_key"
        label={t('unite.field.appKey', 'App key')}
        description={t(
          'unite.field.appKey.help',
          'Kept on the server and never shown again. You can replace it later, not read it.',
        )}
        type="password"
        value={appKey}
        onChange={setAppKey}
        isRequired
        validationBehavior="aria"
        {...(errors.app_key ? { error: errors.app_key } : {})}
      >
        <Input {...SECRET} />
      </FormField>
      <FormField
        name="initial_token"
        label={t('unite.field.initialToken', 'First token (optional)')}
        description={t(
          'unite.field.initialToken.help',
          'Only if Unite sent you one with your App ID and key. Most connections do not need it. It is not shown again after you save.',
        )}
        type="password"
        value={initialToken}
        onChange={setInitialToken}
        validationBehavior="aria"
        {...(errors.initial_token ? { error: errors.initial_token } : {})}
      >
        <Input {...SECRET} />
      </FormField>
    </>
  );
}

export function CreateConnectionForm({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [environment, setEnvironment] = useState<'sandbox' | 'production'>('sandbox');
  const [appId, setAppId] = useState('');
  const [appKey, setAppKey] = useState('');
  const [initialToken, setInitialToken] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useUniteWrite({
    op: 'create',
    place: (field) =>
      ['name', 'environment', 'app_id', 'app_key', 'initial_token'].includes(field) ? field : null,
    call: createConnection,
  });
  const submit = async () => {
    const found = {
      name: words(checkText(name, LIMITS.name)),
      app_id: words(checkText(appId, LIMITS.credential)),
      app_key: words(checkText(appKey, LIMITS.credential)),
      initial_token: words(checkOptional(initialToken, LIMITS.token)),
    };
    setErrors(found);
    if (found.name || found.app_id || found.app_key || found.initial_token) return;
    const done = await write.submit({
      name: name.trim(),
      environment,
      ...credentialBody({ appId, appKey, initialToken }),
    });
    if (done) {
      // the sheet closes and its form, with the key in it, is dropped
      onClose();
      toast(t('unite.create.saved', 'Connection added'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('unite.create.submit', 'Add connection')}
      pendingLabel={t('unite.create.pending', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="name"
        label={t('unite.field.name', 'Name')}
        description={t(
          'unite.field.name.help',
          'How you recognise this connection, for example the clinic group.',
        )}
        value={name}
        onChange={setName}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.name ? { error: errors.name } : {})}
      >
        <Input />
      </FormField>
      <SelectField
        name="environment"
        label={t('unite.field.environment', 'Environment')}
        description={
          environment === 'sandbox'
            ? t(
                'unite.field.environment.help.sandbox',
                'Use Sandbox to try things out. Unite’s test system has “prod” in its web address. That is expected. The CRM asks Unite whether this is a test connection and stops if it is not.',
              )
            : t('unite.field.environment.help.production', 'Production is your live Unite system.')
        }
        value={environment}
        options={[
          { id: 'sandbox', label: t('unite.environment.sandbox', 'Sandbox') },
          { id: 'production', label: t('unite.environment.production', 'Production') },
        ]}
        onChange={(v) => setEnvironment(v === 'production' ? 'production' : 'sandbox')}
      />
      <div className="flex flex-col items-start gap-1.5">
        <EnvironmentBadge environment={environment} />
        {environment === 'production' ? (
          <p className="flex items-start gap-1.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <Icon
              icon={CircleAlert}
              name="CircleAlert"
              className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
            />
            {t(
              'unite.environment.production.caution',
              'Production reads and changes real clinic data. Check the details before you add it.',
            )}
          </p>
        ) : null}
      </div>
      <CredentialFields
        appId={appId}
        appKey={appKey}
        initialToken={initialToken}
        setAppId={setAppId}
        setAppKey={setAppKey}
        setInitialToken={setInitialToken}
        errors={errors}
      />
    </SheetForm>
  );
}

export function ReplaceCredentialsForm({
  connection,
  onClose,
}: {
  connection: Connection;
  onClose: () => void;
}) {
  const [appId, setAppId] = useState('');
  const [appKey, setAppKey] = useState('');
  const [initialToken, setInitialToken] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useUniteWrite({
    op: 'rotate',
    id: connection.id,
    place: (field) => (field === 'app_id' || field === 'app_key' || field === 'initial_token' ? field : null),
    call: rotateCredentials(connection.id),
  });
  const submit = async () => {
    const found = {
      app_id: words(checkText(appId, LIMITS.credential)),
      app_key: words(checkText(appKey, LIMITS.credential)),
      initial_token: words(checkOptional(initialToken, LIMITS.token)),
    };
    setErrors(found);
    if (found.app_id || found.app_key || found.initial_token) return;
    const done = await write.submit(credentialBody({ appId, appKey, initialToken }));
    if (done) {
      onClose();
      toast(t('unite.credentials.saved', 'Credentials replaced'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('unite.credentials.submit', 'Replace credentials')}
      pendingLabel={t('unite.credentials.pending', 'Replacing…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'unite.credentials.note',
          'The new App ID and key replace the saved ones. The saved ones are never shown, so they cannot be read back.',
        )}
      </p>
      <div className="flex flex-col items-start gap-1.5">
        <EnvironmentBadge environment={connection.environment} />
      </div>
      <CredentialFields
        appId={appId}
        appKey={appKey}
        initialToken={initialToken}
        setAppId={setAppId}
        setAppKey={setAppKey}
        setInitialToken={setInitialToken}
        errors={errors}
      />
    </SheetForm>
  );
}

export function BindLocationForm({
  connection,
  locations,
  onClose,
}: {
  connection: Connection;
  /** the Locations that can still be connected here (id and name) */
  locations: { id: string; name: string }[];
  onClose: () => void;
}) {
  const [locationId, setLocationId] = useState('');
  const [clinicId, setClinicId] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useUniteWrite<Parameters<ReturnType<typeof bindLocation>>[0], Binding>({
    op: 'bind',
    id: connection.id,
    place: (field) => (field === 'location_id' || field === 'external_clinic_id' ? field : null),
    call: bindLocation(connection.id),
  });
  const submit = async () => {
    const found = {
      location_id: locationId ? undefined : fieldMessage('required'),
      external_clinic_id: words(checkText(clinicId, LIMITS.clinicId)),
    };
    setErrors(found);
    if (found.location_id || found.external_clinic_id) return;
    const done = await write.submit({ location_id: locationId, external_clinic_id: clinicId.trim() });
    if (done) {
      onClose();
      toast(t('unite.bind.saved', 'Location connected'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('unite.bind.submit', 'Connect Location')}
      pendingLabel={t('unite.bind.pending', 'Connecting…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'unite.bind.note',
          'From then on this Location’s {bookings} are made and read in Unite. A Location that still has {bookings} made here cannot be connected.',
          { bookings: bookingsWord() },
        )}
      </p>
      <SelectField
        name="location_id"
        label={t('unite.field.location', 'Location')}
        value={locationId || '__none__'}
        options={locations.map((l) => ({ id: l.id, label: l.name }))}
        placeholder={t('unite.field.location.pick', 'Choose a Location')}
        onChange={(v) => {
          setErrors((e) => ({ ...e, location_id: undefined }));
          setLocationId(v);
        }}
        {...(errors.location_id ? { error: errors.location_id } : {})}
      />
      <FormField
        name="external_clinic_id"
        label={t('unite.field.clinicId', 'Unite clinic ID')}
        description={t(
          'unite.field.clinicId.help',
          'The ID of this clinic in Unite. It is an ID, not a secret.',
        )}
        value={clinicId}
        onChange={setClinicId}
        isRequired
        validationBehavior="aria"
        {...(errors.external_clinic_id ? { error: errors.external_clinic_id } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
    </SheetForm>
  );
}
