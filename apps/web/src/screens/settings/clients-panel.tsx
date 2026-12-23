// What one service client is and what can be done with it, at the top of its page (M12-25b, M12-25c): its id, its key, its roles;
// "New key" and "Change roles" (each in a sheet that says first what it does, and each needs a second factor verified in the
// last 10 minutes); and the two actions that remove access: end the old key now, and disable the client. Those two ask for no
// second factor (removing access must be quick).
import { Ban, KeyRound, Replace, ShieldCheck } from 'lucide-react';
import { type Ref, useState } from 'react';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FormSheet } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { t } from '@/records/t';
import { disable, endOverlap, useClientWrite, useGrants } from './clients-data';
import { NewKeyForm } from './clients-key';
import { RolesForm } from './clients-roles';
import { type Client, isolate, keyState } from './clients-rules';
import { CopyValue, Fact, Note, QUIET } from './webhooks-parts';
import { when } from './webhooks-words';

export function ClientPanel({ client, headingRef }: { client: Client; headingRef: Ref<HTMLHeadingElement> }) {
  const grants = useGrants(client.id);
  const locations = useLocationsQuery();
  const [asking, setAsking] = useState<'overlap' | 'disable' | null>(null);
  const [sheet, setSheet] = useState<'key' | 'roles' | null>(null);
  const overlapWrite = useClientWrite<object, Client>({ client, send: (_b, h) => endOverlap(client, h) });
  const disableWrite = useClientWrite<object, Client>({ client, send: (_b, h) => disable(client, h) });
  const heading = () => (headingRef && 'current' in headingRef ? headingRef.current : null);
  const active = client.status === 'active';
  // a disabled client has no key that works: nothing about keys is said or offered for it
  const keys = active ? keyState(client, Date.now()) : 'disabled';
  const noRole = active && grants.status === 'success' && grants.data.length === 0;
  const close = () => {
    setAsking(null);
    overlapWrite.reset();
    disableWrite.reset();
  };
  return (
    <RecordSection title={t('settings.clients.section', 'Client')} stacked>
      <div className="flex flex-wrap gap-2">
        {keys === 'one' || keys === 'none' ? (
          <Button variant="outline" onPress={() => setSheet('key')}>
            <Icon icon={Replace} name="Replace" className="size-4" />
            {keys === 'none'
              ? t('settings.clients.newKey.openFirst', 'Register a key')
              : t('settings.clients.newKey.open', 'New key')}
          </Button>
        ) : null}
        {active && grants.status === 'success' ? (
          <Button variant="outline" onPress={() => setSheet('roles')}>
            <Icon icon={ShieldCheck} name="ShieldCheck" className="size-4" />
            {grants.data.length === 0
              ? t('settings.clients.role.give', 'Give role')
              : t('settings.clients.roles.open', 'Change roles')}
          </Button>
        ) : null}
        {keys === 'overlap' ? (
          <Button variant="outline" onPress={() => setAsking('overlap')}>
            <Icon icon={KeyRound} name="KeyRound" className="size-4" />
            {t('settings.clients.overlap.open', 'Stop the old key now')}
          </Button>
        ) : null}
        {active ? (
          <Button variant="outline" onPress={() => setAsking('disable')}>
            <Icon icon={Ban} name="Ban" className="size-4" />
            {t('settings.clients.disable.open', 'Disable')}
          </Button>
        ) : null}
      </div>
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-4">
        <Fact term={t('settings.clients.registeredOn', 'Registered')}>{when(client.created_at)}</Fact>
        <Fact term={t('settings.clients.thumbprint', 'Key thumbprint')}>
          <code dir="ltr" className="break-all text-start text-[length:var(--text-sm)]">
            {client.public_key_thumbprint ?? '-'}
          </code>
        </Fact>
        <Fact term={t('settings.clients.roles', 'Roles')}>
          {grants.status === 'pending' ? (
            <span className="font-normal text-[var(--color-muted)]">
              {t('settings.clients.roles.loading', 'Loading…')}
            </span>
          ) : grants.status === 'error' ? (
            <span className="font-normal text-[var(--color-danger)]">
              {t('settings.clients.roles.error', 'The roles could not be read.')}
            </span>
          ) : grants.data.length === 0 ? (
            t('settings.clients.roles.none', 'No role')
          ) : (
            grants.data
              .map((g) =>
                g.location_id
                  ? t('settings.clients.roleAt', '{role} at {place}', {
                      role: g.role_name,
                      place:
                        locations.data?.find((l) => l.id === g.location_id)?.name ??
                        t('settings.clients.place.some', 'one Location'),
                    })
                  : t('settings.clients.roleAll', '{role}, whole workspace', { role: g.role_name }),
              )
              .join('; ')
          )}
        </Fact>
      </dl>
      <dl>
        <Fact term={t('settings.clients.id.term', 'Client id')}>
          <CopyValue value={client.client_id} label={t('settings.clients.id.label', 'client id')} />
        </Fact>
      </dl>
      {keys === 'disabled' ? null : (
        <p className={QUIET}>
          {keys === 'none'
            ? t(
                'settings.clients.key.noneYet',
                'This client has no key, so it cannot get an access token. Register its key with “Register a key”.',
              )
            : keys === 'overlap'
              ? t(
                  'settings.clients.key.overlap',
                  'The old key still works until {time}, then never again. Stop it now if it may have been shared. To register another new key, stop the old one first.',
                  { time: isolate(when(client.previous_key_expires_at)) },
                )
              : t(
                  'settings.clients.key.one',
                  'This client has one key. It works until you disable the client, or until you register a new key and the old key’s 24 hours are over. The client keeps its id and its webhooks.',
                )}
        </p>
      )}
      {noRole ? (
        <Note tone="warning" state="no-role" title={t('settings.clients.noRole.title', 'No role yet')}>
          <p>
            {t(
              'settings.clients.noRole.body',
              'This client has no access until it has a role: whatever it asks, the answer is no. Press “Give role” to choose one.',
            )}
          </p>
        </Note>
      ) : null}
      <FormSheet
        open={sheet === 'key'}
        onClose={() => setSheet(null)}
        title={
          keys === 'none'
            ? t('settings.clients.newKey.titleFirst', 'Key for {name}', { name: client.name })
            : t('settings.clients.newKey.title', 'New key for {name}', { name: client.name })
        }
        description={
          keys === 'none'
            ? t(
                'settings.clients.newKey.descriptionFirst',
                'Register the partner’s public key. Nothing secret is sent or kept here.',
              )
            : t(
                'settings.clients.newKey.description',
                'Register the partner’s new public key. Nothing secret is sent or kept here.',
              )
        }
        fields={2}
      >
        <NewKeyForm client={client} hasKey={keys !== 'none'} onClose={() => setSheet(null)} />
      </FormSheet>
      <FormSheet
        open={sheet === 'roles'}
        onClose={() => setSheet(null)}
        title={t('settings.clients.roles.title', 'Roles of {name}', { name: client.name })}
        description={t(
          'settings.clients.roles.description',
          'What this client may do, and where. The change takes effect at its next request.',
        )}
        fields={4}
      >
        <RolesForm client={client} onClose={() => setSheet(null)} />
      </FormSheet>
      <ConfirmDialog
        open={asking === 'overlap'}
        onClose={close}
        title={t('settings.clients.overlap.ask', 'Stop the old key of {name} now?', { name: client.name })}
        description={t(
          'settings.clients.overlap.askBody',
          'The old key stops at once, and so do the access tokens it made, at their next call. The new key is not touched. A partner still using the old key gets "refused" until it uses the new one.',
        )}
        confirmLabel={t('settings.clients.overlap.confirm', 'Stop old key')}
        pendingLabel={t('settings.clients.overlap.pending', 'Stopping…')}
        destructive
        write={overlapWrite}
        onReload={() => void overlapWrite.refresh()}
        fallbackFocus={heading}
        onConfirm={() =>
          void overlapWrite.submit({}).then((done) => {
            if (done) setAsking(null);
          })
        }
      />
      <ConfirmDialog
        open={asking === 'disable'}
        onClose={close}
        title={t('settings.clients.disable.ask', 'Disable {name}?', { name: client.name })}
        description={t(
          'settings.clients.disable.askBody',
          'Its access tokens stop at their next call and it gets no new one. Its webhooks stop and their signing keys are removed. This cannot be undone: a disabled client never comes back, so register a new one with “Register client”. Its past calls stay readable here.',
        )}
        confirmLabel={t('settings.clients.disable.confirm', 'Disable client')}
        pendingLabel={t('settings.clients.disable.pending', 'Disabling…')}
        destructive
        write={disableWrite}
        onReload={() => void disableWrite.refresh()}
        fallbackFocus={heading}
        onConfirm={() =>
          void disableWrite.submit({}).then((done) => {
            if (done) setAsking(null);
          })
        }
      />
    </RecordSection>
  );
}
