// The three sheets of the Meta Pages settings (M5-09): connect a Page, replace its access token, choose its default Location.
//
// WRITE-ONLY TOKEN. The access token is typed or pasted into a password field that lives in this form's React state and
// is sent once in the request body. It is cleared as soon as the send has finished, whatever the answer, and the sheet
// unmounts its form when it closes, which drops the rest. It is not in the address, in browser storage, in a query key,
// in a log or in an error (a refusal is worded from its code, never from what was sent), and it is never shown back.
// The field is a password field with autocomplete "new-password": browsers ignore "off" on a password field, but they do
// not fill a saved password into a "new-password" field. A browser may still offer to save what was typed, which this page
// cannot prevent (the field is not a sign-in); pasting is allowed (a token is long and is copied from Meta).
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { LoadingState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import {
  connectPage,
  META_ROOT,
  type MetaPage,
  type PageRequest,
  reconnectPage,
  refusalWords,
  setDefaultLocation,
  useMetaPage,
  useMetaWrite,
} from './lead-forms-meta-data';
import { checkPageId, checkPageName, checkToken, type TextCheck } from './lead-forms-meta-rules';
import { isolate } from './lead-forms-meta-words';

/** Fields that hold a credential: never filled in by the browser, never spell-checked, never offered to a manager. */
const SECRET = {
  autoComplete: 'new-password',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  dir: 'ltr',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

const textWords = (check: TextCheck): string | undefined =>
  check === 'required'
    ? fieldMessage('required')
    : check === 'tooLong'
      ? fieldMessage('maxLength')
      : undefined;

/** The Locations a default can be chosen from, with "none" first. A current choice the list cannot show stays visible. */
function useLocationOptions(current: string | null): { options: SelectOption[]; isLoading: boolean } {
  const lookup = useLocations();
  const options: SelectOption[] = [
    { id: NONE, label: t('leadForms.meta.field.location.none', 'No default Location') },
    ...[...lookup.byId.values()].map((l) => ({ id: l.id, label: l.name })),
  ];
  if (current && !lookup.byId.has(current) && !lookup.isLoading) {
    options.push({ id: current, label: t('leadForms.meta.location.unlisted', 'A Location you cannot see') });
  }
  return { options, isLoading: lookup.isLoading };
}

const LOCATION_HELP = () =>
  t(
    'leadForms.meta.field.location.help',
    'Used when the form does not say which Location the {lead} is for. You can leave it empty.',
    { lead: lower(entityLabel('inquiry', 'one')) },
  );

const TOKEN_HELP = () =>
  t(
    'leadForms.meta.field.token.help',
    'From Meta. It must be allowed to read this Facebook Page’s {leads}. For your security it is not shown again, and it is cleared from this form once you send it.',
    { leads: lower(entityLabel('inquiry', 'many')) },
  );

export function ConnectPageForm({
  onClose,
  onQueued,
}: {
  onClose: () => void;
  onQueued: (request: PageRequest, name: string) => void;
}) {
  const [pageId, setPageId] = useState('');
  const [pageName, setPageName] = useState('');
  const [token, setToken] = useState('');
  const [location, setLocation] = useState(NONE);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const locations = useLocationOptions(null);
  const write = useMetaWrite<Parameters<typeof connectPage>[0], PageRequest>(connectPage, (f) =>
    ['page_id', 'page_name', 'access_token', 'default_location_id'].includes(f) ? f : null,
  );

  const submit = async () => {
    const id = checkPageId(pageId);
    const found = {
      page_id:
        id === 'required'
          ? fieldMessage('required')
          : id === 'format'
            ? t('leadForms.meta.field.pageId.format', 'The Page ID is a number with digits only.')
            : undefined,
      page_name: textWords(checkPageName(pageName)),
      access_token: textWords(checkToken(token)),
    };
    setErrors(found);
    if (found.page_id || found.page_name || found.access_token) return;
    const body = {
      page_id: pageId.trim(),
      page_name: pageName.trim(),
      access_token: token.trim(),
      ...(location !== NONE ? { default_location_id: location } : {}),
    };
    const name = pageName.trim();
    const request = await write.submit(body);
    // the token leaves this form's state as soon as the send is over, whatever the answer
    setToken('');
    if (request) {
      onQueued(request, name);
      onClose();
    }
  };

  return (
    <SheetForm
      write={write}
      submitLabel={t('leadForms.meta.connect.submit', 'Connect Facebook Page')}
      pendingLabel={t('leadForms.meta.connect.pending', 'Connecting…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="page_id"
        label={t('leadForms.meta.field.pageId', 'Page ID')}
        description={t(
          'leadForms.meta.field.pageId.help',
          'The number of your Facebook Page, from its About section.',
        )}
        value={pageId}
        onChange={setPageId}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.page_id ? { error: errors.page_id } : {})}
      >
        <Input dir="ltr" inputMode="numeric" autoComplete="off" spellCheck={false} />
      </FormField>
      <FormField
        name="page_name"
        label={t('leadForms.meta.field.pageName', 'Page name')}
        description={t(
          'leadForms.meta.field.pageName.help',
          'How you recognise this Facebook Page in the CRM.',
        )}
        value={pageName}
        onChange={setPageName}
        isRequired
        validationBehavior="aria"
        {...(errors.page_name ? { error: errors.page_name } : {})}
      >
        <Input autoComplete="off" />
      </FormField>
      <FormField
        name="access_token"
        label={t('leadForms.meta.field.token', 'Page access token')}
        description={TOKEN_HELP()}
        type="password"
        value={token}
        onChange={setToken}
        isRequired
        validationBehavior="aria"
        {...(errors.access_token ? { error: errors.access_token } : {})}
      >
        <Input {...SECRET} />
      </FormField>
      <SelectField
        name="default_location_id"
        label={t('leadForms.meta.field.location', 'Default Location')}
        description={LOCATION_HELP()}
        value={location}
        options={locations.options}
        isDisabled={locations.isLoading}
        onChange={setLocation}
      />
    </SheetForm>
  );
}

export function ReconnectPageForm({
  page,
  onClose,
  onQueued,
}: {
  page: MetaPage;
  onClose: () => void;
  onQueued: (request: PageRequest, name: string) => void;
}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | undefined>();
  const write = useMetaWrite<Parameters<ReturnType<typeof reconnectPage>>[0], PageRequest>(
    reconnectPage(page.id),
    (f) => (f === 'access_token' ? f : null),
  );

  const submit = async () => {
    const found = textWords(checkToken(token));
    setError(found);
    if (found) return;
    const request = await write.submit({ access_token: token.trim() });
    setToken('');
    if (request) {
      onQueued(request, page.page_name);
      onClose();
    }
  };

  return (
    <SheetForm
      write={write}
      submitLabel={t('leadForms.meta.reconnect.submit', 'Reconnect Facebook Page')}
      pendingLabel={t('leadForms.meta.reconnect.pending', 'Reconnecting…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'leadForms.meta.reconnect.note',
          'The new token replaces the saved one for {name}. The status updates after the next check, which runs about once an hour.',
          { name: isolate(page.page_name) },
        )}
      </p>
      <FormField
        name="access_token"
        label={t('leadForms.meta.field.token', 'Page access token')}
        description={TOKEN_HELP()}
        type="password"
        value={token}
        onChange={setToken}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(error ? { error } : {})}
      >
        <Input {...SECRET} />
      </FormField>
    </SheetForm>
  );
}

/** The default Location. It reads the one Page first, because only that read carries the version the change is checked against. */
export function PageLocationForm({ page, onClose }: { page: MetaPage; onClose: () => void }) {
  const read = useMetaPage(page.id, true);
  if (read.status === 'pending') {
    return (
      <div className="p-6">
        <LoadingState variant="form" rows={1} />
      </div>
    );
  }
  if (read.status === 'error') {
    return (
      <div className="flex flex-col gap-4 p-6">
        <RecordProblem error={read.error} onRetry={() => void read.refetch()} />
        <div>
          <Button variant="outline" onPress={onClose}>
            {t('form.close', 'Close')}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <LocationFields page={read.data.record} etag={read.data.etag} onClose={onClose} name={page.page_name} />
  );
}

function LocationFields({
  page,
  etag,
  name,
  onClose,
}: {
  page: MetaPage;
  etag: string | null;
  name: string;
  onClose: () => void;
}) {
  const [location, setLocation] = useState(page.default_location_id ?? NONE);
  const [touched, setTouched] = useState(false);
  const locations = useLocationOptions(page.default_location_id);
  const write = useWrite<{ default_location_id: string | null }, MetaPage>({
    resource: META_ROOT,
    recordId: page.id,
    etag,
    place: (f) => (f === 'default_location_id' ? f : null),
    messageFor: refusalWords,
    send: setDefaultLocation(page.id),
  });

  const submit = async () => {
    const saved = await write.submit({ default_location_id: location === NONE ? null : location });
    if (saved) {
      onClose();
      toast(t('leadForms.meta.location.saved', 'Default Location saved for {name}', { name: isolate(name) }));
    }
  };

  return (
    <SheetForm
      write={write}
      submitLabel={t('leadForms.meta.location.submit', 'Save Location')}
      pendingLabel={t('leadForms.meta.location.pending', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() =>
        void write.reload().then((read) => {
          const fresh = (read as { record?: MetaPage } | null)?.record;
          // what the person has not touched takes the latest value; what they chose stays
          if (fresh && !touched) setLocation(fresh.default_location_id ?? NONE);
        })
      }
    >
      <SelectField
        name="default_location_id"
        label={t('leadForms.meta.field.location', 'Default Location')}
        description={LOCATION_HELP()}
        value={location}
        options={locations.options}
        isDisabled={locations.isLoading}
        onChange={(v) => {
          setTouched(true);
          setLocation(v);
        }}
      />
    </SheetForm>
  );
}
