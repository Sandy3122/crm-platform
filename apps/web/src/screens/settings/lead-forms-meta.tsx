// The Meta Pages half of Settings > Integrations > Lead forms (M5-09). API: /v1/integrations/lead-ads/pages;
// `integrations.view` to read, `integrations.manage` to change. The browser has no permission source yet (nav/config.ts),
// so the buttons show for everyone and a refusal is said in words, like the WhatsApp, Unite and website-form parts.
//
// What it shows: the connected Pages with their health, the last successful check and the default Location; connect,
// replace the access token, pause and resume, change the default Location, remove. Connect, reconnect, pause, resume and
// remove are asynchronous on the server: the answer is a request, and the screen follows it (a line "waiting for Meta"
// on the Page, then the outcome) until it ends or the wait is over. A request id is kept in this component's state only:
// not in the address, not in storage. A reload loses the line; the list then shows how it ended.
// Designed states: loading, empty, error with retry, no permission, request in progress, request failed (each code in
// words, an unknown one in a general line), request still open, the four health kinds, offline (the page's banner).
// The access token is write-only and lives only in the sheet that takes it (lead-forms-meta-forms.tsx).

import { useQueryClient } from '@tanstack/react-query';
import {
  CircleAlert,
  CircleCheck,
  CirclePause,
  Clock,
  Info,
  KeyRound,
  MapPin,
  Newspaper,
  Pause,
  Play,
  Plus,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import { type ReactNode, type Ref, useCallback, useEffect, useRef, useState } from 'react';
import { LoadingState } from '@/components/patterns/states';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import {
  actOnPage,
  META_ROOT,
  type MetaPage,
  type PageRequest,
  readPage,
  useMetaPages,
  useMetaRequest,
  useMetaWrite,
} from './lead-forms-meta-data';
import { ConnectPageForm, PageLocationForm, ReconnectPageForm } from './lead-forms-meta-forms';
import {
  GIVE_UP_MS,
  type HealthKind,
  healthKind,
  needsReconnect,
  pageActions,
} from './lead-forms-meta-rules';
import {
  healthWords,
  isolate,
  removeUnconfirmedWords,
  requestDoneWords,
  requestFailedWords,
  requestPendingWords,
  requestStillWaitingWords,
} from './lead-forms-meta-words';
import { LeadLogLink } from './lead-log-link';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const PANEL = 'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';

/** A request that was queued and has not ended: kept in this component's state only. */
interface Tracked {
  requestId: string;
  kind: PageRequest['kind'];
  /** the Page it is about; null for a connect, which has no Page yet */
  pageId: string | null;
  /** the Page's name as the person saw it, for the sentence; never read from an address */
  name: string;
  sentAt: number;
}

type Outcome = { kind: 'ended'; request: PageRequest } | { kind: 'waiting' };

interface Notice {
  id: number;
  tone: 'danger' | 'warning' | 'info';
  title: string;
  body?: string;
  /** cannot be dismissed while the section is shown: it says something to write down */
  sticky?: boolean;
}

/**
 * Runs `check` once nothing is entering or leaving. A sheet or dialog that closes gives focus back to the button that
 * opened it only when its exit animation is over (the same wait as records/focus.ts), so a look taken earlier sees the
 * overlay still holding focus. Returns the cancel.
 */
function whenSettled(check: () => void): () => void {
  let tries = 0;
  let id = 0;
  const look = () => {
    const active = document.activeElement;
    const leaving =
      Boolean(active?.closest('[data-exiting], [data-entering]')) || document.querySelector('[data-exiting]');
    if (leaving && tries++ < 20) {
      id = window.setTimeout(look, 100);
      return;
    }
    check();
  };
  id = window.setTimeout(look, 60);
  return () => window.clearTimeout(id);
}

const focusIsLost = (): boolean => {
  const active = document.activeElement;
  return !active || active === document.body;
};

/* ---- health ---- */

const BADGE: Record<
  HealthKind,
  { variant: NonNullable<BadgeProps['variant']>; icon: typeof CircleCheck; name: string }
> = {
  healthy: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  not_checked: { variant: 'secondary', icon: Clock, name: 'Clock' },
  paused: { variant: 'warning', icon: CirclePause, name: 'CirclePause' },
  token_rejected: { variant: 'danger', icon: CircleAlert, name: 'CircleAlert' },
  no_lead_access: { variant: 'danger', icon: CircleAlert, name: 'CircleAlert' },
  unsubscribe_unconfirmed: { variant: 'warning', icon: CircleAlert, name: 'CircleAlert' },
  removed: { variant: 'secondary', icon: Unplug, name: 'Unplug' },
};

/** Told in words and an icon, never by colour alone. */
function HealthBadge({ kind }: { kind: HealthKind }) {
  const b = BADGE[kind];
  return (
    <Badge variant={b.variant} data-health={kind} className="gap-1.5">
      <Icon icon={b.icon} name={b.name} className="size-3.5" />
      {healthWords(kind, lower(entityLabel('inquiry', 'many'))).badge}
    </Badge>
  );
}

const TONE = {
  danger:
    'border-[color-mix(in_srgb,var(--color-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)]',
  warning:
    'border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)]',
  info: 'border-[var(--color-line)] bg-[var(--color-canvas)]',
} as const;
const TONE_ICON = {
  danger: 'text-[var(--color-danger)]',
  warning: 'text-[var(--color-warning)]',
  info: 'text-[var(--color-muted)]',
} as const;

// The same look as the banners of whatsapp.tsx (WARN, DANGER) and unite-parts.tsx (HealthBanner), which each keep a private
// copy of these classes. A shared component would touch both finished pages, so it is left for a change that does.
function Callout({
  tone,
  title,
  body,
  role,
  action,
  data,
}: {
  tone: keyof typeof TONE;
  title: string;
  body?: string | undefined;
  /** only for a message that appears after the page is shown; a banner that is part of the page has none */
  role?: 'alert';
  action?: ReactNode;
  data?: string;
}) {
  const icon = tone === 'info' ? Info : CircleAlert;
  return (
    <div
      {...(role ? { role } : {})}
      data-callout={data ?? tone}
      className={`flex items-start gap-3 rounded-[var(--radius-panel)] border p-3 ${TONE[tone]}`}
    >
      <Icon
        icon={icon}
        name={tone === 'info' ? 'Info' : 'CircleAlert'}
        className={`mt-0.5 size-5 shrink-0 ${TONE_ICON[tone]}`}
      />
      <div className="min-w-0 flex-1">
        <p className="break-words font-medium text-[var(--color-ink)]">{title}</p>
        {body ? <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">{body}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** One Page's request that has not ended: a spinner and what is being asked of Meta. It is announced by the section's live region. */
function PendingLine({ item, lineRef }: { item: Tracked; lineRef?: Ref<HTMLParagraphElement> }) {
  return (
    <p
      ref={lineRef}
      tabIndex={-1}
      data-pending={item.kind}
      className="flex items-center gap-2 rounded-[var(--radius-control)] text-[length:var(--text-sm)] text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      <Spinner decorative size="sm" />
      <span className="min-w-0 break-words">{requestPendingWords(item.kind, item.name)}</span>
    </p>
  );
}

/** Asks about one request until it ends or the wait is over, then tells the section once. It draws nothing. */
function RequestWatcher({
  item,
  onEnd,
}: {
  item: Tracked;
  onEnd: (item: Tracked, outcome: Outcome) => void;
}) {
  const query = useMetaRequest(item.requestId, item.sentAt);
  const fired = useRef(false);
  const latest = useRef(onEnd);
  latest.current = onEnd;
  const finish = useCallback(
    (outcome: Outcome) => {
      if (fired.current) return;
      fired.current = true;
      latest.current(item, outcome);
    },
    [item],
  );
  useEffect(() => {
    if (query.data && query.data.status !== 'pending') finish({ kind: 'ended', request: query.data });
    // the answer cannot be read after the retries: say it is still open rather than guess an outcome
    else if (query.isError) finish({ kind: 'waiting' });
  }, [query.data, query.isError, finish]);
  useEffect(() => {
    const left = Math.max(0, GIVE_UP_MS - (Date.now() - item.sentAt));
    const timer = setTimeout(() => finish({ kind: 'waiting' }), left);
    return () => clearTimeout(timer);
  }, [item.sentAt, finish]);
  return null;
}

/* ---- the confirm dialog of remove (pause and resume are undoable, so they do not ask: DESIGN_SYSTEM.md) ---- */

function RemoveDialog({
  page,
  hold,
  open,
  onClose,
  onQueued,
  fallbackFocus,
}: {
  page: MetaPage;
  /** why leads of this Page may be waiting: it is paused, or its token needs replacing; null when neither */
  hold: 'paused' | 'reconnect' | null;
  open: boolean;
  onClose: () => void;
  onQueued: (request: PageRequest, name: string) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const write = useMetaWrite<Record<string, never>, PageRequest>(actOnPage(page.id, 'remove'));
  const name = page.page_name;
  const values = { leads: lower(entityLabel('inquiry', 'many')), Leads: entityLabel('inquiry', 'many') };
  // A removed Page's waiting leads are never added: its token is gone, so Meta cannot be read, and processing ends them
  // as dead with `route_disconnected` (lead-attention lists them). No screen lists them yet, so none is promised.
  const warning =
    hold === 'paused'
      ? t(
          'leadForms.meta.remove.holdPaused',
          '{Leads} from this Facebook Page that are not in the CRM yet will not be added. Resume it first if you need them.',
          values,
        )
      : hold === 'reconnect'
        ? t(
            'leadForms.meta.remove.holdReconnect',
            '{Leads} from this Facebook Page that are not in the CRM yet will not be added. Reconnect it first if you need them.',
            values,
          )
        : '';
  const base = t(
    'leadForms.meta.remove.description',
    'The CRM stops reading new {leads} from this Facebook Page, asks Meta to stop sending them and deletes the saved access token. Any field mappings for this Page’s forms are kept and used again if you connect it again. {Leads} already in the CRM stay.',
    values,
  );
  return (
    <ConfirmDialog
      open={open}
      onClose={() => {
        write.reset();
        onClose();
      }}
      title={t('leadForms.meta.remove.title', 'Remove {name}?', { name: isolate(name) })}
      description={warning ? `${base} ${warning}` : base}
      confirmLabel={t('leadForms.meta.remove.confirm', 'Remove Facebook Page')}
      pendingLabel={t('leadForms.meta.remove.pending', 'Removing…')}
      destructive
      write={write}
      fallbackFocus={fallbackFocus}
      onConfirm={() =>
        void write.submit({}).then((request) => {
          if (!request) return;
          onClose();
          onQueued(request, name);
        })
      }
    />
  );
}

/* ---- one Page ---- */

function PageRow({
  page,
  pending,
  onQueued,
  fallbackFocus,
}: {
  page: MetaPage;
  pending: Tracked[];
  onQueued: (request: PageRequest, name: string, pageId: string | null) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const locations = useLocations();
  const [removing, setRemoving] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  const wasBusy = useRef(false);
  const pauseWrite = useMetaWrite<Record<string, never>, PageRequest>(actOnPage(page.id, 'pause'));
  const resumeWrite = useMetaWrite<Record<string, never>, PageRequest>(actOnPage(page.id, 'resume'));
  const [reconnecting, setReconnecting] = useState(false);
  const [locating, setLocating] = useState(false);
  const kind = healthKind(page.status, page.health, page.last_success_at);
  const can = pageActions(page.status);
  const busy = pending.length > 0;
  const name = page.page_name;
  const place = locations.placeFor(page.default_location_id);
  const location = locations.nameOf(page.default_location_id);
  const queued = (request: PageRequest, n: string) => onQueued(request, n, page.id);
  const rowError = pauseWrite.message ?? resumeWrite.message;
  /** Pause and resume are undoable, so they do not ask first: the request is sent and the row says it is waiting. */
  const act = (write: typeof pauseWrite) =>
    void write.submit({}).then((request) => {
      if (request) queued(request, name);
    });

  // The button that was pressed is disabled while the request runs, and a disabled button cannot hold focus: when the
  // sheet or dialog that sent it has finished closing, focus that fell to the page goes to the waiting line, and back to the
  // first button that can be used when the request has ended.
  useEffect(() => {
    if (busy === wasBusy.current) return;
    wasBusy.current = busy;
    return whenSettled(() => {
      const row = rowRef.current;
      const active = document.activeElement;
      const lost =
        focusIsLost() ||
        (row?.contains(active) === true && active instanceof HTMLButtonElement && active.disabled);
      if (!lost) return;
      if (busy) lineRef.current?.focus();
      else row?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    });
  }, [busy]);
  const words = healthWords(kind, lower(entityLabel('inquiry', 'many')));

  const named = (id: string, message: string) => t(id, message, { name: isolate(name) });
  return (
    <li
      ref={rowRef}
      data-page-id={page.id}
      data-health={kind}
      className="flex flex-col gap-3 border-b border-[var(--color-line)] py-4 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Newspaper} name="Newspaper" className="size-4" />
          </span>
          <div className="min-w-0">
            <h3
              data-page-name
              tabIndex={-1}
              className="min-w-0 break-words rounded-[var(--radius-control)] font-medium text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
            >
              {name}
            </h3>
            <p className={QUIET}>
              {t('leadForms.meta.page.id', 'Page ID')}{' '}
              <bdi dir="ltr" className="break-all">
                {page.page_id}
              </bdi>
            </p>
          </div>
        </div>
        <HealthBadge kind={kind} />
      </div>
      {words.title ? (
        <Callout
          tone={needsReconnect(kind) ? 'danger' : 'warning'}
          title={words.title}
          body={words.body}
          data={`health-${kind}`}
        />
      ) : null}
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
        <div className="min-w-0">
          <dt className={QUIET}>{t('leadForms.meta.fact.lastSuccess', 'Last successful check')}</dt>
          <dd
            data-fact="last-success"
            className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]"
          >
            {page.last_success_at
              ? isolate(formatDateTime(page.last_success_at, place))
              : t('leadForms.meta.fact.noSuccess', 'No successful check yet')}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className={QUIET}>{t('leadForms.meta.fact.location', 'Default Location')}</dt>
          <dd
            data-fact="location"
            className="mt-0.5 break-words text-[length:var(--text-sm)] text-[var(--color-ink)]"
          >
            {page.default_location_id === null
              ? t('leadForms.meta.fact.noLocation', 'None chosen')
              : (location ?? t('leadForms.meta.fact.unknownLocation', 'A Location you cannot see'))}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className={QUIET}>{t('leadForms.meta.fact.connected', 'Connected')}</dt>
          <dd className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {isolate(formatDateTime(page.connected_at, place))}
          </dd>
        </div>
      </dl>
      {pending.map((item, i) => (
        <PendingLine key={item.requestId} item={item} {...(i === 0 ? { lineRef } : {})} />
      ))}
      {rowError ? (
        <p role="alert" data-row-error className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {rowError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {can.location ? (
          <Button
            variant="outline"
            size="sm"
            data-action="location"
            isDisabled={busy}
            aria-label={named('leadForms.meta.page.locationFor', 'Change the default Location of {name}')}
            onPress={() => setLocating(true)}
          >
            <Icon icon={MapPin} name="MapPin" className="size-4" />
            {t('leadForms.meta.page.location', 'Default Location')}
          </Button>
        ) : null}
        {can.reconnect ? (
          <Button
            variant={needsReconnect(kind) ? 'default' : 'outline'}
            size="sm"
            data-action="reconnect"
            isDisabled={busy}
            aria-label={named('leadForms.meta.page.reconnectFor', 'Reconnect {name} with a new access token')}
            onPress={() => setReconnecting(true)}
          >
            <Icon icon={KeyRound} name="KeyRound" className="size-4" />
            {t('leadForms.meta.page.reconnect', 'Reconnect')}
          </Button>
        ) : null}
        {can.pause ? (
          <Button
            variant="outline"
            size="sm"
            data-action="pause"
            isDisabled={busy}
            isPending={pauseWrite.pending}
            aria-label={named('leadForms.meta.page.pauseFor', 'Pause {name}')}
            onPress={() => act(pauseWrite)}
          >
            <Icon icon={Pause} name="Pause" className="size-4" />
            {t('leadForms.meta.page.pause', 'Pause')}
          </Button>
        ) : null}
        {can.resume ? (
          <Button
            variant="outline"
            size="sm"
            data-action="resume"
            isDisabled={busy}
            isPending={resumeWrite.pending}
            aria-label={named('leadForms.meta.page.resumeFor', 'Resume {name}')}
            onPress={() => act(resumeWrite)}
          >
            <Icon icon={Play} name="Play" className="size-4" />
            {t('leadForms.meta.page.resume', 'Resume')}
          </Button>
        ) : null}
        {can.remove ? (
          <Button
            variant="ghost"
            size="sm"
            data-action="remove"
            isDisabled={busy}
            aria-label={named('leadForms.meta.page.removeFor', 'Remove {name}')}
            onPress={() => setRemoving(true)}
          >
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('leadForms.meta.page.remove', 'Remove')}
          </Button>
        ) : null}
      </div>
      <RemoveDialog
        page={page}
        hold={needsReconnect(kind) ? 'reconnect' : page.status === 'paused' ? 'paused' : null}
        open={removing}
        onClose={() => setRemoving(false)}
        onQueued={queued}
        // Where focus goes when it fell to the page: back on Remove while that button is still usable (a cancelled dialog
        // on a slow machine, before the library has given focus back), else the waiting line, else the section heading.
        fallbackFocus={() =>
          rowRef.current?.querySelector<HTMLElement>('[data-action="remove"]:not([disabled])') ??
          lineRef.current ??
          fallbackFocus()
        }
      />
      <FormSheet
        open={reconnecting}
        onClose={() => setReconnecting(false)}
        title={t('leadForms.meta.reconnect.title', 'Reconnect {name}', { name: isolate(name) })}
        description={t(
          'leadForms.meta.reconnect.description',
          'Paste a new access token from Meta for this Facebook Page.',
        )}
        fields={1}
      >
        <ReconnectPageForm page={page} onClose={() => setReconnecting(false)} onQueued={queued} />
      </FormSheet>
      <FormSheet
        open={locating}
        onClose={() => setLocating(false)}
        title={t('leadForms.meta.location.title', 'Default Location of {name}', { name: isolate(name) })}
        description={t(
          'leadForms.meta.location.description',
          'Choose the Location for {leads} from this Facebook Page when the form does not say.',
          { leads: lower(entityLabel('inquiry', 'many')) },
        )}
        fields={1}
      >
        <PageLocationForm page={page} onClose={() => setLocating(false)} />
      </FormSheet>
    </li>
  );
}

/* ---- the section ---- */

export function MetaSection() {
  const list = useMetaPages();
  const queryClient = useQueryClient();
  const [connecting, setConnecting] = useState(false);
  const [tracked, setTracked] = useState<Tracked[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  /** The one live region of the section: always there, empty until something is written into it, so a screen reader announces it. */
  const [live, setLive] = useState('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const nextNotice = useRef(1);
  const mounted = useRef(true);
  const pages = list.data ?? [];
  const leads = lower(entityLabel('inquiry', 'many'));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const notify = useCallback((notice: Omit<Notice, 'id'>) => {
    setNotices((all) => [...all, { ...notice, id: nextNotice.current++ }]);
  }, []);

  const track = (request: PageRequest, name: string, pageId: string | null) => {
    setTracked((all) => [
      ...all,
      { requestId: request.id, kind: request.kind, pageId, name, sentAt: Date.now() },
    ]);
    setLive(requestPendingWords(request.kind, name));
  };

  /** A request ended, or the wait is over: the list is read again and the person is told once. */
  const ended = useCallback(
    (item: Tracked, outcome: Outcome) => {
      // the section may be gone (the person left the page, the session ended): nothing is said or focused any more
      if (!mounted.current) return;
      setTracked((all) => all.filter((x) => x.requestId !== item.requestId));
      setLive('');
      const refreshed = queryClient.invalidateQueries({ queryKey: [META_ROOT] });
      if (outcome.kind === 'waiting') {
        const words = requestStillWaitingWords(item.kind, item.name);
        notify({ tone: 'info', ...words });
        setLive(`${words.title}. ${words.body}`);
        return;
      }
      const { request } = outcome;
      if (request.status === 'failed') {
        notify({
          tone: 'danger',
          ...requestFailedWords(item.kind, item.name, request.error_code, leads),
        });
        return;
      }
      if (item.kind === 'remove') {
        // the Page leaves the list: when focus was on it (or nowhere), it goes to the section's heading instead of the page
        const active = document.activeElement;
        const row = item.pageId ? document.querySelector(`[data-page-id="${item.pageId}"]`) : null;
        if (focusIsLost() || row?.contains(active)) headingRef.current?.focus();
        void (item.pageId ? readPage(item.pageId) : Promise.resolve(null)).then((page) => {
          if (!mounted.current) return;
          if (page?.status === 'unsubscribe_unconfirmed') {
            // the list never shows such a Page, so this notice is the only place it is said: it stays until the page is left
            notify({ tone: 'warning', sticky: true, ...removeUnconfirmedWords(item.name) });
          } else {
            toast(requestDoneWords('remove', item.name));
          }
        });
        return;
      }
      if (item.kind === 'connect' && request.connection_id) {
        // the button that opened the connect sheet may be gone by now (the empty state's button): if focus fell to the page,
        // it goes to the new Page's name once the list shows it, or else to the section's heading
        const id = request.connection_id;
        void refreshed.then(() =>
          whenSettled(() => {
            if (!mounted.current || !focusIsLost()) return;
            const added = document.querySelector<HTMLElement>(`[data-page-id="${id}"] [data-page-name]`);
            (added ?? headingRef.current)?.focus();
          }),
        );
      }
      toast(requestDoneWords(item.kind, item.name));
    },
    [queryClient, notify, leads],
  );

  const connectPending = tracked.filter((x) => x.pageId === null);
  const connectButton = (
    <Button data-action="connect" onPress={() => setConnecting(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('leadForms.meta.connect', 'Connect a Facebook Page')}
    </Button>
  );
  const state =
    list.status === 'pending'
      ? 'loading'
      : list.status === 'error'
        ? 'error'
        : pages.length === 0
          ? 'empty'
          : 'list';

  return (
    <section
      aria-labelledby="meta-h"
      data-section="meta"
      data-meta-state={state}
      className={`flex flex-col gap-3 ${PANEL}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2
            id="meta-h"
            ref={headingRef}
            tabIndex={-1}
            className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            {t('leadForms.meta.title', 'Meta Pages')}
          </h2>
          {list.status === 'success' && pages.length > 0 ? (
            <Badge variant="secondary">{num(pages.length)}</Badge>
          ) : null}
        </div>
        {list.status === 'success' && pages.length > 0 ? connectButton : null}
      </div>
      <p className={QUIET}>
        {t(
          'leadForms.meta.description',
          'Connect the Facebook Pages that run your ads. {Leads} from their forms are added to the CRM.',
          { Leads: entityLabel('inquiry', 'many') },
        )}
      </p>
      <p className={QUIET}>
        <LeadLogLink filter={{ sourceKind: 'meta_lead_ad' }} />
      </p>
      <div role="status" data-live className="sr-only">
        {live}
      </div>
      {notices.map((n) => (
        <Callout
          key={n.id}
          tone={n.tone}
          title={n.title}
          body={n.body}
          // an info notice is said through the live region above; the others announce themselves
          {...(n.tone === 'info' ? {} : { role: 'alert' as const })}
          data={`notice-${n.tone}`}
          action={
            n.sticky ? undefined : (
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('leadForms.meta.notice.dismiss', 'Dismiss this message')}
                onPress={() => setNotices((all) => all.filter((x) => x.id !== n.id))}
              >
                <Icon icon={X} name="X" className="size-4" />
              </Button>
            )
          }
        />
      ))}
      {connectPending.map((item) => (
        <PendingLine key={item.requestId} item={item} />
      ))}
      {list.status === 'pending' ? (
        <LoadingState variant="card" rows={2} />
      ) : list.status === 'error' ? (
        <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : pages.length === 0 ? (
        <EmptyPlace
          icon={Newspaper}
          iconName="Newspaper"
          title={t('leadForms.meta.empty.title', 'No Facebook Page connected')}
          description={t(
            'leadForms.meta.empty.description',
            'Connect a Facebook Page to add {leads} from its ads to the CRM. You need the Page ID and an access token from Meta.',
            { leads },
          )}
          action={connectButton}
        />
      ) : (
        <ul aria-labelledby="meta-h" className="flex flex-col">
          {pages.map((p) => (
            <PageRow
              key={p.id}
              page={p}
              pending={tracked.filter((x) => x.pageId === p.id)}
              onQueued={track}
              fallbackFocus={() => headingRef.current}
            />
          ))}
        </ul>
      )}
      {tracked.map((item) => (
        <RequestWatcher key={item.requestId} item={item} onEnd={ended} />
      ))}
      <FormSheet
        open={connecting}
        onClose={() => setConnecting(false)}
        title={t('leadForms.meta.connect.title', 'Connect a Facebook Page')}
        description={t(
          'leadForms.meta.connect.description',
          'The CRM checks with Meta that the token can read this Facebook Page’s {leads}, then starts reading them.',
          { leads },
        )}
        fields={4}
      >
        <ConnectPageForm
          onClose={() => setConnecting(false)}
          onQueued={(request, name) => track(request, name, null)}
        />
      </FormSheet>
    </section>
  );
}
