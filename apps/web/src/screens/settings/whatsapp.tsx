// Settings > Integrations > WhatsApp (M4-10). API: /v1/integrations/whatsapp/... (`integrations.view` to read,
// `integrations.manage` to change; the buttons show for everyone and a refusal is said in words, like the Unite page).
//
// What the page shows: each connected number with its state, health and last event (never a key, a secret or the webhook
// address: the API returns none), the setup checklist with a warning until the admin has confirmed every item, which
// number each Location sends from, the message templates with their category and the sends waiting on them, and the
// contact-time windows. Connect, pause, resume, register-webhook-again and remove are asynchronous on the server: each answers 202
// with a request that this page polls (GET /requests/{id}) and words as "Connecting…" until it is done or failed, with
// the plain-words reason of the failure. A request still pending after a reload is found again from the request list.
//
// Designed states: loading, empty, error with retry, offline, forbidden, a request in progress, a failed request, and a
// version conflict worded by each write. Nothing about a number or a name goes in the address, the title or storage.

import { useQueryClient } from '@tanstack/react-query';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CirclePause,
  MessageCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useSession } from '@/api/session';
import { LoadingState, OfflineBanner } from '@/components/patterns/states';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';
import { Fact } from './unite-parts';
import { placeLocationId } from './unite-rules';
import { TRACKING_PATH } from './website-tracking-rules';
import { ChatLeadsPanel } from './whatsapp-chat-leads';
import {
  type Connection,
  type ConnectionRequest,
  connectionAction,
  ROOT,
  useConnections,
  useRecentRequests,
  useRequest,
  useWhatsAppWrite,
} from './whatsapp-data';
import { ConnectForm, RegionSetting } from './whatsapp-forms';
import { actionsOf, attentionOf } from './whatsapp-rules';
import { ChecklistFor, ContactTimeSection, LocationsSection, TemplatesFor } from './whatsapp-sections';
import {
  doneWords,
  errorCodeWords,
  failedWords,
  isolate,
  ltr,
  pendingWords,
  regionLabel,
  regionWords,
} from './whatsapp-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const BANNER =
  'flex items-start gap-3 rounded-[var(--radius-panel)] border p-4 text-[length:var(--text-sm)] text-[var(--color-ink)]';
const WARN = `${BANNER} border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)]`;
const DANGER = `${BANNER} border-[color-mix(in_srgb,var(--color-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)]`;
const FOCUSABLE =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

/* ---- the requests being followed ---- */

interface Tracked {
  id: string;
  kind: ConnectionRequest['kind'];
  connectionId: string | null;
  /** started by a press on this page: focus follows it. A request found again after a reload leaves focus alone. */
  focus: boolean;
}

/** The number a request is about, in its own direction, when there is more than one number to tell apart. */
function PhoneTag({ phone }: { phone: string | undefined }) {
  return phone ? (
    <>
      {' '}
      <bdi dir="ltr">{phone}</bdi>
    </>
  ) : null;
}

/** One pending request, polled by id. It says what is happening and, when the server is slow, how to look again. */
function RequestLine({
  tracked,
  phone,
  onSettled,
}: {
  tracked: Tracked;
  phone: string | undefined;
  onSettled: (request: ConnectionRequest, focus: boolean) => void;
}) {
  const [round, setRound] = useState(0);
  const { request, capped: slow } = useRequest(tracked.id, round);
  const settled = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  // a request the person just started takes focus, so it is not lost when the button that started it goes off
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on mount
  useEffect(() => {
    if (tracked.focus) ref.current?.focus();
  }, []);
  useEffect(() => {
    if (request && request.status !== 'pending' && !settled.current) {
      settled.current = true;
      onSettled(request, tracked.focus);
    }
  }, [request, onSettled, tracked.focus]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="status"
      data-state="connecting"
      data-kind={tracked.kind}
      className={`${BANNER} border-[var(--color-line)] bg-[var(--color-surface)] ${FOCUSABLE}`}
    >
      <Spinner className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-medium">
          {pendingWords(tracked.kind)}
          <PhoneTag phone={phone} />
        </p>
        {slow ? (
          <>
            <p className={QUIET}>
              {t(
                'whatsapp.request.slow',
                'This is taking longer than usual. It keeps running on the server. You can look again.',
              )}
            </p>
            <div>
              <Button variant="outline" size="sm" onPress={() => setRound((r) => r + 1)}>
                <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
                {t('whatsapp.request.again', 'Check again')}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function FailureLine({
  request,
  phone,
  onDismiss,
}: {
  request: ConnectionRequest;
  phone: string | undefined;
  onDismiss: () => void;
}) {
  return (
    <div
      tabIndex={-1}
      role="alert"
      data-state="failed"
      data-failure
      data-error-code={request.error_code ?? 'unknown'}
      className={`${DANGER} ${FOCUSABLE}`}
    >
      <Icon
        icon={CircleAlert}
        name="CircleAlert"
        className="mt-0.5 size-5 shrink-0 text-[var(--color-danger)]"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-medium">
          {failedWords(request.kind)}
          <PhoneTag phone={phone} />
        </p>
        <p>{errorCodeWords(request.error_code, request.kind)}</p>
      </div>
      <Button variant="ghost" size="sm" onPress={onDismiss}>
        {t('whatsapp.request.dismiss', 'Dismiss')}
      </Button>
    </div>
  );
}

/* ---- one number ---- */

function attentionBadge(c: Connection): {
  variant: NonNullable<BadgeProps['variant']>;
  icon: typeof CircleCheck;
  name: string;
  text: string;
} {
  switch (attentionOf(c)) {
    case 'needs_rotation':
      return {
        variant: 'danger',
        icon: CircleAlert,
        name: 'CircleAlert',
        text: t('whatsapp.health.rotation', 'Webhook needs registering again'),
      };
    case 'unhealthy':
      return {
        variant: 'danger',
        icon: CircleAlert,
        name: 'CircleAlert',
        text: t('whatsapp.health.unhealthy', 'Not working'),
      };
    case 'low_quality':
      return {
        variant: 'warning',
        icon: CircleAlert,
        name: 'CircleAlert',
        text: t('whatsapp.health.lowQuality', 'Quality is low'),
      };
    case 'checklist':
      return {
        variant: 'warning',
        icon: CircleAlert,
        name: 'CircleAlert',
        text: t('whatsapp.health.checklist', 'Checklist not confirmed'),
      };
    case 'ok':
      return c.health
        ? {
            variant: 'success',
            icon: CircleCheck,
            name: 'CircleCheck',
            text: t('whatsapp.health.ok', 'Healthy'),
          }
        : {
            variant: 'secondary',
            icon: CircleDashed,
            name: 'CircleDashed',
            text: t('whatsapp.health.unchecked', 'Not checked yet'),
          };
  }
}

const qualityWord = (q: 'high' | 'medium' | 'low' | null): string | null =>
  q === 'high'
    ? t('whatsapp.quality.high', 'High')
    : q === 'medium'
      ? t('whatsapp.quality.medium', 'Medium')
      : q === 'low'
        ? t('whatsapp.quality.low', 'Low')
        : null;

/** Where focus goes when the control that started something is gone: the request line, else the way to connect. */
const focusFallback = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-state="connecting"]') ??
  document.querySelector<HTMLElement>('[data-connect]');

function ConnectionCard({
  connection,
  busy,
  onStarted,
  selected,
  onSelect,
  many,
}: {
  connection: Connection;
  busy: boolean;
  onStarted: (request: ConnectionRequest) => void;
  selected: boolean;
  onSelect: () => void;
  many: boolean;
}) {
  const lookup = useLocations();
  const place = lookup.placeFor(placeLocationId(connection.location_ids));
  const when = (iso: string | null) => (iso ? formatDateTime(iso, place) : null);
  const [confirming, setConfirming] = useState(false);
  const [changingRegion, setChangingRegion] = useState(false);
  const region = connection.region === 'ae' ? 'ae' : 'default';
  const pause = useWhatsAppWrite(connectionAction(connection.id, 'pause'));
  const resume = useWhatsAppWrite(connectionAction(connection.id, 'resume'));
  const rotate = useWhatsAppWrite(connectionAction(connection.id, 'rotate-token'));
  const remove = useWhatsAppWrite(connectionAction(connection.id, 'remove'));
  const run = (write: typeof pause) => void write.submit({}).then((r) => r && onStarted(r));
  const actions = actionsOf(connection.status);
  const paused = connection.status === 'disabled';
  const badge = attentionBadge(connection);
  const health = connection.health;
  const message = pause.message ?? resume.message ?? rotate.message;
  const last = when(connection.last_event_at);
  const checked = when(health?.last_checked_at ?? null);
  const quality = qualityWord(health?.quality_rating ?? null);
  const phone = connection.display_phone;
  return (
    <li
      data-connection-state={connection.status}
      data-selected={selected ? 'true' : undefined}
      className={`flex flex-col gap-4 rounded-[var(--radius-panel)] border bg-[var(--color-surface)] p-4 ${
        many && selected ? 'border-[color:var(--color-accent)]' : 'border-[var(--color-line)]'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={MessageCircle} name="MessageCircle" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2
              tabIndex={-1}
              data-card-heading={connection.id}
              className={`min-w-0 break-words rounded-[var(--radius-control)] font-medium text-[var(--color-ink)] ${FOCUSABLE}`}
            >
              <bdi dir="ltr" data-phone>
                {phone}
              </bdi>
            </h2>
            <p className={QUIET}>{t('whatsapp.provider', 'Through Gallabox')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={paused ? 'warning' : 'success'} data-status={connection.status} className="gap-1.5">
            <Icon
              icon={paused ? CirclePause : CircleCheck}
              name={paused ? 'CirclePause' : 'CircleCheck'}
              className="size-3.5"
            />
            {paused ? t('whatsapp.status.paused', 'Paused') : t('whatsapp.status.active', 'Active')}
          </Badge>
          <Badge variant={badge.variant} data-health={attentionOf(connection)} className="gap-1.5">
            <Icon icon={badge.icon} name={badge.name} className="size-3.5" />
            {badge.text}
          </Badge>
        </div>
      </div>
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-3">
        <Fact label={t('whatsapp.fact.lastEvent', 'Last message event')}>
          {last ? <bdi>{last}</bdi> : t('whatsapp.fact.noEvent', 'None yet')}
        </Fact>
        <Fact label={regionLabel()}>{regionWords(region)}</Fact>
        <Fact label={t('whatsapp.fact.quality', 'Number quality')}>
          {quality ?? t('whatsapp.fact.unknown', 'Not reported')}
        </Fact>
        {health?.broadcast_limit != null ? (
          <Fact label={t('whatsapp.fact.limit', 'Messaging limit')}>
            {t('whatsapp.fact.limitValue', '{count} people a day', {
              count: isolate(num(health.broadcast_limit)),
            })}
          </Fact>
        ) : null}
        {checked ? (
          <Fact label={t('whatsapp.fact.checked', 'Health checked')}>
            <bdi>{checked}</bdi>
          </Fact>
        ) : null}
      </dl>
      {health?.needs_rotation ? (
        <div role="status" data-state="needs-rotation" className={DANGER}>
          <Icon
            icon={CircleAlert}
            name="CircleAlert"
            className="mt-0.5 size-5 shrink-0 text-[var(--color-danger)]"
          />
          <p>
            {t(
              'whatsapp.rotation.body',
              'Gallabox disabled or deleted this number’s webhook, so messages are not arriving. Register the webhook again.',
            )}
          </p>
        </div>
      ) : null}
      {connection.waiting_for_template ? (
        <div role="status" data-state="waiting-template" className={WARN}>
          <Icon
            icon={CircleAlert}
            name="CircleAlert"
            className="mt-0.5 size-5 shrink-0 text-[var(--color-warning)]"
          />
          <p>
            {t(
              'whatsapp.waitingTemplate',
              'Add one approved template in Gallabox to finish connecting. Messages to this number are received meanwhile; the connection is confirmed at the next check after the template appears.',
            )}
          </p>
        </div>
      ) : null}
      {!connection.checklist_complete ? (
        <div role="status" data-state="checklist-warning" className={WARN}>
          <Icon
            icon={CircleAlert}
            name="CircleAlert"
            className="mt-0.5 size-5 shrink-0 text-[var(--color-warning)]"
          />
          <p>
            {t(
              'whatsapp.checklist.warning',
              'The setup checklist is not complete ({confirmed} of {total} confirmed). Until every setting is turned off in Gallabox and confirmed here, people may get duplicate or unwanted replies.',
              {
                confirmed: isolate(num(connection.checklist_confirmed)),
                total: isolate(num(connection.checklist_total)),
              },
            )}
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {many ? (
          <Button
            variant={selected ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={selected}
            aria-label={
              selected
                ? t('whatsapp.card.selectedFor', 'Showing details for {number}', { number: ltr(phone) })
                : t('whatsapp.card.selectFor', 'Show details for {number}', { number: ltr(phone) })
            }
            onPress={onSelect}
          >
            {selected
              ? t('whatsapp.card.selected', 'Showing details')
              : t('whatsapp.card.select', 'Show details')}
          </Button>
        ) : null}
        {actions.pause ? (
          <Button
            variant="outline"
            size="sm"
            isDisabled={busy}
            isPending={pause.pending}
            onPress={() => run(pause)}
          >
            <Icon icon={Pause} name="Pause" className="size-4" />
            {t('whatsapp.pause', 'Pause')}
          </Button>
        ) : null}
        {actions.resume ? (
          <Button
            variant="outline"
            size="sm"
            isDisabled={busy}
            isPending={resume.pending}
            onPress={() => run(resume)}
          >
            <Icon icon={Play} name="Play" className="size-4" />
            {t('whatsapp.resume', 'Resume')}
          </Button>
        ) : null}
        {actions.rotate ? (
          <Button
            variant="outline"
            size="sm"
            isDisabled={busy}
            isPending={rotate.pending}
            onPress={() => run(rotate)}
          >
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('whatsapp.rotate', 'Register webhook again')}
          </Button>
        ) : null}
        {actions.remove && !changingRegion ? (
          <Button variant="outline" size="sm" isDisabled={busy} onPress={() => setChangingRegion(true)}>
            {t('whatsapp.region.change', 'Change region')}
          </Button>
        ) : null}
        {actions.remove ? (
          <Button variant="ghost" size="sm" isDisabled={busy} onPress={() => setConfirming(true)}>
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('whatsapp.remove', 'Remove')}
          </Button>
        ) : null}
      </div>
      {changingRegion ? (
        <RegionSetting
          connectionId={connection.id}
          region={region}
          isDisabled={busy}
          onClose={() => setChangingRegion(false)}
        />
      ) : null}
      <p className={QUIET}>
        {t(
          'whatsapp.actions.help',
          'Pause keeps what arrives but stops processing it, and sends wait until you resume. Register the webhook again if messages stop arriving.',
        )}
      </p>
      {message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {message}
        </p>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onClose={() => {
          remove.reset();
          setConfirming(false);
        }}
        title={t('whatsapp.remove.title', 'Remove {number}?', { number: ltr(phone) })}
        description={t(
          'whatsapp.remove.description',
          'The CRM stops sending and receiving messages on this number. Locations that send from it will have no number until you choose another.',
        )}
        confirmLabel={t('whatsapp.remove.confirm', 'Remove number')}
        pendingLabel={t('whatsapp.remove.pending', 'Removing…')}
        destructive
        write={remove}
        fallbackFocus={focusFallback}
        onConfirm={() =>
          void remove.submit({}).then((r) => {
            if (r) {
              setConfirming(false);
              onStarted(r);
            }
          })
        }
      />
    </li>
  );
}

/* ---- the page ---- */

function WhatsAppPage() {
  const list = useConnections();
  const recent = useRecentRequests();
  const queryClient = useQueryClient();
  const [connecting, setConnecting] = useState(false);
  const [tracked, setTracked] = useState<Tracked[]>([]);
  const [failures, setFailures] = useState<ConnectionRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const follow = useCallback(
    (r: ConnectionRequest, focus = true) =>
      setTracked((prev) =>
        prev.some((x) => x.id === r.id)
          ? prev
          : [...prev, { id: r.id, kind: r.kind, connectionId: r.connection_id, focus }],
      ),
    [],
  );

  // a request that was still pending when the page opened (a reload, another tab) is followed again, once
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !recent.data) return;
    resumed.current = true;
    for (const r of recent.data) if (r.status === 'pending') follow(r, false);
  }, [recent.data, follow]);

  const settle = async (r: ConnectionRequest, focus: boolean) => {
    setTracked((prev) => prev.filter((x) => x.id !== r.id));
    if (r.status === 'failed') setFailures((prev) => [...prev.filter((x) => x.id !== r.id), r]);
    else toast(doneWords(r.kind));
    await Promise.all(
      ['connections', 'connection', 'locations', 'templates', 'requests'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [ROOT, key] }),
      ),
    );
    if (!focus) return;
    // once the page shows the new state, focus goes to what the person was working on: the failure, the card, or the way to connect
    requestAnimationFrame(() => {
      const target =
        r.status === 'failed'
          ? document.querySelector<HTMLElement>('[data-failure]')
          : ((r.kind !== 'remove' && r.connection_id
              ? document.querySelector<HTMLElement>(`[data-card-heading="${r.connection_id}"]`)
              : null) ?? document.querySelector<HTMLElement>('[data-connect]'));
      target?.focus();
    });
  };

  const title = t('whatsapp.title', 'WhatsApp');
  const connections = (list.data ?? []).filter((c) => c.status !== 'removed');
  const many = connections.length > 1;
  const chosen = connections.find((c) => c.id === selectedId) ?? connections[0] ?? null;
  const locations = useLocations();
  const whenOf = (iso: string | null) =>
    iso ? formatDateTime(iso, locations.placeFor(placeLocationId(chosen?.location_ids ?? []))) : null;
  const phoneOf = (id: string | null) =>
    many ? connections.find((c) => c.id === id)?.display_phone : undefined;

  const add = (
    <Button data-connect onPress={() => setConnecting(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('whatsapp.connect', 'Connect a number')}
    </Button>
  );
  const dismiss = (id: string) => {
    setFailures((prev) => prev.filter((x) => x.id !== id));
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-connect]')?.focus());
  };

  return (
    <SettingsPage
      title={title}
      description={t(
        'whatsapp.description',
        'Connect your clinic’s WhatsApp number through Gallabox, so your team talks to people in one inbox.',
      )}
      {...(list.status === 'success' ? { count: connections.length } : {})}
      {...(list.status === 'success' && connections.length > 0 ? { actions: add } : {})}
    >
      <OfflineBanner />
      <p className={QUIET} data-link="website-tracking">
        {t('whatsapp.trackingLink.lead', 'Want to know which website visit a chat came from?')}{' '}
        <Link to={TRACKING_PATH} className={textLink}>
          {t('whatsapp.trackingLink.link', 'Set up website tracking')}
        </Link>
      </p>
      {tracked.map((x) => (
        <RequestLine key={x.id} tracked={x} phone={phoneOf(x.connectionId)} onSettled={settle} />
      ))}
      {failures.map((r) => (
        <FailureLine
          key={r.id}
          request={r}
          phone={phoneOf(r.connection_id)}
          onDismiss={() => dismiss(r.id)}
        />
      ))}
      {list.status === 'pending' ? (
        <LoadingState variant="card" rows={2} />
      ) : list.status === 'error' ? (
        <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : connections.length === 0 ? (
        <EmptyPlace
          icon={MessageCircle}
          iconName="MessageCircle"
          title={t('whatsapp.empty.title', 'No WhatsApp number connected yet')}
          description={t(
            'whatsapp.empty.description',
            'Connect the number your clinic uses in Gallabox with its account ID, channel ID and API keys. Until then no WhatsApp message can be sent or received.',
          )}
          action={add}
        />
      ) : (
        <>
          <ul
            aria-label={title}
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,24rem),1fr))] gap-3"
          >
            {connections.map((c) => (
              <ConnectionCard
                key={c.id}
                connection={c}
                busy={tracked.some((x) => x.connectionId === c.id)}
                onStarted={follow}
                selected={chosen?.id === c.id}
                onSelect={() => setSelectedId(c.id)}
                many={many}
              />
            ))}
          </ul>
          {chosen ? (
            <>
              <ChecklistFor
                connection={chosen}
                whenOf={whenOf}
                {...(many ? { number: chosen.display_phone } : {})}
              />
              <TemplatesFor
                connection={chosen}
                whenOf={whenOf}
                {...(many ? { number: chosen.display_phone } : {})}
              />
            </>
          ) : null}
          <LocationsSection connections={connections} />
          <ContactTimeSection />
        </>
      )}
      <ChatLeadsPanel />
      <FormSheet
        open={connecting}
        onClose={() => setConnecting(false)}
        title={t('whatsapp.connect.title', 'Connect a WhatsApp number')}
        description={t(
          'whatsapp.connect.description',
          'The keys are sent once and kept on the server. They are never shown again.',
        )}
        fields={5}
      >
        <ConnectForm onClose={() => setConnecting(false)} onStarted={follow} />
      </FormSheet>
    </SettingsPage>
  );
}

/**
 * The page of ONE session. When the client state is cleared (the session ended, a tenant switch, a logout) it is emptied
 * at once and stays empty for the rest of its life, so a polling request can never fill the next session's data in.
 */
export function Component() {
  const session = useSession();
  const ended = useRef(false);
  if (!session) ended.current = true;
  return ended.current ? null : <WhatsAppPage />;
}
