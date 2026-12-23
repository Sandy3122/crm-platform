// Register a service client, or give a client that has none its role (M12-25b). One sheet: the name and purpose, the
// partner's PUBLIC key, and the role with where it applies. Registering is two calls (the client, then its role): if the
// role call fails the client exists and can do nothing, and the same button repeats only the role call.
// - The key is pasted as text and lives in this component's state: no storage, no address, no title, no log. A private
//   key is stopped here, the field is cleared and nothing is sent. Nothing secret exists to show once: the client id and
//   the key's thumbprint are not secret and can be read again on the client's page.
// - A new client, a key and a role need a second factor verified in the last 10 minutes; the message offers the way to
//   verify in a new tab, so what was typed is kept.
import { useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { giveRole, register, useClientWrite, useOwner } from './clients-data';
import { type Client, checkKey, clientRoles, type KeyCheck } from './clients-rules';
import { CopyValue, Note, QUIET, SecondFactorLink } from './webhooks-parts';

const ALL = 'all';

const keyProblem = (why: Exclude<KeyCheck, { ok: true }>['why']): string =>
  why === 'empty'
    ? t('settings.clients.key.empty', 'Paste the partner’s public key.')
    : why === 'private'
      ? t(
          'settings.clients.key.private',
          'This is a private key. Nothing was sent and the field was cleared. Never share a private key: ask the partner for the public key of the pair.',
        )
      : why === 'list'
        ? t('settings.clients.key.list', 'This holds a list of keys. Paste one key.')
        : why === 'type'
          ? t(
              'settings.clients.key.type',
              'This key type is not accepted. Use an EC (P-256), Ed25519 or RSA key.',
            )
          : t(
              'settings.clients.key.json',
              'This is not a key in JSON form. Paste the public key as the partner gave it.',
            );

/** The role and where it applies, with what the role allows written out before anything is saved. */
function RolePlace({
  role,
  place,
  onRole,
  onPlace,
  error,
}: {
  role: string;
  place: string;
  onRole: (id: string) => void;
  onPlace: (id: string) => void;
  error?: string;
}) {
  const roles = useRoles();
  const locations = useLocationsQuery();
  if (roles.status === 'error')
    return (
      <Note
        tone="info"
        state="no-roles-right"
        title={t('settings.clients.role.noRight.title', 'You cannot give a role')}
      >
        <p>
          {t(
            'settings.clients.role.noRight.body',
            'Giving a role needs the right to manage or assign roles. The client is made without one and can do nothing until a person with that right gives it a role.',
          )}
        </p>
      </Note>
    );
  const offered = clientRoles(roles.data?.data ?? []);
  const options: SelectOption[] = offered.map((r) => ({ id: r.id, label: r.name }));
  const places: SelectOption[] = [
    { id: ALL, label: t('settings.team.where.all', 'Whole workspace') },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  const chosen = offered.find((r) => r.id === role);
  return (
    <>
      <SelectField
        name="role"
        label={t('settings.clients.role', 'Role')}
        description={t(
          'settings.clients.role.help',
          'What the client may do. Only roles a client can hold are listed.',
        )}
        value={role}
        options={options}
        onChange={onRole}
        isRequired
        {...(error ? { error } : {})}
      />
      {chosen ? (
        <div className="flex flex-col gap-1" data-role-allows>
          <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('settings.clients.role.allows', 'This role allows')}
          </p>
          <ul className={`${QUIET} list-disc ps-5`}>
            {chosen.permissions.map((p) => (
              <li key={p.key}>{p.description}</li>
            ))}
          </ul>
          <p className={QUIET}>{t('settings.clients.role.nothingElse', 'Nothing else.')}</p>
        </div>
      ) : null}
      <SelectField
        name="place"
        label={t('settings.clients.place', 'Where it applies')}
        value={place}
        options={places}
        onChange={onPlace}
        isRequired
      />
    </>
  );
}

/** The sheet's body. `existing`: a client that has no role yet, so only the role is asked. */
export function ClientForm({
  existing,
  onClose,
  onDone,
}: {
  existing?: Client;
  onClose: () => void;
  onDone: () => void;
}) {
  const owner = useOwner();
  const roles = useRoles();
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [keyText, setKeyText] = useState('');
  const [role, setRole] = useState(NONE);
  const [place, setPlace] = useState(ALL);
  const [local, setLocal] = useState<Record<string, string>>({});
  const [stepUp, setStepUp] = useState(false);
  const [made, setMade] = useState<Client | null>(existing ?? null);
  const [done, setDone] = useState(false);

  const registerWrite = useClientWrite<Parameters<typeof register>[0], Client>({
    send: (body, h) => register(body, h),
    onStepUp: setStepUp,
  });
  const roleWrite = useClientWrite<{ id: string; role: string; place: string }, unknown>({
    send: (body, h) =>
      giveRole(
        body.id,
        body.place === ALL
          ? { role_id: body.role, scope_type: 'tenant' }
          : { role_id: body.role, scope_type: 'location', location_id: body.place },
        h,
      ),
    onStepUp: setStepUp,
  });
  const write = made ? roleWrite : registerWrite;
  // without the right to read roles the client is made without one
  const skipRole = !existing && roles.status === 'error';

  const submit = async () => {
    setStepUp(false);
    const found: Record<string, string> = {};
    let jwk: Extract<KeyCheck, { ok: true }>['jwk'] | undefined;
    if (!made) {
      if (!name.trim()) found.name = t('settings.clients.name.required', 'Enter a name.');
      if (!purpose.trim())
        found.purpose = t('settings.clients.purpose.required', 'Say what the client is for.');
      const k = checkKey(keyText);
      if (k.ok) jwk = k.jwk;
      else {
        found.public_jwk = keyProblem(k.why);
        if (k.why === 'private') setKeyText('');
      }
      if (!owner.data)
        found.owner = t('settings.clients.owner.missing', 'Sign in as a staff member to register a client.');
    }
    if (!skipRole && role === NONE) found.role = t('settings.clients.role.required', 'Choose a role.');
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    let client = made;
    if (!client && jwk && owner.data) {
      client = (await registerWrite.submit({
        name: name.trim(),
        purpose: purpose.trim(),
        owner_membership_id: owner.data,
        public_jwk: jwk,
      })) as Client | null;
      if (!client) return;
      setMade(client);
      setKeyText('');
    }
    if (skipRole) return setDone(true);
    // the role call: after a failure the same button repeats this call and nothing else
    if (client && (await roleWrite.submit({ id: client.id, role, place }))) {
      if (existing) onDone();
      else setDone(true);
    }
  };

  if (done && made)
    return (
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p role="status" className="font-medium text-[var(--color-ink)]">
          {t('settings.clients.registered', 'Client registered')}
        </p>
        <p className={QUIET}>
          {t(
            'settings.clients.registered.body',
            'Give the partner this client id. They send it, signed with their private key, to get an access token. Nothing here is secret, and you can read it again on the client’s page. We never see or keep a private key.',
          )}
        </p>
        <CopyValue value={made.client_id} label={t('settings.clients.id.label', 'client id')} />
        <div className="mt-auto flex justify-end">
          <Button onPress={onDone}>{t('settings.webhooks.done', 'Done')}</Button>
        </div>
      </div>
    );

  return (
    <SheetForm
      write={write}
      {...(stepUp ? { action: <SecondFactorLink /> } : {})}
      submitLabel={
        existing
          ? t('settings.clients.role.give', 'Give role')
          : made
            ? t('settings.clients.role.giveAgain', 'Give the role again')
            : t('settings.clients.register', 'Register client')
      }
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      {made && !existing ? (
        <Note
          tone="warning"
          state="no-role-yet"
          title={t('settings.clients.noRoleYet.title', 'The client was made, but has no role yet')}
        >
          <p>
            {t(
              'settings.clients.noRoleYet.body',
              'It can do nothing until it has a role. Press the button to give the role again, or close this and do it later from the client’s page.',
            )}
          </p>
        </Note>
      ) : null}
      {made ? null : (
        <>
          <FormField
            name="name"
            label={t('settings.clients.name', 'Name')}
            description={t(
              'settings.clients.name.help',
              'The partner’s software, as you will know it. Do not put personal details in it.',
            )}
            value={name}
            onChange={setName}
            isRequired
            {...(local.name ? { error: local.name } : {})}
          >
            <Input autoComplete="off" />
          </FormField>
          <FormField
            name="purpose"
            label={t('settings.clients.purpose', 'Purpose')}
            value={purpose}
            onChange={setPurpose}
            isRequired
            {...(local.purpose ? { error: local.purpose } : {})}
          >
            <Textarea autoComplete="off" rows={2} />
          </FormField>
          <FormField
            name="public_jwk"
            label={t('settings.clients.key', 'Public key')}
            description={t(
              'settings.clients.key.help',
              'The partner’s PUBLIC key in JSON form (EC P-256, Ed25519 or RSA of 2048 bits or more). Never paste a private key.',
            )}
            value={keyText}
            onChange={setKeyText}
            isRequired
            {...(local.public_jwk ? { error: local.public_jwk } : {})}
          >
            <Textarea
              dir="ltr"
              rows={6}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="text-start font-mono text-[length:var(--text-sm)]"
            />
          </FormField>
          {local.owner ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
              {local.owner}
            </p>
          ) : null}
        </>
      )}
      <RolePlace
        role={role}
        place={place}
        onRole={setRole}
        onPlace={setPlace}
        {...(local.role ? { error: local.role } : {})}
      />
    </SheetForm>
  );
}
