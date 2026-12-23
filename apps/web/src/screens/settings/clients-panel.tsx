// What one service client is and what can be done with it, at the top of its page (M12-25b): its id, its key, its roles,
// and the two actions that remove access: end the old key now, and disable the client. Neither asks for a second factor
// (removing access must be quick). Giving a client that has no role its role again opens the same sheet as registering.
import { Ban, KeyRound, ShieldPlus } from 'lucide-react';
import { type Ref, useState } from 'react';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FormSheet } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { t } from '@/records/t';
import { disable, endOverlap, useClientWrite, useGrants } from './clients-data';
import { ClientForm } from './clients-form';
import { type Client, keyState } from './clients-rules';
import { CopyValue, Fact, Note, QUIET } from './webhooks-parts';
import { when } from './webhooks-words';

export function ClientPanel({ client, headingRef }: { client: Client; headingRef: Ref<HTMLHeadingElement> }) {
  const grants = useGrants(client.id);
  const locations = useLocationsQuery();
  const [asking, setAsking] = useState<'overlap' | 'disable' | null>(null);
  const [giving, setGiving] = useState(false);
  const overlapWrite = useClientWrite<object, Client>({ client, send: (_b, h) => endOverlap(client, h) });
  const disableWrite = useClientWrite<object, Client>({ client, send: (_b, h) => disable(client, h) });
  const heading = () => (headingRef && 'current' in headingRef ? headingRef.current : null);
  const active = client.status === 'active';
  const keys = keyState(client, Date.now());
  const noRole = active && grants.status === 'success' && grants.data.length === 0;
  const close = () => {
    setAsking(null);
    overlapWrite.reset();
    disableWrite.reset();
  };
  return (
    <RecordSection
      title={t('settings.clients.section', 'Client')}
      stacked
      action={
        <>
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
        </>
      }
    >
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-4">
        <Fact term={t('settings.clients.registeredOn', 'Registered')}>{when(client.created_at)}</Fact>
        <Fact term={t('settings.clients.thumbprint', 'Key thumbprint')}>
          <code dir="ltr" className="break-all text-start text-[length:var(--text-sm)]">
            {client.public_key_thumbprint ?? '-'}
          </code>
        </Fact>
        <Fact term={t('settings.clients.roles', 'Roles')}>
          {grants.status === 'success' && grants.data.length > 0
            ? grants.data
                .map((g) =>
                  g.location_id
                    ? t('settings.clients.roleAt', '{role} at {place}', {
                        role: g.role_name,
                        place: locations.data?.find((l) => l.id === g.location_id)?.name ?? '',
                      })
                    : t('settings.clients.roleAll', '{role}, whole workspace', { role: g.role_name }),
                )
                .join('; ')
            : '-'}
        </Fact>
      </dl>
      <CopyValue value={client.client_id} label={t('settings.clients.id.label', 'client id')} />
      <p className={QUIET}>
        {keys === 'overlap'
          ? t(
              'settings.clients.key.overlap',
              'The old key still works until {time}, then never again. Stop it now if it may have been shared.',
              { time: when(client.previous_key_expires_at) },
            )
          : t(
              'settings.clients.key.one',
              'This client has one key. It works until you disable the client. To change the key, register a new client with the new key and disable this one; webhooks belong to one client, so add them again for the new one.',
            )}
      </p>
      {noRole ? (
        <Note
          tone="warning"
          state="no-role"
          title={t('settings.clients.noRole.title', 'No role yet')}
          action={
            <Button variant="outline" onPress={() => setGiving(true)}>
              <Icon icon={ShieldPlus} name="ShieldPlus" className="size-4" />
              {t('settings.clients.role.give', 'Give role')}
            </Button>
          }
        >
          <p>
            {t(
              'settings.clients.noRole.body',
              'This client has no access until it has a role: whatever it asks, the answer is no.',
            )}
          </p>
        </Note>
      ) : null}
      <FormSheet
        open={giving}
        onClose={() => setGiving(false)}
        title={t('settings.clients.role.give', 'Give role')}
        description={t('settings.clients.role.giveBody', 'Choose what this client may do and where.')}
        fields={2}
      >
        <ClientForm existing={client} onClose={() => setGiving(false)} onDone={() => setGiving(false)} />
      </FormSheet>
      <ConfirmDialog
        open={asking === 'overlap'}
        onClose={close}
        title={t('settings.clients.overlap.ask', 'Stop the old key now?')}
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
        title={t('settings.clients.disable.ask', 'Disable this client?')}
        description={t(
          'settings.clients.disable.askBody',
          'Its access tokens stop at their next call and it gets no new one. Its webhooks stop and their signing keys are removed. This cannot be undone: a disabled client never comes back, so register a new one to start again. Its past calls stay readable here.',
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
