// The form of the Webhooks screen (M12-15): add a webhook (in a side sheet) and change one. It also holds the panel
// that shows a key once.
// - Add: name, address, the service client (staff must name it), the signature (public key by default, or a shared
//   secret for a receiver that cannot check one) and what to send. Change: name, address and what to send; the client
//   and the signature never change, and the form says so.
// - A new address is named in plain words before the button is pressed: what happens to what waits, and the state.
// - Staff need a second factor verified in the last 10 minutes to add, to change the address and to make a new key.
//   When the server says so, the message offers the Second factor page in a new tab, so what was typed is kept.
// - The signing secret of a shared-secret webhook is in the one answer that made it. It lives in this component's
//   state, and goes with the sheet when it closes: no query, no store, no URL, no log holds it.
import { useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { NONE, SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import {
  change,
  create,
  type KeyResult,
  type ServiceClient,
  useEndpointWrite,
  useServiceClients,
} from './webhooks-data';
import { CopyValue, Note, QUIET, SecondFactorLink } from './webhooks-parts';
import {
  activeClients,
  addressChanged,
  CHANGE_TYPES,
  checkAddress,
  checkName,
  checkPicked,
  type Endpoint,
  KEEP_COPY_TYPES,
  NAME_MAX,
  type Picked,
  pickedFrom,
  sameSubscriptions,
  toSubscriptions,
  withChange,
  withType,
} from './webhooks-rules';
import { changeWord, RESOURCE_TYPES, resourceWord, when } from './webhooks-words';

/* ---- the key, shown once ---- */

/**
 * What to hand to the receiver after a webhook was made or its key was replaced. A public-key webhook has nothing
 * secret: the key and the endpoint id stay readable on the page. A shared-secret webhook shows its secret here and
 * never again. `rotated`: the old key still signs for 24 hours, and the note says until when.
 */
export function KeyPanel({ result, rotated }: { result: KeyResult; rotated: boolean }) {
  const e = result.endpoint;
  const scheme = e.signature_scheme;
  const fresh = e.keys[0];
  const old = e.keys[1];
  return (
    <div className="flex flex-col gap-4" data-key-panel={scheme}>
      {scheme === 'v1' ? (
        result.signing_secret ? (
          <>
            <Note
              tone="warning"
              state="secret-once"
              title={t('settings.webhooks.secret.once', 'Copy the secret now')}
            >
              <p>
                {t(
                  'settings.webhooks.secret.onceBody',
                  'This is the only time it is shown. Nobody can read it again.',
                )}
              </p>
              <p>
                {rotated && old?.expires_at
                  ? t(
                      'settings.webhooks.secret.lostRotated',
                      'If you lose it, you cannot make another new key until {time}. If you stop the old key first, your receiver refuses every message until it has the new secret.',
                      { time: when(old.expires_at) },
                    )
                  : t(
                      'settings.webhooks.secret.lost',
                      'If you lose it, make a new key on the webhook page and give your receiver that one.',
                    )}
              </p>
            </Note>
            <CopyValue
              value={result.signing_secret}
              label={t('settings.webhooks.secret.label', 'signing secret')}
            />
          </>
        ) : (
          <Note
            tone="warning"
            state="secret-gone"
            title={t('settings.webhooks.secret.gone', 'The secret is not shown again')}
          >
            <p>
              {t(
                'settings.webhooks.secret.goneBody',
                'This request was already answered once, and the secret is shown only in that first answer. Make a new key to get one.',
              )}
            </p>
          </Note>
        )
      ) : fresh?.public_key ? (
        <>
          <p className={QUIET}>
            {t(
              'settings.webhooks.key.publicBody',
              'Give your receiver this public key and the webhook id. It checks every message with them. Nothing here is secret, and you can read both again on this page.',
            )}
          </p>
          <div className="flex flex-col gap-1">
            <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('settings.webhooks.key.public', 'Public key')}
            </span>
            <CopyValue
              value={fresh.public_key}
              label={t('settings.webhooks.key.publicLabel', 'public key')}
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('settings.webhooks.key.id', 'Webhook id')}
            </span>
            <CopyValue value={e.id} label={t('settings.webhooks.key.idLabel', 'webhook id')} />
          </div>
        </>
      ) : null}
      {rotated && old?.expires_at ? (
        <Note
          tone="info"
          state="overlap"
          title={t('settings.webhooks.overlap.title', 'The old key still works for now')}
        >
          <p>
            {t(
              'settings.webhooks.overlap.body',
              'Every message carries two signatures until {time}: one from the new key and one from the old key. Give your receiver the new key before then.',
              { time: when(old.expires_at) },
            )}
          </p>
        </Note>
      ) : null}
    </div>
  );
}

/* ---- the choices of what to send ---- */

/**
 * The record types as checkboxes. A chosen type shows its changes; choosing one starts with all five, so a receiver
 * that keeps copies is told of a merge or an erasure.
 */
function SendChoices({
  picked,
  onChange,
  error,
}: {
  picked: Picked;
  onChange: (next: Picked) => void;
  error: string | undefined;
}) {
  const known = RESOURCE_TYPES;
  const extra = Object.keys(picked).filter((r) => !known.includes(r));
  return (
    <fieldset
      className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
      data-invalid={error ? 'true' : undefined}
    >
      <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('settings.webhooks.form.send', 'What to send')}
      </legend>
      <p className={QUIET}>
        {t(
          'settings.webhooks.form.sendHelp',
          'Choose the records to be told about. A message holds ids and codes only, never names or details. The service client’s own access still decides what it gets.',
        )}
      </p>
      <ul className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)]">
        {[...known, ...extra].map((type) => {
          const changes = picked[type];
          return (
            <li key={type} className="flex flex-col gap-2 px-3 py-2" data-record-type={type}>
              <Checkbox
                isSelected={changes !== undefined}
                onChange={(on) => onChange(withType(picked, type, on))}
              >
                {resourceWord(type)}
              </Checkbox>
              {changes ? (
                <div className="ms-6 flex flex-wrap gap-x-4 gap-y-1">
                  {CHANGE_TYPES.map((change) => (
                    <Checkbox
                      key={change}
                      isSelected={changes.includes(change)}
                      onChange={(on) => onChange(withChange(picked, type, change, on))}
                      aria-label={t('settings.webhooks.form.changeNamed', '{record}: {change}', {
                        record: resourceWord(type),
                        change: changeWord(change),
                      })}
                    >
                      <span className="text-[length:var(--text-sm)]">{changeWord(change)}</span>
                    </Checkbox>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className={QUIET}>
        {t(
          'settings.webhooks.form.keepCopies',
          'If your software keeps copies, also choose {merged}, {erased} and {removed}, or it is never told to delete them.',
          {
            merged: changeWord(KEEP_COPY_TYPES[0] ?? 'merged'),
            erased: changeWord(KEEP_COPY_TYPES[1] ?? 'erased'),
            removed: changeWord(KEEP_COPY_TYPES[2] ?? 'removed_from_scope'),
          },
        )}
      </p>
      {error ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

/* ---- the form ---- */

type Scheme = 'v2a' | 'v1';

/** A radio with a help line under its title: the dot sits beside the title, not between the two lines. */
const RADIO_TOP = 'items-start [&>span:first-child]:mt-1.5';

/** The sheet's body: add (no `endpoint`) or change one. After an add it turns into the key panel. */
export function WebhookForm({
  endpoint,
  clientName,
  onClose,
  onSaved,
  onKeyShown,
}: {
  endpoint?: Endpoint;
  /** the name of the endpoint's client, when the reader may see the clients */
  clientName?: string | null;
  onClose: () => void;
  onSaved: (done: 'added' | 'changed') => void;
  /** a key that cannot be shown again is on screen: the sheet must not close by Escape until Done */
  onKeyShown?: (shown: boolean) => void;
}) {
  const edit = endpoint !== undefined;
  const clients = useServiceClients();
  const [name, setName] = useState(endpoint?.name ?? '');
  const [url, setUrl] = useState(endpoint?.url ?? '');
  const [clientId, setClientId] = useState(NONE);
  const [scheme, setScheme] = useState<Scheme>('v2a');
  const [picked, setPicked] = useState<Picked>(() => (endpoint ? pickedFrom(endpoint.subscriptions) : {}));
  const [local, setLocal] = useState<Record<string, string>>({});
  const [nothing, setNothing] = useState(false);
  const [stepUp, setStepUp] = useState(false);
  const [made, setMade] = useState<KeyResult | null>(null);

  const placeField = (field: string) =>
    field === 'name' || field === 'url' || field === 'service_client_id' ? field : null;
  const createWrite = useEndpointWrite<Parameters<typeof create>[0], KeyResult>({
    noMatch: true,
    inSheet: true,
    place: placeField,
    send: (body, h) => create(body, h),
    onStepUp: setStepUp,
  });
  const changeWrite = useEndpointWrite<Parameters<typeof change>[1], Endpoint>({
    ...(endpoint ? { endpoint } : {}),
    inSheet: true,
    place: placeField,
    send: (body, h) => (endpoint ? change(endpoint, body, h) : Promise.reject(new Error('no endpoint'))),
    onStepUp: setStepUp,
  });
  const write = edit ? changeWrite : createWrite;

  const available = activeClients<ServiceClient>(clients.data ?? []);
  const noClients = !edit && clients.status === 'success' && available.length === 0;
  const clientsRefused = !edit && clients.status === 'error';
  const newAddress = edit && addressChanged(endpoint.url, url);

  const problems = (): Record<string, string> => {
    const out: Record<string, string> = {};
    const n = checkName(name);
    if (n === 'required') out.name = t('settings.webhooks.form.name.required', 'Enter a name.');
    if (n === 'too_long')
      out.name = t('settings.webhooks.form.name.long', 'Use {max} characters or fewer.', {
        max: String(NAME_MAX),
      });
    const a = checkAddress(url);
    if (a === 'required') out.url = t('settings.webhooks.form.url.required', 'Enter the address.');
    if (a === 'not_https')
      out.url = t('settings.webhooks.form.url.https', 'The address must start with https://.');
    if (a === 'too_long') out.url = t('settings.webhooks.form.url.long', 'This address is too long.');
    if (!edit && clientId === NONE)
      out.service_client_id = t('settings.webhooks.form.client.required', 'Choose a service client.');
    const p = checkPicked(picked);
    if (p === 'none') out.send = t('settings.webhooks.form.send.none', 'Choose at least one record.');
    if (p === 'empty_type')
      out.send = t('settings.webhooks.form.send.empty', 'Each chosen record needs at least one change.');
    return out;
  };

  const submit = async () => {
    setNothing(false);
    setStepUp(false);
    const found = problems();
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    if (endpoint) {
      const body: Parameters<typeof change>[1] = {
        ...(name.trim() !== endpoint.name ? { name: name.trim() } : {}),
        ...(newAddress ? { url: url.trim() } : {}),
        ...(sameSubscriptions(picked, pickedFrom(endpoint.subscriptions))
          ? {}
          : { subscriptions: toSubscriptions(picked) }),
      };
      if (Object.keys(body).length === 0) {
        setNothing(true);
        return;
      }
      if (await changeWrite.submit(body)) onSaved('changed');
      return;
    }
    const result = await createWrite.submit({
      name: name.trim(),
      url: url.trim(),
      service_client_id: clientId,
      signature_scheme: scheme,
      subscriptions: toSubscriptions(picked),
    });
    if (result) {
      onKeyShown?.(result.signing_secret !== null);
      setMade(result);
    }
  };

  if (made) {
    return (
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p role="status" className="font-medium text-[var(--color-ink)]">
          {t('settings.webhooks.added', 'Webhook added')}
        </p>
        <KeyPanel result={made} rotated={false} />
        <div className="mt-auto flex justify-end">
          <Button
            onPress={() => {
              onKeyShown?.(false);
              setMade(null);
              onSaved('added');
            }}
          >
            {t('settings.webhooks.done', 'Done')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      {...(stepUp ? { action: <SecondFactorLink /> } : {})}
      submitLabel={
        edit
          ? newAddress
            ? t('settings.webhooks.form.saveAddress', 'Save and use the new address')
            : t('form.save', 'Save changes')
          : t('settings.webhooks.form.add', 'Add webhook')
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('settings.webhooks.form.name', 'Name')}
        description={t(
          'settings.webhooks.form.name.help',
          'Shown in the list. Do not put personal details in it.',
        )}
        value={name}
        onChange={(v) => {
          setName(v);
          setNothing(false);
        }}
        isRequired
        {...(local.name ? { error: local.name } : {})}
      >
        <Input autoComplete="off" />
      </FormField>
      <FormField
        name="url"
        label={t('settings.webhooks.form.url', 'Address')}
        description={t(
          'settings.webhooks.form.url.help',
          'Where messages are sent: https, a host name, port 443. A private or unknown address is refused.',
        )}
        value={url}
        onChange={(v) => {
          setUrl(v);
          setNothing(false);
        }}
        isRequired
        type="url"
        {...(local.url ? { error: local.url } : {})}
      >
        <Input autoComplete="off" spellCheck={false} dir="ltr" className="text-start" inputMode="url" />
      </FormField>
      {newAddress ? (
        <Note
          tone="warning"
          state="new-address"
          title={t('settings.webhooks.newAddress.title', 'This is a new address')}
        >
          <p>
            {t(
              'settings.webhooks.newAddress.body',
              'Messages go to the new address from now on, and so does everything that waits, with all its attempts. A failing webhook starts again as healthy. A paused or turned off webhook stays so until you enable it. We do not check that the new address is yours, so make sure it is right. Needs a second factor verified in the last 10 minutes.',
            )}
          </p>
        </Note>
      ) : null}
      {edit ? (
        <p className={QUIET}>
          {clientName
            ? t(
                'settings.webhooks.form.clientFixed',
                'Service client: {name}. The client and the signature cannot be changed. Make a new webhook for another client.',
                { name: clientName },
              )
            : t(
                'settings.webhooks.form.clientFixedNoName',
                'The service client and the signature cannot be changed. Make a new webhook for another client.',
              )}
        </p>
      ) : (
        <>
          {noClients ? (
            <Note
              tone="warning"
              state="no-clients"
              title={t('settings.webhooks.form.noClient.title', 'No service client yet')}
            >
              <p>
                {t(
                  'settings.webhooks.form.noClient.body',
                  'A webhook belongs to a service client, and its access decides what is sent. Register one on the API clients page first.',
                )}
              </p>
            </Note>
          ) : clientsRefused ? (
            <Note
              tone="warning"
              state="clients-refused"
              title={t(
                'settings.webhooks.form.clientsRefused.title',
                'The service clients could not be read',
              )}
            >
              <p>
                {t(
                  'settings.webhooks.form.clientsRefused.body',
                  'Choosing a client needs the right to manage service clients. Ask an administrator who has it, or try again.',
                )}
              </p>
            </Note>
          ) : (
            <SelectField
              name="service_client_id"
              label={t('settings.webhooks.form.client', 'Service client')}
              description={t(
                'settings.webhooks.form.client.help',
                'Its access decides which changes are sent. If you disable the client, its webhooks stop for good.',
              )}
              value={clientId}
              onChange={setClientId}
              isRequired
              isDisabled={clients.status === 'pending'}
              placeholder={t('settings.webhooks.form.client.pick', 'Choose a client')}
              options={available.map((c) => ({
                id: c.id,
                label: c.name ?? t('settings.webhooks.form.client.unnamed', 'Unnamed client'),
              }))}
              {...(local.service_client_id ? { error: local.service_client_id } : {})}
            />
          )}
          <RadioGroup value={scheme} onChange={(v) => setScheme(v as Scheme)}>
            <Label>{t('settings.webhooks.form.scheme', 'How messages are signed')}</Label>
            <Radio value="v2a" className={RADIO_TOP}>
              <span className="flex flex-col">
                <span>{t('settings.webhooks.scheme.v2a', 'Public key (recommended)')}</span>
                <span className={QUIET}>
                  {t(
                    'settings.webhooks.scheme.v2a.help',
                    'Your receiver checks messages with a public key we show. There is no secret to keep.',
                  )}
                </span>
              </span>
            </Radio>
            <Radio value="v1" className={RADIO_TOP}>
              <span className="flex flex-col">
                <span>{t('settings.webhooks.scheme.v1', 'Shared secret')}</span>
                <span className={QUIET}>
                  {t(
                    'settings.webhooks.scheme.v1.help',
                    'For a receiver that cannot check a public key. We show the secret once. This cannot be changed later.',
                  )}
                </span>
              </span>
            </Radio>
          </RadioGroup>
        </>
      )}
      <SendChoices
        picked={picked}
        onChange={(next) => {
          setPicked(next);
          setNothing(false);
        }}
        error={local.send}
      />
    </SheetForm>
  );
}
