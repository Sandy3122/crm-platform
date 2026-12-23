// One webhook (M12-15): what it is, how it is doing, what it sends, and its recent deliveries.
// - Health is read when the page opens and every 30 seconds while it is visible, with the time it was read. The words
//   follow the contract: the answer time is the 95th percentile ("95 of 100 answers were this fast or faster") of the
//   last attempt of the newest deliveries of the last 7 days, and fewer than 20 of them give the slowest one.
// - Deliveries: the last 30 days, newest first, only the last attempt of each (the API keeps no more). A change that was
//   not delivered can be sent again, one at a time, while the webhook takes messages.
// - Actions: edit, send a test message, enable again after a pause or a 410, make a new key, stop the old key early and
//   delete. The last three ask first, in plain words (ConfirmDialog). The server's answer decides what is allowed; the
//   buttons only follow the state the API reported.
import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Play, RefreshCw, Send, Trash2 } from 'lucide-react';
import { type Ref, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { useFallbackFocus } from '@/records/focus';
import { FormSheet } from '@/records/form-sheet';
import { LoadMoreFooter } from '@/records/load-more-table';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';
import {
  enable,
  endOverlap,
  type KeyResult,
  ping,
  ROOT,
  remove,
  replay,
  rotate,
  useDeliveries,
  useEndpoint,
  useEndpointWrite,
  useHealth,
  useServiceClients,
} from './webhooks-data';
import { KeyPanel, WebhookForm } from './webhooks-form';
import { CopyValue, Fact, Note, QUIET, SecondFactorLink, StateBadge } from './webhooks-parts';
import {
  answerTime,
  canEnable,
  canReplay,
  type Delivery,
  type Endpoint,
  FEED_DAYS,
  type Health,
  isSlow,
  OVERLAP_HOURS,
  PAUSE_AFTER_HOURS,
  pausedAtLatest,
  replacedKey,
  replayNeedsEnable,
  SMALL_SAMPLE,
  shownState,
  takesMessages,
} from './webhooks-rules';
import {
  changeLine,
  deliveryErrorWord,
  deliveryStateWord,
  droppedWhy,
  durationWord,
  subscriptionLine,
  when,
} from './webhooks-words';

export const LIST_PATH = '/settings/developers/webhooks';

export function EndpointView({ id, headingRef }: { id: string; headingRef: Ref<HTMLHeadingElement> }) {
  // true from the confirmation of a delete until it is refused or the page has left: the reads of this webhook stop,
  // because they would answer "not found" behind the open dialog
  const [deleting, setDeleting] = useState(false);
  const query = useEndpoint(id, !deleting);
  if (query.status !== 'success') {
    return (
      <SettingsPage
        headingRef={headingRef}
        title={t('settings.webhooks.detail.title', 'Webhook')}
        description={t(
          'settings.webhooks.detail.description',
          'State, key and recent deliveries of one webhook.',
        )}
      >
        {query.status === 'pending' ? (
          <LoadingState variant="record" />
        ) : (
          <RecordProblem error={query.error} onRetry={() => void query.refetch()} />
        )}
      </SettingsPage>
    );
  }
  return (
    <Loaded endpoint={query.data} headingRef={headingRef} deleting={deleting} setDeleting={setDeleting} />
  );
}

type Asking = 'delete' | 'rotate' | 'overlap' | null;

function Loaded({
  endpoint,
  headingRef,
  deleting,
  setDeleting,
}: {
  endpoint: Endpoint;
  headingRef: Ref<HTMLHeadingElement>;
  deleting: boolean;
  setDeleting: (deleting: boolean) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const health = useHealth(endpoint.id, !deleting);
  // false once the page has been left (someone went elsewhere while the delete was sent)
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const clients = useServiceClients();
  const clientName = clients.data?.find((c) => c.id === endpoint.service_client_id)?.name ?? null;
  const clientsLoading = clients.status === 'pending';
  const shown = shownState(endpoint);
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState<Asking>(null);
  const [key, setKey] = useState<KeyResult | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const heading = () => (headingRef && 'current' in headingRef ? headingRef.current : null);
  const focusHeading = useRef(() => heading()?.focus());
  focusHeading.current = () => heading()?.focus();

  const deleteWrite = useEndpointWrite<object, { id: string }>({
    endpoint,
    send: (_b, h) => remove(endpoint, h),
  });
  const rotateWrite = useEndpointWrite<object, KeyResult>({
    endpoint,
    typed: false,
    send: (_b, h) => rotate(endpoint, h),
    onStepUp: setStepUp,
  });
  const overlapWrite = useEndpointWrite<object, Endpoint>({
    endpoint,
    send: (_b, h) => endOverlap(endpoint, h),
  });
  const enableWrite = useEndpointWrite<object, Endpoint>({ endpoint, send: (_b, h) => enable(endpoint, h) });
  const pingWrite = useEndpointWrite<object, Delivery>({
    endpoint,
    noMatch: true,
    send: (_b, h) => ping(endpoint, h),
  });

  // the button that made the key is disabled while the old key works: focus goes to the heading when the key dialog closes
  useFallbackFocus(key !== null, heading);
  const old = replacedKey(endpoint, Date.now());
  const sendsOk = takesMessages(endpoint);

  return (
    <SettingsPage
      headingRef={headingRef}
      title={endpoint.name}
      description={t('settings.webhooks.detail.summary', 'Sends changes to your software at {address}', {
        address: endpoint.url,
      })}
      actions={
        <>
          {canEnable(endpoint) ? (
            <Button
              isPending={enableWrite.pending}
              onPress={() =>
                void enableWrite.submit({}).then((done) => {
                  if (done) {
                    toast(t('settings.webhooks.enabled', 'Webhook enabled'));
                    focusHeading.current();
                  }
                })
              }
            >
              <Icon icon={Play} name="Play" className="size-4" />
              {t('settings.webhooks.enable', 'Enable again')}
            </Button>
          ) : null}
          {shown === 'client_disabled' ? null : (
            <Button variant="outline" onPress={() => setEditing(true)}>
              <Icon icon={Pencil} name="Pencil" className="size-4" />
              {t('settings.webhooks.edit', 'Edit')}
            </Button>
          )}
          {sendsOk ? (
            <Button
              variant="outline"
              isPending={pingWrite.pending}
              onPress={() =>
                void pingWrite.submit({}).then((done) => {
                  if (done) toast(t('settings.webhooks.ping.queued', 'Test message queued'));
                })
              }
            >
              <Icon icon={Send} name="Send" className="size-4" />
              {t('settings.webhooks.ping', 'Send test message')}
            </Button>
          ) : null}
          {shown === 'client_disabled' ? null : (
            <Button variant="outline" isDisabled={old !== null} onPress={() => setAsking('rotate')}>
              <Icon icon={KeyRound} name="KeyRound" className="size-4" />
              {t('settings.webhooks.rotate', 'Make new key')}
            </Button>
          )}
          <Button variant="outline" onPress={() => setAsking('delete')}>
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('settings.webhooks.delete', 'Delete')}
          </Button>
        </>
      }
    >
      {old ? (
        <p className={QUIET} data-hint="overlap">
          {t(
            'settings.webhooks.rotate.blocked',
            'A new key is not possible until {time}, because the old key still works. Stop the old key first to make another one.',
            { time: when(old.expires_at) },
          )}
        </p>
      ) : null}
      {[enableWrite, pingWrite].map((w, i) =>
        w.message ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: two fixed writes
          <p key={i} role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {w.message}
          </p>
        ) : null,
      )}
      <StateNote endpoint={endpoint} health={health.data} clientName={clientName} />
      <HealthSection endpoint={endpoint} health={health} />
      <ConnectionSection
        endpoint={endpoint}
        clientName={clientName}
        clientsLoading={clientsLoading}
        old={old}
        onStopOld={() => setAsking('overlap')}
      />
      <RecordSection
        title={t('settings.webhooks.sends.title', 'What is sent')}
        description={t(
          'settings.webhooks.sends.description',
          'Each message holds ids and codes only. The service client’s access is checked again for every message.',
        )}
      >
        <ul className="flex flex-col gap-1">
          {endpoint.subscriptions.map((s) => (
            <li key={s.resource_type} className="text-[var(--color-ink)]">
              {subscriptionLine(s.resource_type, s.change_types)}
            </li>
          ))}
        </ul>
      </RecordSection>
      <Deliveries endpoint={endpoint} enabled={!deleting} />

      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('settings.webhooks.edit.title', 'Edit webhook')}
        description={t('settings.webhooks.edit.description', 'Change the name, the address or what is sent.')}
        fields={3}
      >
        <WebhookForm
          endpoint={endpoint}
          clientName={clientName}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast(t('settings.webhooks.changed', 'Webhook saved'));
          }}
        />
      </FormSheet>

      <ConfirmDialog
        open={asking === 'delete'}
        onClose={() => {
          setAsking(null);
          deleteWrite.reset();
        }}
        title={t('settings.webhooks.delete.title', 'Delete this webhook?')}
        description={t(
          'settings.webhooks.delete.body',
          'Nothing is sent to it from now on, and what waits is not sent. Its delivery history can no longer be read, and its keys are removed. This cannot be undone. Your receiver is not told.',
        )}
        confirmLabel={t('settings.webhooks.delete.confirm', 'Delete webhook')}
        pendingLabel={t('settings.webhooks.delete.pending', 'Deleting…')}
        destructive
        write={deleteWrite}
        onConfirm={() => {
          // The write reads this webhook's queries again, and they would answer "not found" behind the open dialog:
          // they stop from here until the delete is refused or the page has left.
          setDeleting(true);
          void deleteWrite.submit({}).then((done) => {
            if (!done) {
              setDeleting(false);
              return;
            }
            setAsking(null);
            toast(t('settings.webhooks.deleted', 'Webhook deleted'));
            // The list on screen is read again only later: take the row out of it now, so no link points at the gone
            // webhook (focus then goes to the page heading).
            queryClient.setQueryData<Endpoint[]>([ROOT, 'list'], (rows) =>
              rows?.filter((e) => e.id !== endpoint.id),
            );
            if (open.current) void navigate(LIST_PATH);
          });
        }}
      />
      <ConfirmDialog
        open={asking === 'rotate'}
        onClose={() => {
          setAsking(null);
          setStepUp(false);
          rotateWrite.reset();
        }}
        title={t('settings.webhooks.rotate.title', 'Make a new key?')}
        description={t(
          'settings.webhooks.rotate.body',
          'The new key signs from now on. For {hours} hours every message carries two signatures, one from the new key and one from the old key, then the old key stops working. Give your receiver the new key within that time. {shown} Needs a second factor verified in the last 10 minutes.',
          {
            hours: num(OVERLAP_HOURS),
            shown:
              endpoint.signature_scheme === 'v1'
                ? t(
                    'settings.webhooks.rotate.shownOnce',
                    'The new secret is shown once, right after you confirm.',
                  )
                : t(
                    'settings.webhooks.rotate.shownPublic',
                    'The new public key is shown right after you confirm.',
                  ),
          },
        )}
        confirmLabel={t('settings.webhooks.rotate.confirm', 'Make new key')}
        pendingLabel={t('settings.webhooks.rotate.pending', 'Making key…')}
        write={rotateWrite}
        {...(stepUp ? { action: <SecondFactorLink /> } : {})}
        onConfirm={() => {
          setStepUp(false);
          void rotateWrite.submit({}).then((done) => {
            if (!done) return;
            setAsking(null);
            setKey(done);
          });
        }}
      />
      <ConfirmDialog
        open={asking === 'overlap'}
        onClose={() => {
          setAsking(null);
          overlapWrite.reset();
        }}
        title={t('settings.webhooks.overlap.ask', 'Stop the old key now?')}
        description={t(
          'settings.webhooks.overlap.askBody',
          'Messages carry only the new signature from now on. A receiver that still checks only the old key will refuse them.',
        )}
        confirmLabel={t('settings.webhooks.overlap.confirm', 'Stop old key')}
        pendingLabel={t('settings.webhooks.overlap.pending', 'Stopping…')}
        destructive
        write={overlapWrite}
        fallbackFocus={heading}
        onConfirm={() =>
          void overlapWrite.submit({}).then((done) => {
            if (!done) return;
            setAsking(null);
            toast(t('settings.webhooks.overlap.done', 'Old key stopped'));
          })
        }
      />
      <DialogContent
        isOpen={key !== null}
        onOpenChange={(open) => {
          if (!open) setKey(null);
        }}
        isDismissable={false}
        isKeyboardDismissDisabled
      >
        <DialogHeader>
          <DialogTitle>{t('settings.webhooks.newKey.title', 'New signing key')}</DialogTitle>
          <DialogDescription>
            {t('settings.webhooks.newKey.body', 'The new key signs every message from now on.')}
          </DialogDescription>
        </DialogHeader>
        <div className="px-6 pt-4">{key ? <KeyPanel result={key} rotated /> : null}</div>
        <DialogFooter>
          <Button autoFocus onPress={() => setKey(null)}>
            {key?.signing_secret
              ? t('settings.webhooks.doneCopied', 'Done, I have copied it')
              : t('settings.webhooks.done', 'Done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </SettingsPage>
  );
}

/* ---- what the state means ---- */

function StateNote({
  endpoint,
  health,
  clientName,
}: {
  endpoint: Endpoint;
  health: Health | undefined;
  clientName: string | null;
}) {
  const shown = shownState(endpoint);
  if (shown === 'healthy') return null;
  if (shown === 'client_disabled') {
    return (
      <Note
        tone="warning"
        state="client-disabled"
        title={t('settings.webhooks.note.clientDisabled.title', 'Its service client is disabled')}
      >
        <p>
          {clientName
            ? t(
                'settings.webhooks.note.clientDisabled.named',
                'The service client {name} is disabled, so nothing is sent and the signing keys are gone.',
                { name: clientName },
              )
            : t(
                'settings.webhooks.note.clientDisabled.body',
                'The service client of this webhook is disabled, so nothing is sent and the signing keys are gone.',
              )}{' '}
          {t(
            'settings.webhooks.note.clientDisabled.next',
            'A disabled client cannot come back. Delete this webhook and make a new one for another client.',
          )}
        </p>
      </Note>
    );
  }
  if (shown === 'failing') {
    const latest = health ? pausedAtLatest(health) : null;
    return (
      <Note
        tone="danger"
        state="failing"
        title={t('settings.webhooks.note.failing.title', 'This webhook is failing')}
      >
        <p>
          {t(
            'settings.webhooks.note.failing.body',
            'The last attempts to reach your receiver failed. One request at a time is tried until one succeeds, and what waits is kept.',
          )}
        </p>
        {latest ? (
          <p>
            {t(
              'settings.webhooks.note.failing.pause',
              'If nothing succeeds, it is paused at {time} at the latest.',
              { time: when(new Date(latest).toISOString()) },
            )}
          </p>
        ) : null}
      </Note>
    );
  }
  if (shown === 'paused') {
    return (
      <Note
        tone="warning"
        state="paused"
        title={t('settings.webhooks.note.paused.title', 'This webhook is paused')}
      >
        <p>
          {t(
            'settings.webhooks.note.paused.body',
            'Nothing was accepted for the whole retry period (up to {hours} hours), so nothing new is sent. Fix your receiver, then enable it again: what still waits is sent at once, and the failure count starts from zero.',
            { hours: num(PAUSE_AFTER_HOURS) },
          )}
        </p>
        <p>
          {t(
            'settings.webhooks.note.off.missed',
            'Changes made while it was off are not sent. Read the change feed for them, or send single deliveries again below.',
          )}
        </p>
      </Note>
    );
  }
  return (
    <Note
      tone="danger"
      state="disabled"
      title={t('settings.webhooks.note.disabled.title', 'This webhook is turned off')}
    >
      <p>
        {t(
          'settings.webhooks.note.disabled.body',
          'Your receiver answered that the address is gone (410), so we turned it off. Make the address work again, then enable it.',
        )}
      </p>
      <p>
        {t(
          'settings.webhooks.note.off.missed',
          'Changes made while it was off are not sent. Read the change feed for them, or send single deliveries again below.',
        )}
      </p>
    </Note>
  );
}

/* ---- health ---- */

function HealthSection({ endpoint, health }: { endpoint: Endpoint; health: ReturnType<typeof useHealth> }) {
  const queryClient = useQueryClient();
  const refresh = (
    <Button
      variant="ghost"
      size="sm"
      isPending={health.isFetching}
      onPress={() => void queryClient.invalidateQueries({ queryKey: ['webhook-endpoints', endpoint.id] })}
    >
      <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
      {t('settings.webhooks.health.refresh', 'Read again')}
    </Button>
  );
  return (
    <RecordSection
      title={t('settings.webhooks.health.title', 'Health')}
      action={refresh}
      description={
        health.dataUpdatedAt
          ? t('settings.webhooks.health.asOf', 'Read at {time}. It is read again every 30 seconds.', {
              time: when(new Date(health.dataUpdatedAt).toISOString()),
            })
          : undefined
      }
    >
      {health.status === 'pending' ? (
        <HealthSkeleton />
      ) : health.status === 'error' ? (
        <RecordProblem error={health.error} onRetry={() => void health.refetch()} />
      ) : (
        <HealthFacts health={health.data} endpoint={endpoint} />
      )}
    </RecordSection>
  );
}

/** The loading state in the shape of the facts that follow: six small labels, each over its value. */
function HealthSkeleton() {
  return (
    <div role="status" aria-busy="true" data-state="loading" className="flex flex-col gap-4">
      <span className="sr-only">{t('states.loading', 'Loading')}</span>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-4">
        {Array.from({ length: 6 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed count of identical placeholders
          <div key={i} className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-5 w-32" />
          </div>
        ))}
      </div>
      <Skeleton className="h-3 w-2/3" />
    </div>
  );
}

function HealthFacts({ health, endpoint }: { health: Health; endpoint: Endpoint }) {
  const answer = answerTime(health);
  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-4">
        <Fact term={t('settings.webhooks.health.state', 'State')}>
          <span className="inline-flex flex-wrap items-center gap-2">
            <StateBadge shown={shownState(endpoint)} />
            <span className={`${QUIET} font-normal`}>
              {t('settings.webhooks.health.since', 'since {time}', { time: when(health.state_changed_at) })}
            </span>
          </span>
        </Fact>
        <Fact term={t('settings.webhooks.health.waiting', 'Waiting to be sent')}>
          {health.waiting === 0
            ? t('settings.webhooks.health.nothing', 'Nothing')
            : t(
                'settings.webhooks.health.waitingCount',
                '{count, plural, one {# message} other {# messages}}, the oldest from {time}',
                {
                  count: health.waiting,
                  time: when(health.oldest_waiting_at),
                },
              )}
        </Fact>
        <Fact term={t('settings.webhooks.health.lastSuccess', 'Last message accepted')}>
          {health.last_success_at
            ? when(health.last_success_at)
            : t('settings.webhooks.health.noSuccess', 'None yet')}
        </Fact>
        <Fact term={t('settings.webhooks.health.failures', 'Failed attempts in a row')}>
          {num(health.consecutive_failures)}
        </Fact>
        {health.waits_until ? (
          <Fact term={t('settings.webhooks.health.waitsUntil', 'Nothing is sent before')}>
            {when(health.waits_until)}
          </Fact>
        ) : null}
        <Fact term={t('settings.webhooks.health.answer', 'How fast the receiver answers')}>
          {answer.kind === 'none' ? (
            t('settings.webhooks.health.answerNone', 'No answers in the last 7 days')
          ) : (
            <span className="inline-flex flex-wrap items-center gap-2">
              {answer.kind === 'p95'
                ? t('settings.webhooks.health.p95', '95 of 100 answers took {time} or less', {
                    time: durationWord(answer.ms),
                  })
                : t('settings.webhooks.health.slowest', 'The slowest answer took {time}', {
                    time: durationWord(answer.ms),
                  })}
              {isSlow(answer.ms) ? (
                <Badge variant="warning">{t('settings.webhooks.health.slow', 'Slow')}</Badge>
              ) : null}
            </span>
          )}
        </Fact>
      </dl>
      {answer.kind === 'none' ? null : (
        <p className={QUIET}>
          {answer.kind === 'slowest'
            ? t(
                'settings.webhooks.health.smallSample',
                '{count, plural, one {Only # answer} other {Only # answers}} so far, fewer than {min}, so this is the slowest of them.',
                { count: answer.sample, min: num(SMALL_SAMPLE) },
              )
            : t(
                'settings.webhooks.health.sample',
                'From the last {count, plural, one {# answer} other {# answers}} of the past 7 days. Test messages and requests with no answer are not counted. Slow means 5 seconds or more.',
                { count: answer.sample },
              )}
        </p>
      )}
    </div>
  );
}

/* ---- the connection and the keys ---- */

function ConnectionSection({
  endpoint,
  clientName,
  clientsLoading,
  old,
  onStopOld,
}: {
  endpoint: Endpoint;
  clientName: string | null;
  clientsLoading: boolean;
  old: Endpoint['keys'][number] | null;
  onStopOld: () => void;
}) {
  const v1 = endpoint.signature_scheme === 'v1';
  const current = endpoint.keys[0];
  return (
    <RecordSection title={t('settings.webhooks.connection.title', 'Connection and keys')}>
      <div className="flex flex-col gap-4">
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-4">
          <Fact term={t('settings.webhooks.connection.client', 'Service client')}>
            {clientName ??
              (clientsLoading ? '' : t('settings.webhooks.connection.clientUnknown', 'Not shown to you'))}
          </Fact>
          <Fact term={t('settings.webhooks.connection.signing', 'Signed with')}>
            {v1
              ? t('settings.webhooks.connection.v1', 'Shared secret (HMAC-SHA256)')
              : t('settings.webhooks.connection.v2a', 'Public key (Ed25519)')}
          </Fact>
          <Fact term={t('settings.webhooks.connection.created', 'Made')}>{when(endpoint.created_at)}</Fact>
          <Fact term={t('settings.webhooks.connection.updated', 'Last changed')}>
            {when(endpoint.updated_at)}
          </Fact>
        </dl>
        <div className="flex flex-col gap-1">
          <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('settings.webhooks.connection.address', 'Address')}
          </span>
          <CopyValue value={endpoint.url} label={t('settings.webhooks.connection.addressLabel', 'address')} />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('settings.webhooks.key.id', 'Webhook id')}
          </span>
          <CopyValue value={endpoint.id} label={t('settings.webhooks.key.idLabel', 'webhook id')} />
        </div>
        {v1 ? (
          <p className={QUIET}>
            {old
              ? t(
                  'settings.webhooks.connection.v1HelpOverlap',
                  'The shared secret was shown once, when it was made.',
                )
              : t(
                  'settings.webhooks.connection.v1Help',
                  'The shared secret was shown once, when it was made. If it is lost, make a new key.',
                )}
          </p>
        ) : current?.public_key ? (
          <div className="flex flex-col gap-1">
            <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('settings.webhooks.key.public', 'Public key')}
            </span>
            <CopyValue
              value={current.public_key}
              label={t('settings.webhooks.key.publicLabel', 'public key')}
            />
          </div>
        ) : null}
        {old ? (
          <Note
            tone="info"
            state="overlap"
            title={t('settings.webhooks.overlap.title', 'The old key still works for now')}
            action={
              <Button variant="outline" size="sm" onPress={onStopOld}>
                {t('settings.webhooks.overlap.stop', 'Stop the old key now')}
              </Button>
            }
          >
            <p>
              {t(
                'settings.webhooks.overlap.statusBody',
                'Every message carries two signatures until {time}. After that only the new key signs.',
                { time: when(old.expires_at) },
              )}
            </p>
            {!v1 && old.public_key ? (
              <div className="flex flex-col gap-1">
                <span className="font-medium">{t('settings.webhooks.overlap.oldKey', 'Old public key')}</span>
                <CopyValue
                  value={old.public_key}
                  label={t('settings.webhooks.overlap.oldKeyLabel', 'old public key')}
                />
              </div>
            ) : null}
          </Note>
        ) : null}
      </div>
    </RecordSection>
  );
}

/* ---- deliveries ---- */

const FILTERS = ['', 'waiting', 'sending', 'delivered', 'dead', 'dropped'] as const;

function Deliveries({ endpoint, enabled }: { endpoint: Endpoint; enabled: boolean }) {
  const [filter, setFilter] = useState('');
  const filterBox = useRef<HTMLDivElement>(null);
  const list = useDeliveries(endpoint.id, filter, enabled);
  const now = Date.now();
  const columns = useMemo<ColumnDef<Delivery>[]>(
    () => [
      {
        id: 'time',
        header: t('settings.webhooks.deliveries.col.time', 'Time'),
        enableSorting: false,
        cell: ({ row }) => when(row.original.last_attempt_at ?? row.original.created_at),
      },
      {
        id: 'result',
        header: t('settings.webhooks.deliveries.col.result', 'Result'),
        enableSorting: false,
        cell: ({ row }) => <Result delivery={row.original} />,
      },
      {
        id: 'message',
        header: t('settings.webhooks.deliveries.col.message', 'Message'),
        enableSorting: false,
        cell: ({ row }) => messageWord(row.original),
      },
      {
        id: 'actions',
        header: () => (
          <span className="sr-only">{t('settings.webhooks.deliveries.col.actions', 'Actions')}</span>
        ),
        enableSorting: false,
        cell: ({ row }) =>
          canReplay(endpoint, row.original, now) ? (
            <ReplayButton
              endpoint={endpoint}
              delivery={row.original}
              onQueued={() => filterBox.current?.querySelector('button')?.focus()}
            />
          ) : null,
      },
    ],
    [endpoint, now],
  );
  const filterLabel = t('settings.webhooks.deliveries.filter', 'Show');
  return (
    <RecordSection
      title={t('settings.webhooks.deliveries.title', 'Recent deliveries')}
      description={t(
        'settings.webhooks.deliveries.description',
        'The last {days} days. Each one shows its last attempt only, with the number of attempts.',
        { days: num(FEED_DAYS) },
      )}
      action={
        <div ref={filterBox} className="w-44">
          <Select
            aria-label={filterLabel}
            selectedKey={filter === '' ? 'all' : filter}
            onSelectionChange={(k) => setFilter(k === 'all' ? '' : String(k))}
          >
            {FILTERS.map((f) => (
              <SelectItem key={f || 'all'} id={f || 'all'}>
                {f === '' ? t('settings.webhooks.deliveries.all', 'All') : deliveryStateWord(f)}
              </SelectItem>
            ))}
          </Select>
        </div>
      }
    >
      {list.status === 'pending' ? (
        <LoadingState variant="table" rows={4} />
      ) : list.status === 'error' ? (
        <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        <EmptyPlace
          title={
            filter === ''
              ? t('settings.webhooks.deliveries.empty.title', 'No deliveries yet')
              : t('settings.webhooks.deliveries.empty.filtered', 'No deliveries in this state')
          }
          description={
            filter !== ''
              ? t('settings.webhooks.deliveries.empty.filteredBody', 'Show all deliveries to see the others.')
              : takesMessages(endpoint)
                ? t(
                    'settings.webhooks.deliveries.empty.description',
                    'A delivery appears here when a change is sent. Send a test message to try the address.',
                  )
                : t(
                    'settings.webhooks.deliveries.empty.descriptionOff',
                    'A delivery appears here when a change is sent.',
                  )
          }
        />
      ) : (
        <div className="flex flex-col gap-3">
          {replayNeedsEnable(endpoint, list.rows) ? (
            <p className={QUIET} data-hint="enable-first">
              {t('settings.webhooks.deliveries.enableFirst', 'Enable the webhook to send a change again.')}
            </p>
          ) : null}
          <DataTable
            aria-label={t('settings.webhooks.deliveries.title', 'Recent deliveries')}
            columns={columns}
            data={list.rows}
            getRowId={(r) => r.id}
            pagination={{
              pageIndex: 0,
              pageSize: Math.max(list.rows.length, 1),
              total: list.rows.length,
              onPageChange: () => {},
            }}
            showPagination={false}
            maxBodyHeight="50svh"
          />
          <LoadMoreFooter list={list} />
        </div>
      )}
    </RecordSection>
  );
}

function messageWord(d: Delivery): string {
  if (d.kind === 'ping') return t('settings.webhooks.deliveries.ping', 'Test message');
  const dot = d.type?.indexOf('.') ?? -1;
  if (!d.type || dot < 1) return t('settings.webhooks.deliveries.change', 'Change');
  return changeLine(d.type.slice(0, dot), d.type.slice(dot + 1));
}

const STATE_VARIANT: Record<string, 'secondary' | 'success' | 'danger' | 'warning'> = {
  waiting: 'secondary',
  sending: 'secondary',
  delivered: 'success',
  dead: 'danger',
  dropped: 'warning',
};

/** The receiver gave no answer, so there is no answer time to show. */
const NO_ANSWER = new Set(['timeout', 'interrupted']);

/** The state in words, the status code of the last attempt, and why it failed, in a sentence. */
function Result({ delivery }: { delivery: Delivery }) {
  const why = deliveryErrorWord(delivery.last_error);
  return (
    <div className="flex max-w-60 flex-col gap-1 whitespace-normal">
      <span className="inline-flex flex-wrap items-center gap-2">
        <Badge variant={STATE_VARIANT[delivery.state] ?? 'secondary'} className="whitespace-nowrap">
          {deliveryStateWord(delivery.state)}
        </Badge>
        {delivery.last_status === null ? null : (
          <span className={QUIET}>
            {t('settings.webhooks.deliveries.status', 'Status {code}', {
              code: String(delivery.last_status),
            })}
          </span>
        )}
      </span>
      <span className={QUIET}>
        {t('settings.webhooks.deliveries.attempts', '{count, plural, one {# attempt} other {# attempts}}', {
          count: delivery.attempts,
        })}
        {delivery.last_duration_ms === null || NO_ANSWER.has(delivery.last_error ?? '')
          ? ''
          : t('settings.webhooks.deliveries.took', ', answered in {time}', {
              time: durationWord(delivery.last_duration_ms),
            })}
      </span>
      {delivery.state === 'dropped' ? <span className={QUIET}>{droppedWhy()}</span> : null}
      {why && delivery.state !== 'delivered' ? <span className={QUIET}>{why}</span> : null}
      {delivery.state === 'waiting' && delivery.next_attempt_at ? (
        <span className={QUIET}>
          {t('settings.webhooks.deliveries.next', 'Next attempt not before {time}', {
            time: when(delivery.next_attempt_at),
          })}
        </span>
      ) : null}
    </div>
  );
}

function ReplayButton({
  endpoint,
  delivery,
  onQueued,
}: {
  endpoint: Endpoint;
  delivery: Delivery;
  onQueued: () => void;
}) {
  const write = useEndpointWrite<object, Delivery>({
    endpoint,
    noMatch: true,
    send: (_b, h) => replay(endpoint, delivery.id, h),
  });
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        isPending={write.pending}
        onPress={() =>
          void write.submit({}).then((done) => {
            if (done) {
              toast(t('settings.webhooks.replay.queued', 'Queued to send again'));
              onQueued();
            }
          })
        }
        aria-label={t('settings.webhooks.replay.named', 'Send again: {message}', {
          message: messageWord(delivery),
        })}
      >
        {write.pending
          ? t('settings.webhooks.replay.pending', 'Queuing…')
          : t('settings.webhooks.replay', 'Send again')}
      </Button>
      {write.message ? (
        <p role="alert" className="max-w-64 text-end text-[length:var(--text-xs)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
    </div>
  );
}
