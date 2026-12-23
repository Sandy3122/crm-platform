// What one service client is and what can be done with it, at the top of its page (M12-25b): its id, its key, its roles,
// and the two actions that remove access: end the old key now, and disable the client. Neither asks for a second factor
// (removing access must be quick).
import { Ban, KeyRound } from 'lucide-react';
import { type Ref, useState } from 'react';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { useLocationsQuery } from '@/records/lookups';
import { t } from '@/records/t';
import { disable, endOverlap, useClientWrite, useGrants } from './clients-data';
import { type Client, keyState } from './clients-rules';
import { CopyValue, Fact, Note, QUIET } from './webhooks-parts';
import { when } from './webhooks-words';

export function ClientPanel({ client, headingRef }: { client: Client; headingRef: Ref<HTMLHeadingElement> }) {
  const grants = useGrants(client.id);
  const locations = useLocationsQuery();
  const [asking, setAsking] = useState<'overlap' | 'disable' | null>(null);
  const overlapWrite = useClientWrite<object, Client>({ client, send: (_b, h) => endOverlap(client, h) });
  const disableWrite = useClientWrite<object, Client>({ client, send: (_b, h) => disable(client, h) });
  const heading = () => (headingRef && 'current' in headingRef ? headingRef.current : null);
  const active = client.status === 'active';
  // a disabled client has no key that works: nothing about keys is said or offered for it
  const keys = active ? keyState(client, Date.now()) : 'none';
  const noRole = active && grants.status === 'success' && grants.data.length === 0;
  const close = () => {
    setAsking(null);
    overlapWrite.reset();
    disableWrite.reset();
  };
  return (
    <RecordSection title={t('settings.clients.section', 'Client')} stacked>
      <div className="flex flex-wrap gap-2">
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
      {keys === 'none' ? null : (
        <p className={QUIET}>
          {keys === 'overlap'
            ? t(
                'settings.clients.key.overlap',
                'The old key still works until {time}, then never again. Stop it now if it may have been shared.',
                { time: when(client.previous_key_expires_at) },
              )
            : t(
                'settings.clients.key.one',
                'This client has one key. It works until you disable the client. For a new key or another role, ask your platform operator: it is done together with your administrator, and the client keeps its id and its webhooks.',
              )}
        </p>
      )}
      {noRole ? (
        <Note tone="warning" state="no-role" title={t('settings.clients.noRole.title', 'No role yet')}>
          <p>
            {t(
              'settings.clients.noRole.body',
              'This client has no access until it has a role: whatever it asks, the answer is no. Ask your platform operator to give it one, together with your administrator.',
            )}
          </p>
        </Note>
      ) : null}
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
          'Its access tokens stop at their next call and it gets no new one. Its webhooks stop and their signing keys are removed. This cannot be undone: a disabled client never comes back, so ask your platform operator to register a new one. Its past calls stay readable here.',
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
