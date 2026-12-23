// Register a service client (M12-25b, M12-25c). One sheet: the name and purpose, the partner's PUBLIC key, and the role with
// where it applies. Registering is two calls (the client, then its role): if the role call fails the client exists and can do
// nothing, and the same button repeats only the role call.
// - The key is pasted as text and lives in this component's state: no storage, no address, no title, no log. A private
//   key is stopped here, the field is cleared and nothing is sent. Nothing secret exists to show once: the client id and
//   the key's thumbprint are not secret and can be read again on the client's page.
// - A new client, a key and a role need a second factor verified in the last 10 minutes; the message offers the way to
//   verify in a new tab, so what was typed is kept.
// - When the answer to "register" did not arrive, nobody knows whether the client was made: the fields are locked so that
//   pressing the button again sends exactly the same request (the same Idempotency-Key makes it safe), and the sheet says
//   to look at the list before trying anything else.
// - Without the right to read roles the client is made without one, and the end screen says so. If the roles cannot be read
//   for any other reason, nothing is registered until they can (a retry button).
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
import { register, replaceRoles, useClientWrite, useOwner } from './clients-data';
import { KeyField, keyProblem, LOCKED } from './clients-key-field';
import {
  type Client,
  checkKey,
  clientRoles,
  type KeyCheck,
  lockedAfter,
  unclearAnswer,
} from './clients-rules';
import { placeRequiredText } from './team-role-rows';
import { rolesProblem, TENANT } from './team-rules';
import { CopyValue, Note, QUIET, SecondFactorLink } from './webhooks-parts';

/** The role and where it applies, in the same words as the rows of "Change roles", with what the role allows written out first. */
function RolePlace({
  role,
  place,
  onRole,
  onPlace,
  errors,
}: {
  role: string;
  place: string;
  onRole: (id: string) => void;
  onPlace: (id: string) => void;
  errors: { role?: string | undefined; place?: string | undefined };
}) {
  const roles = useRoles();
  const locations = useLocationsQuery();
  if (roles.status === 'error') {
    if (rolesProblem(roles.error) === 'forbidden')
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
    return (
      <Note
        tone="warning"
        state="roles-unreadable"
        title={t('settings.clients.role.loadFailed.title', 'The roles could not be loaded')}
        action={
          <Button variant="outline" size="sm" onPress={() => void roles.refetch()}>
            {t('settings.clients.role.retry', 'Try again')}
          </Button>
        }
      >
        <p>
          {t(
            'settings.clients.role.loadFailed.body',
            'Nothing is registered until the roles can be read, so that the client is not made without one by mistake.',
          )}
        </p>
      </Note>
    );
  }
  const offered = clientRoles(roles.data?.data ?? []);
  const options: SelectOption[] = offered.map((r) => ({ id: r.id, label: r.name }));
  const places: SelectOption[] = [
    { id: TENANT, label: t('settings.team.where.all', 'Whole workspace') },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  const chosen = offered.find((r) => r.id === role);
  return (
    <>
      <SelectField
        name="role"
        label={t('settings.team.role', 'Role')}
        value={role}
        options={options}
        placeholder={t('settings.team.role.pick', 'Choose a role')}
        onChange={onRole}
        isRequired
        {...(errors.role ? { error: errors.role } : {})}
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
        label={t('settings.team.where', 'Applies to')}
        value={place}
        options={places}
        placeholder={t('settings.team.where.pick', 'Choose a place')}
        onChange={onPlace}
        isRequired
        {...(errors.place ? { error: errors.place } : {})}
      />
    </>
  );
}

/** The sheet's body. */
export function ClientForm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const owner = useOwner();
  const roles = useRoles();
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [keyText, setKeyText] = useState('');
  const [role, setRole] = useState(NONE);
  // no place is chosen for the person: a role is never put "everywhere" by a default (the Team screen's rule)
  const [place, setPlace] = useState(NONE);
  const [local, setLocal] = useState<Record<string, string>>({});
  const [stepUp, setStepUp] = useState(false);
  const [unsure, setUnsure] = useState(false);
  const [made, setMade] = useState<Client | null>(null);
  const [done, setDone] = useState(false);

  const registerWrite = useClientWrite<Parameters<typeof register>[0], Client>({
    // the lock is lifted only by a clear answer, never at the start of an attempt: a retry that ends unclear again must
    // still be the same request, so nothing can be edited while it is under way either
    send: async (body, h) => {
      try {
        const result = await register(body, h);
        const code = (result.error as { code?: string } | undefined)?.code;
        const attempt = unclearAnswer(result.response.status, code) ? 'unclear' : 'clear';
        setUnsure((was) => lockedAfter(was, attempt));
        return result;
      } catch (error) {
        setUnsure((was) => lockedAfter(was, 'unclear'));
        throw error;
      }
    },
    onStepUp: setStepUp,
  });
  const roleWrite = useClientWrite<{ id: string; role: string; place: string }, unknown>({
    send: (body, h) =>
      replaceRoles(
        body.id,
        [
          body.place === TENANT
            ? { role_id: body.role, scope_type: 'tenant' }
            : { role_id: body.role, scope_type: 'location', location_id: body.place },
        ],
        h,
      ),
    onStepUp: setStepUp,
    roles: true,
  });
  const write = made ? roleWrite : registerWrite;
  // read-only while a request is out as well as after an unclear answer: what was sent is what a retry sends
  const frozen = unsure || registerWrite.pending;
  const lockedHint = t(
    'settings.clients.locked',
    'Locked: we got no clear answer yet, so this cannot change.',
  );
  // only "you may not read roles" means the client is made without one; any other failure waits for a retry
  const noRolesRight = roles.status === 'error' && rolesProblem(roles.error) === 'forbidden';
  const rolesBroken = roles.status === 'error' && !noRolesRight;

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
    if (rolesBroken)
      found.roles = t(
        'settings.clients.role.loadFailed.short',
        'The roles could not be loaded. Try again first.',
      );
    if (!noRolesRight && !rolesBroken) {
      if (role === NONE) found.role = t('settings.clients.role.required', 'Choose a role.');
      if (place === NONE) found.place = placeRequiredText();
    }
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
    if (noRolesRight) return setDone(true);
    // the role call: after a failure the same button repeats this call and nothing else
    if (client && (await roleWrite.submit({ id: client.id, role, place }))) setDone(true);
  };

  if (done && made)
    return (
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p role="status" className="font-medium text-[var(--color-ink)]">
          {t('settings.clients.registered', 'Client registered')}
        </p>
        {noRolesRight ? (
          <Note
            tone="warning"
            state="no-role-yet"
            title={t('settings.clients.noRoleYet.title', 'The client was made, but has no role yet')}
          >
            <p>
              {t(
                'settings.clients.noRoleYet.cannot',
                'You may not give roles, so it can do nothing yet. Ask an administrator who may, and have them press “Give role” on the client’s page.',
              )}
            </p>
          </Note>
        ) : null}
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
        made
          ? t('settings.clients.role.giveAgain', 'Give the role again')
          : t('settings.clients.register', 'Register client')
      }
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      {made ? (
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
      {unsure && !made ? (
        <Note
          tone="warning"
          state="register-unsure"
          title={t('settings.clients.unsure.title', 'We got no clear answer')}
        >
          <p>
            {t(
              'settings.clients.unsure.body',
              'We do not know whether the client was made. The fields are locked so that pressing the button again sends exactly the same request, which cannot make a second client. If it keeps failing, close this and look at the list before you try again.',
            )}
          </p>
        </Note>
      ) : null}
      {made ? null : (
        <div className="flex min-w-0 flex-col gap-4">
          <FormField
            name="name"
            label={t('settings.clients.name', 'Name')}
            description={
              unsure
                ? lockedHint
                : t(
                    'settings.clients.name.help',
                    'The partner’s software, as you will know it. Do not put personal details in it.',
                  )
            }
            value={name}
            onChange={setName}
            isRequired
            isReadOnly={frozen}
            {...(local.name ? { error: local.name } : {})}
          >
            <Input autoComplete="off" className={unsure ? LOCKED : ''} />
          </FormField>
          <FormField
            name="purpose"
            label={t('settings.clients.purpose', 'Purpose')}
            {...(unsure ? { description: lockedHint } : {})}
            value={purpose}
            onChange={setPurpose}
            isRequired
            isReadOnly={frozen}
            {...(local.purpose ? { error: local.purpose } : {})}
          >
            <Textarea autoComplete="off" rows={2} className={unsure ? LOCKED : ''} />
          </FormField>
          <KeyField
            value={keyText}
            onChange={setKeyText}
            error={local.public_jwk}
            locked={unsure ? lockedHint : undefined}
            readOnly={frozen}
          />
          {local.owner ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
              {local.owner}
            </p>
          ) : null}
        </div>
      )}
      <RolePlace
        role={role}
        place={place}
        onRole={setRole}
        onPlace={setPlace}
        errors={{ role: local.role, place: local.place }}
      />
      {local.roles ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
          {local.roles}
        </p>
      ) : null}
    </SheetForm>
  );
}
