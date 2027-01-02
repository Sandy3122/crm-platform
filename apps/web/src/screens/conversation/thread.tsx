// The thread pane of the inbox (M4-09): who, the 24-hour window, the messages (oldest on top), the composer, assignment,
// resolve and reopen, the held-thread banner and the way into quick booking. Nothing here puts a name, a number or message
// text in an address, a title or browser storage; the draft is React state of this component and goes with it.
//
// Writes (reply, assign, unassign, resolve, reopen) are sent here and not through useWrite: a refusal of the send path comes
// as `bad_request` with `errors[0].code`, which must be said in words (words.ts), and an assign or resolve carries the live
// ETag of the thread at the moment of the press, so the next try after a 412 sends the new one.
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  CalendarPlus,
  type Clock,
  Ellipsis,
  Lock,
  PanelRight,
  UserRoundSearch,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '@/api/client';
import { ApiError, apiErrorFrom, problemMessage } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { ErrorState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { entityLabel, msg } from '@/nav/labels';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { returningOf, WebsiteMatchLine } from '@/records/website-match';
import { createKeyKeeper, isUnknownOutcome } from '@/records/write-rules';
import { nowMs } from '../calendar/clock';
import { bookTitle } from '../lead/book-words';
import { SummariseButton, SummaryPanel, useAiRefused, useSummary } from './ai-tools';
import { Composer } from './composer';
import { customerPanelTitle } from './customer-panel';
import {
  isRefused,
  type Message,
  type ThreadRead,
  threadKey,
  useAssignable,
  useMessages,
  useThread,
} from './data';
import { unknownSender } from './list';
import { MessageMedia } from './media';
import { withoutSiteId } from './message-body';
import { NoteItem } from './note-parts';
import { notReady, readMentions, useNotes } from './notes-data';
import { mergeTimeline } from './notes-rules';
import { SendsFromLine } from './sending-number';
import { ChatChips, ChatNotice, useChatInbox } from './thread-inbox';
import { WindowChip } from './window-chip';
import {
  deliveryWords,
  detachedWords,
  failedNextWords,
  failureWords,
  isStale,
  newMessagesWords,
  patientWord,
  refusalCode,
  refusalWords,
  staleWords,
} from './words';

// the overlays share one chunk (overlays.ts), loaded when the first of them is opened, never with the page
const TemplateDialog = lazy(() => import('./overlays').then((m) => ({ default: m.TemplateDialog })));
const PickPatientDialog = lazy(() => import('./overlays').then((m) => ({ default: m.PickPatientDialog })));
const BookVisit = lazy(() => import('./overlays').then((m) => ({ default: m.BookVisit })));
const SentTwiceDialog = lazy(() => import('./overlays').then((m) => ({ default: m.SentTwiceDialog })));
const LinkLeadDialog = lazy(() => import('./overlays').then((m) => ({ default: m.LinkLeadDialog })));

const FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

type Act = 'assign' | 'unassign' | 'resolve' | 'reopen';

/** A status line in the look of the page's banners (the shared Banner is not exported: it is in the first load). */
function StatusLine({
  tone,
  state,
  icon,
  iconName,
  children,
}: {
  tone: 'success' | 'warning';
  state: string;
  icon: typeof Clock;
  iconName: string;
  children: React.ReactNode;
}) {
  const border = tone === 'success' ? 'border-[var(--color-success)]' : 'border-[var(--color-warning)]';
  const tint =
    tone === 'success'
      ? 'bg-[color-mix(in_srgb,var(--color-success)_10%,var(--color-surface))]'
      : 'bg-[color-mix(in_srgb,var(--color-warning)_10%,var(--color-surface))]';
  const iconTone = tone === 'success' ? 'text-[var(--color-success)]' : 'text-[var(--color-warning)]';
  return (
    <div
      // not a live region: a ticking or standing line is read when the person reaches it; changes are announced once
      // through the thread's own polite line (data-announce)
      data-state={state}
      className={cn(
        'flex items-start gap-3 border-b px-4 py-2 text-[length:var(--text-sm)] text-[color:var(--color-ink)]',
        border,
        tint,
      )}
    >
      <Icon icon={icon} name={iconName} className={cn('mt-0.5 size-4 shrink-0', iconTone)} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/**
 * True while the 24-hour window is open. The server's answer is the start; once `expiresAt` passes here it is closed at
 * once (never "open, 0 min left"), and the next read of the thread agrees.
 */
function useWindowOpen(open: boolean, expiresAt: string | null | undefined): boolean {
  const expiry = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const [expired, setExpired] = useState(() => open && !Number.isNaN(expiry) && expiry <= nowMs());
  useEffect(() => {
    if (!open || Number.isNaN(expiry)) {
      setExpired(false);
      return;
    }
    const wait = expiry - nowMs();
    if (wait <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    // setTimeout cannot wait longer than 2^31 ms; the window is far shorter, the cap only guards a bad value
    const id = window.setTimeout(() => setExpired(true), Math.min(wait, 2 ** 31 - 1));
    return () => window.clearTimeout(id);
  }, [open, expiry]);
  return open && !expired;
}

/** The closed window as a banner above the messages (the open window is the chip beside the name: window-chip.tsx). */
function WindowLine({ open }: { open: boolean }) {
  if (open) return null;
  return (
    <StatusLine tone="warning" state="window-closed" icon={Lock} iconName="Lock">
      <p>{t('inbox.window.closed', 'Reply window closed. Only a template can be sent.')}</p>
      <p className="text-[color:var(--color-muted)]">
        {t('inbox.window.closed.how', 'Use "Send a template" under the message box.')}
      </p>
    </StatusLine>
  );
}

function MessageItem({
  message,
  place,
  siteId,
}: {
  message: Message;
  place: ReturnType<ReturnType<typeof useLocations>['placeFor']>;
  /** the website's visitor id the chat matched: hidden at the start of a body (M15-IB) */
  siteId?: string | null;
}) {
  const out = message.direction === 'outbound';
  const delivery = out ? deliveryWords(message.delivery_status) : null;
  return (
    <li
      className={cn(
        'flex max-w-[85%] flex-col gap-1 rounded-[var(--radius-panel)] border px-3 py-2',
        out
          ? 'self-end border-[color-mix(in_srgb,var(--color-accent)_30%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_8%,var(--color-surface))]'
          : 'self-start border-[var(--color-line)] bg-[var(--color-canvas)]',
      )}
    >
      <p className="flex flex-wrap items-baseline gap-x-2 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
        <span className="font-medium">
          {out
            ? t('inbox.message.fromUs', 'From us')
            : t('inbox.message.fromPatient', 'From the {patient}', { patient: patientWord() })}
        </span>
        {message.sent_by_ai ? (
          <Badge variant="outline" className="bg-[var(--color-surface)]" data-part="sent-by-ai">
            {t('ai.sentBy', 'Sent by AI')}
          </Badge>
        ) : null}
        <time dateTime={message.sent_at}>{formatDateTime(message.sent_at, place)}</time>
      </p>
      <MessageMedia message={message} />
      {typeof message.body === 'string' && message.body !== '' ? (
        <p className="whitespace-pre-wrap break-words text-[length:var(--text-base)] text-[color:var(--color-ink)]">
          {out ? message.body : withoutSiteId(message.body, siteId)}
        </p>
      ) : null}
      {delivery ? (
        <p
          className={cn(
            'text-[length:var(--text-xs)]',
            message.delivery_status === 'failed'
              ? 'text-[color:var(--color-danger)]'
              : 'text-[color:var(--color-muted)]',
          )}
        >
          {delivery}
          {message.delivery_status === 'failed'
            ? ` ${[failureWords(message.delivery_error, message.delivery_failure_code), failedNextWords()].filter(Boolean).join(' ')}`
            : null}
        </p>
      ) : null}
    </li>
  );
}

function Messages({
  id,
  place,
  first,
  onNew,
  siteId,
  notes,
  me,
  people,
  onNoteGone,
}: {
  siteId?: string | null;
  /** the chat's internal notes, shown in the thread by time (M15-IX group B) */
  notes: ReturnType<typeof useNotes>;
  me: string | null;
  people: { id: string; name: string }[];
  onNoteGone: () => void;
  /** told once with the number of messages from the person that arrived after the ones already shown */
  onNew: (count: number) => void;
  id: string;
  place: ReturnType<ReturnType<typeof useLocations>['placeFor']>;
  /** shown above the messages inside the scrolling box, so a phone keeps its room for the thread */
  first?: React.ReactNode;
}) {
  const messages = useMessages(id);
  const scroller = useRef<HTMLDivElement>(null);
  const newest = messages.rows.at(-1)?.id ?? null;
  // messages and notes in one list by time; a note older than the messages shown waits for them (notes-rules.ts)
  const lines = mergeTimeline(
    messages.rows.map((m) => ({ at: m.sent_at, item: m })),
    notes.rows.map((n) => ({ at: n.created_at, item: n })),
    messages.hasNextPage,
  );
  const lastLine = lines.at(-1)?.item.id ?? null;
  const nameOf = (membershipId: string) => people.find((x) => x.id === membershipId)?.name ?? null;
  // new messages are counted against the newest one already shown; the first read and paging back count nothing
  const shown = useRef<string | null>(null);
  const told = useRef(onNew);
  told.current = onNew;
  useEffect(() => {
    if (messages.isPending || messages.isError) return;
    const before = shown.current;
    shown.current = newest;
    if (before === null || before === newest) return;
    const at = messages.rows.findIndex((m) => m.id === before);
    if (at < 0) return;
    const fresh = messages.rows.slice(at + 1).filter((m) => m.direction === 'inbound').length;
    if (fresh > 0) told.current(fresh);
  }, [newest, messages.isPending, messages.isError, messages.rows]);
  // the newest message is in view when the thread opens and when one arrives; paging back leaves the view where it is
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new newest message scrolls
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLine]);
  // and once when everything is there: notes often arrive before the messages, and then the newest line (a note) did not change
  // when the messages came in, so the view would have stayed at the top
  const ready = !messages.isPending && !notes.isPending;
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || scrolledFor.current === id) return;
    scrolledFor.current = id;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ready, id]);
  let body: React.ReactNode;
  if (messages.isPending) {
    body = (
      <div aria-hidden="true" className="flex flex-col gap-3 p-4">
        <Skeleton className="h-12 w-2/3" />
        <Skeleton className="h-12 w-1/2 self-end" />
        <Skeleton className="h-12 w-3/5" />
      </div>
    );
  } else if (messages.isError) {
    body = (
      <ErrorState
        title={t('inbox.messages.error', 'Messages could not be loaded.')}
        description={messages.error instanceof ApiError ? problemMessage(messages.error) : undefined}
        onRetry={() => void messages.refetch()}
        className="m-4"
      />
    );
  } else {
    body = (
      <div className="flex flex-col gap-3 p-4">
        {messages.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            className="self-center"
            isDisabled={messages.isFetchingNextPage}
            onPress={() => void messages.fetchNextPage()}
          >
            {t('inbox.messages.earlier', 'Load earlier messages')}
          </Button>
        ) : null}
        {notes.isError && !notReady(notes.error) ? (
          <p
            role="alert"
            className="flex flex-wrap items-center justify-center gap-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
          >
            {t('inbox.notes.error', 'Notes could not be loaded.')}
            <Button size="sm" variant="outline" onPress={() => void notes.refetch()}>
              {t('inbox.notes.retry', 'Try again')}
            </Button>
          </p>
        ) : null}
        {lines.length === 0 ? (
          <p className="text-center text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('inbox.messages.none', 'No messages on this conversation yet.')}
          </p>
        ) : (
          <ul aria-label={t('inbox.messages', 'Messages')} className="flex flex-col gap-3">
            {lines.map((line) =>
              line.kind === 'message' ? (
                <MessageItem key={line.item.id} message={line.item} place={place} siteId={siteId} />
              ) : (
                <NoteItem
                  key={line.item.id}
                  note={line.item}
                  conversationId={id}
                  place={place}
                  author={nameOf(line.item.author_membership_id)}
                  mine={me !== null && line.item.author_membership_id === me}
                  mentioned={line.item.mention_ids.flatMap((m) => nameOf(m) ?? [])}
                  onGone={onNoteGone}
                />
              ),
            )}
          </ul>
        )}
      </div>
    );
  }
  return (
    <section
      ref={scroller}
      // a scrolling box is reachable and scrollable from the keyboard
      aria-label={t('inbox.history', 'Message history')}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must take focus so the keyboard can scroll it
      tabIndex={0}
      className={cn('min-h-0 flex-1 overflow-y-auto', FOCUS)}
    >
      {first}
      {body}
    </section>
  );
}

export interface ThreadProps {
  id: string;
  /** the name of the row that was chosen (the thread read does not carry it); null when the API sent none */
  name: string | null;
  me: string | null;
  onBack: () => void;
  /** the customer panel beside the thread (screen.tsx): shown or not, and the press that shows or hides it */
  customer?: { open: boolean; controls: string | undefined; onToggle: () => void };
}

export function Thread({ id, name, me, onBack, customer }: ThreadProps) {
  const queryClient = useQueryClient();
  const read = useThread(id);
  // who the thread can be given to: the people and teams who may see its Location (conversations.manage reads it)
  const assignable = useAssignable(id);
  const { members, available: membersAvailable } = assignable;
  // the pin, the team share and the chat tags (the "…" menu and the chips under the name line)
  const inbox = useChatInbox(read.data?.record ?? null);
  const locations = useLocations();
  const heading = useRef<HTMLHeadingElement>(null);
  // M15-IX group C: the AI summary of this chat (its text lives in this state only)
  const summary = useSummary(id);
  const [aiRefused] = useAiRefused();
  const summariseButton = useRef<HTMLButtonElement>(null);
  const hintId = useId();
  // the chat's internal notes (M15-IX group B): in the thread by time; a 503 means "not available yet" (a calm state)
  const notes = useNotes(id);
  const notesOff = notes.isError && notReady(notes.error);
  const marked = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const [templates, setTemplates] = useState<{ reason: string | null } | null>(null);
  const [picking, setPicking] = useState(false);
  // the name of the person just picked for a held thread, until a list that has it is read
  const [pickedName, setPickedName] = useState<string | null>(null);
  const [booking, setBooking] = useState(false);
  // "Sent twice": the report that a standard message reached this patient more than once (M6-18)
  const [sentTwice, setSentTwice] = useState(false);
  // "Link to a lead" (M16-06c): the customer's open leads, one of them linked to this conversation
  const [linking, setLinking] = useState(false);
  const sendLock = useRef(false);
  const actLock = useRef(false);
  const replyKeys = useRef(createKeyKeeper());
  const actKeys = useRef(createKeyKeeper());
  const noticeRef = useRef<HTMLDivElement>(null);
  const assignedLine = useRef<HTMLParagraphElement>(null);
  const reasonId = useId();
  // what a screen reader is told when something changes by itself or by a press; one polite line for the whole thread
  const [announced, setAnnounced] = useState({ text: '', n: 0 });
  // the same words twice are announced twice: the text sits in an element that is new each time (keyed by `n`)
  const setAnnouncement = useCallback((text: string) => setAnnounced((a) => ({ text, n: a.n + 1 })), []);
  // after a press the button that was pressed may be gone or disabled: focus moves to the line that shows the result
  const [focusAfter, setFocusAfter] = useState<{ to: 'assigned' | 'heading'; n: number } | null>(null);
  const windowOpen = useWindowOpen(
    read.data?.record.window_open === true,
    read.data?.record.window_expires_at,
  );
  const wasOpen = useRef<boolean | null>(null);

  // on a phone the list goes away when a thread is opened: focus follows to the thread's heading
  useEffect(() => {
    if (!window.matchMedia('(min-width: 48rem)').matches) heading.current?.focus();
  }, []);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);
  // announced on the change only (open to closed), never on the ticking of the time left
  useEffect(() => {
    if (read.data === undefined) return;
    if (wasOpen.current === true && !windowOpen)
      setAnnouncement(t('inbox.window.closedNow', 'The reply window has closed.'));
    wasOpen.current = windowOpen;
  }, [windowOpen, read.data, setAnnouncement]);
  useEffect(() => {
    if (!focusAfter) return;
    (focusAfter.to === 'assigned' ? assignedLine.current : heading.current)?.focus();
  }, [focusAfter]);

  const reread = () => queryClient.invalidateQueries({ queryKey: ['conversations'] });

  // opening a chat that holds notes naming you marks them read (once per chat); the Mentions folder and its count follow
  const unread = notes.rows.some((n) => n.mention_unread === true);
  useEffect(() => {
    if (!unread || marked.current === id) return;
    marked.current = id;
    readMentions(id)
      .then(() => queryClient.invalidateQueries({ queryKey: ['conversations'] }))
      // not marked (a refusal or no network): the chat keeps its unread mark, and the next open tries again
      .catch(() => {});
  }, [unread, id, queryClient]);

  /** Sends one reply (text or template). Resolves with null when it was accepted, else the refusal. */
  const reply = async (
    body:
      | { text?: string; attachment_id?: string }
      | {
          template_name: string;
          language: string;
          body_values: Record<string, string>;
          attachment_id?: string;
          button_values?: { index: number; text: string }[];
        },
  ) => {
    if (sendLock.current) return { error: null, skipped: true } as const;
    sendLock.current = true;
    setSending(true);
    try {
      const key = replyKeys.current.begin(body);
      const result = await api().POST('/v1/conversations/{id}/reply', {
        params: { path: { id }, header: { 'Idempotency-Key': key } },
        body,
      });
      if (result.response.ok) {
        replyKeys.current.settle('known');
        await reread();
        return { error: null, skipped: false } as const;
      }
      const error = await apiErrorFrom(result.response, result.error);
      replyKeys.current.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
      return { error, skipped: false } as const;
    } catch (error) {
      replyKeys.current.settle('unknown');
      return { error, skipped: false } as const;
    } finally {
      sendLock.current = false;
      setSending(false);
    }
  };

  const detached = read.data?.record.identity_state === 'detached';

  /** Sends a text or a photo or file (the composer clears itself on true); a refusal is worded here and the draft stays. */
  const sendBody = async (body: { text?: string; attachment_id?: string }): Promise<boolean> => {
    if (sendLock.current) return false;
    setNotice(null);
    const out = await reply(body);
    if (out.skipped) return false;
    if (!out.error) return true;
    // the server says the window is closed (the clock here may differ): the way out is a template, and the text stays
    if (refusalCode(out.error) === 'outside_window') {
      setTemplates({ reason: refusalWords(out.error) });
      return false;
    }
    setNotice(refusalWords(out.error, { detached }));
    return false;
  };

  const act = async (kind: Act, membershipId?: string, teamId?: string) => {
    if (actLock.current) return;
    actLock.current = true;
    setActing(true);
    setNotice(null);
    try {
      // the live version, read when the button is pressed: after a 412 the page has read the thread again
      const etag = queryClient.getQueryData<ThreadRead>(threadKey(id))?.etag ?? null;
      if (!etag) {
        await queryClient.refetchQueries({ queryKey: threadKey(id), exact: true });
        setNotice(staleWords());
        return;
      }
      const body = { kind, membershipId: membershipId ?? null, teamId: teamId ?? null };
      const key = actKeys.current.begin(body);
      const header = { 'If-Match': etag, 'Idempotency-Key': key };
      const path = { id };
      let result: { response: Response; error?: unknown };
      if (kind === 'assign')
        result = await api().POST('/v1/conversations/{id}/assign', {
          params: { path, header },
          // M15-IX: a team alone shares the chat with the team (nobody in it yet); a person alone assigns the person
          body: teamId ? { team_id: teamId } : { membership_id: membershipId ?? '' },
        });
      else if (kind === 'unassign')
        result = await api().POST('/v1/conversations/{id}/unassign', { params: { path, header } });
      else if (kind === 'resolve')
        result = await api().POST('/v1/conversations/{id}/resolve', { params: { path, header } });
      else result = await api().POST('/v1/conversations/{id}/reopen', { params: { path, header } });
      if (result.response.ok) {
        actKeys.current.settle('known');
        await reread();
        if (kind === 'assign' && teamId)
          setAnnouncement(t('inbox.announce.assignedTeam', 'Conversation shared with the team'));
        else if (kind === 'assign')
          setAnnouncement(
            membershipId === me
              ? t('inbox.announce.assignedMe', 'Conversation assigned to you')
              : t('inbox.announce.assigned', 'Conversation assigned to {who}', {
                  who:
                    members.find((m) => m.id === membershipId)?.name ??
                    t('inbox.assigned.colleague', 'a colleague'),
                }),
          );
        else if (kind === 'unassign')
          setAnnouncement(t('inbox.announce.unassigned', 'Conversation unassigned'));
        else if (kind === 'resolve') setAnnouncement(t('inbox.announce.resolved', 'Conversation resolved'));
        else setAnnouncement(t('inbox.announce.reopened', 'Conversation reopened'));
        setFocusAfter((f) => ({
          to: kind === 'assign' || kind === 'unassign' ? 'assigned' : 'heading',
          n: (f?.n ?? 0) + 1,
        }));
        return;
      }
      const error = await apiErrorFrom(result.response, result.error);
      actKeys.current.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
      if (isStale(error)) {
        await queryClient.refetchQueries({ queryKey: threadKey(id), exact: true });
        setNotice(staleWords());
      } else setNotice(refusalWords(error));
    } catch (error) {
      actKeys.current.settle('unknown');
      setNotice(refusalWords(error));
    } finally {
      actLock.current = false;
      setActing(false);
    }
  };

  if (read.isPending) {
    return (
      <div aria-hidden="true" className="flex flex-col gap-4 p-4">
        <Skeleton className="h-7 w-1/3" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  if (read.isError) {
    return (
      <div className="flex flex-col gap-3 p-4">
        <Button variant="ghost" size="sm" className="self-start md:hidden" onPress={onBack}>
          <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4" />
          {t('inbox.back', 'Back to conversations')}
        </Button>
        {isRefused(read.error) ? (
          <p className="p-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('inbox.thread.refused', 'You cannot open this conversation, or it is not there any more.')}
          </p>
        ) : (
          <ErrorState
            title={t('inbox.thread.error', 'This conversation could not be loaded.')}
            description={read.error instanceof ApiError ? problemMessage(read.error) : undefined}
            onRetry={() => void read.refetch()}
          />
        )}
      </div>
    );
  }

  const thread = read.data.record;
  const place = locations.placeFor(thread.location_id);
  const held = thread.identity_state === 'held_for_staff';
  const assignee = thread.assignee_membership_id ?? null;
  const closed = thread.status === 'closed';
  const canBook = !held && !detached && thread.contact_id !== null;
  const canSend = windowOpen && !detached;
  const assignedToMe = me !== null && assignee === me;
  const assignedWord = assignedToMe
    ? t('inbox.assigned.me', 'Assigned to you')
    : assignee
      ? t('inbox.assigned.other', 'Assigned to {who}', {
          who: members.find((m) => m.id === assignee)?.name ?? t('inbox.assigned.colleague', 'a colleague'),
        })
      : thread.assignee_team_id
        ? t('inbox.assigned.team', 'Waiting in a team')
        : t('inbox.assigned.nobody', 'Not assigned');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-col gap-2 border-b border-[var(--color-line)] px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Button variant="ghost" size="sm" className="md:hidden" onPress={onBack}>
            <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4" />
            {t('inbox.back', 'Back to conversations')}
          </Button>
          <h2
            ref={heading}
            tabIndex={-1}
            className={cn(
              'min-w-0 truncate text-[length:var(--text-lg)] font-semibold text-[color:var(--color-ink)]',
              FOCUS,
            )}
          >
            {name || pickedName || unknownSender()}
          </h2>
          <WindowChip open={windowOpen} expiresAt={thread.window_expires_at} />
          {thread.opted_out ? (
            <Badge variant="warning">{t('inbox.badge.optedOut', 'Opted out of marketing')}</Badge>
          ) : null}
          {closed ? <Badge variant="secondary">{t('inbox.badge.resolved', 'Resolved')}</Badge> : null}
          {customer ? (
            <Button
              size="icon"
              variant="ghost"
              data-action="customer-panel"
              aria-label={customerPanelTitle()}
              aria-expanded={customer.open}
              aria-controls={customer.controls}
              className="ms-auto size-8"
              onPress={customer.onToggle}
            >
              <Icon icon={PanelRight} name="PanelRight" className="size-4 rtl:-scale-x-100" />
            </Button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p
            ref={assignedLine}
            tabIndex={-1}
            className={cn('text-[length:var(--text-sm)] text-[color:var(--color-muted)]', FOCUS)}
          >
            {assignedWord}
          </p>
          <ChatChips inbox={inbox} />
        </div>
        <WebsiteMatchLine match={thread.website_match} returning={returningOf(thread)} />
        <div className="flex flex-wrap items-center gap-2">
          {me !== null && !assignedToMe ? (
            <Button size="sm" variant="outline" isDisabled={acting} onPress={() => void act('assign', me)}>
              {t('inbox.assignMe', 'Assign to me')}
            </Button>
          ) : null}
          {membersAvailable ? (
            <DropdownMenu>
              <Button size="sm" variant="outline" isDisabled={acting}>
                {t('inbox.assignTo', 'Assign to…')}
              </Button>
              <DropdownMenuContent
                aria-label={t('inbox.assignTo.menu', 'People')}
                placement="bottom start"
                onAction={(key) => void act('assign', String(key))}
              >
                {members.map((m) => (
                  <DropdownMenuItem key={m.id} id={m.id} textValue={m.name}>
                    {m.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {assignee || thread.assignee_team_id ? (
            <Button size="sm" variant="outline" isDisabled={acting} onPress={() => void act('unassign')}>
              {t('inbox.unassign', 'Unassign')}
            </Button>
          ) : null}
          {closed ? (
            <Button size="sm" variant="outline" isDisabled={acting} onPress={() => void act('reopen')}>
              {t('inbox.reopen', 'Reopen')}
            </Button>
          ) : (
            <Button size="sm" variant="outline" isDisabled={acting} onPress={() => void act('resolve')}>
              {t('inbox.resolve', 'Resolve')}
            </Button>
          )}
          <SummariseButton
            buttonRef={summariseButton}
            loading={summary.state.kind === 'loading'}
            disabled={aiRefused !== null}
            onPress={() => void summary.ask()}
          />
          <Button
            size="sm"
            variant="outline"
            data-action="book-visit"
            isDisabled={!canBook}
            aria-describedby={canBook ? undefined : hintId}
            onPress={() => setBooking(true)}
          >
            <Icon icon={CalendarPlus} name="CalendarPlus" className="size-4" />
            {bookTitle()}
          </Button>
          <DropdownMenu>
            <Button
              size="sm"
              variant="outline"
              data-action="more"
              aria-label={t('inbox.more', 'More actions')}
            >
              <Icon icon={Ellipsis} name="Ellipsis" className="size-4" />
            </Button>
            <DropdownMenuContent
              aria-label={t('inbox.more.menu', 'More actions')}
              placement="bottom end"
              onAction={(key) => {
                if (key === 'pin') inbox.togglePin();
                if (key === 'sent-twice') setSentTwice(true);
                if (key === 'link-lead') setLinking(true);
              }}
            >
              {inbox.canPin ? (
                <DropdownMenuItem id="pin" data-action="pin" isDisabled={inbox.busy}>
                  {inbox.pinned ? t('inbox.unpin', 'Unpin') : t('inbox.pin', 'Pin for me')}
                </DropdownMenuItem>
              ) : null}
              {assignable.teams.length > 0 ? (
                <DropdownMenuSub>
                  <DropdownMenuItem
                    id="assign-team"
                    data-action="assign-team"
                    isDisabled={acting || inbox.busy}
                  >
                    {t('inbox.assignTeam', 'Share with a team…')}
                  </DropdownMenuItem>
                  <DropdownMenuContent
                    aria-label={t('inbox.assignTeam.menu', 'Teams')}
                    onAction={(key) => void act('assign', undefined, String(key))}
                  >
                    {assignable.teams.map((x) => (
                      <DropdownMenuItem key={x.id} id={x.id} textValue={x.name}>
                        {x.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenuSub>
              ) : null}
              {inbox.addable.length > 0 ? (
                <DropdownMenuSub>
                  <DropdownMenuItem id="add-tag" data-action="add-tag" isDisabled={inbox.busy}>
                    {t('inbox.addTag', 'Add chat tag')}
                  </DropdownMenuItem>
                  <DropdownMenuContent
                    aria-label={t('inbox.addTag.menu', 'Chat tags')}
                    onAction={(key) => inbox.addTag(String(key))}
                  >
                    {inbox.addable.map((tag) => (
                      <DropdownMenuItem key={tag.id} id={tag.id} textValue={tag.label}>
                        {tag.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenuSub>
              ) : null}
              {inbox.canPin || assignable.teams.length > 0 || inbox.addable.length > 0 ? (
                <DropdownMenuSeparator />
              ) : null}
              {canBook ? (
                <DropdownMenuItem id="link-lead" data-action="link-lead">
                  {thread.inquiry_id
                    ? t('inbox.link.change', 'Change the linked {lead}', {
                        lead: lower(entityLabel('inquiry', 'one')),
                      })
                    : t('inbox.link.open', 'Link to a {lead}', {
                        lead: lower(entityLabel('inquiry', 'one')),
                      })}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem id="sent-twice" data-action="sent-twice">
                {t('inbox.sentTwice.open', 'Report a message sent twice')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <ChatNotice inbox={inbox} />
        {canBook ? null : (
          <p id={hintId} className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
            {detached
              ? t('inbox.bookVisit.detached', 'Not available: this conversation has no {patient}', {
                  patient: patientWord(),
                })
              : t('inbox.bookVisit.hint', 'Pick the {patient} first', { patient: patientWord() })}
          </p>
        )}
      </header>

      <SummaryPanel
        state={summary.state}
        onAnnounce={setAnnouncement}
        onAgain={() => void summary.ask()}
        onDismiss={() => {
          summary.dismiss();
          queueMicrotask(() => summariseButton.current?.focus());
        }}
      />

      {notice ? (
        <div className="px-4 pt-3">
          <FormErrorSummary ref={noticeRef} message={notice} />
        </div>
      ) : null}

      <WindowLine open={windowOpen} />
      <SendsFromLine locationId={thread.location_id} channel={thread.channel} />
      <p data-announce role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        <span key={announced.n}>{announced.text}</span>
      </p>

      {held ? (
        <StatusLine tone="warning" state="held" icon={UserRoundSearch} iconName="UserRoundSearch">
          <p>
            {t(
              'inbox.held',
              'This number is shared, or the sender has no phone number. Pick the {patient} to link this conversation.',
              { patient: patientWord() },
            )}
          </p>
          <Button size="sm" className="mt-2" data-action="pick-patient" onPress={() => setPicking(true)}>
            {t('inbox.pickPatient', 'Pick the {patient}', { patient: patientWord() })}
          </Button>
        </StatusLine>
      ) : null}

      {detached ? (
        <StatusLine tone="warning" state="detached" icon={UserRoundSearch} iconName="UserRoundSearch">
          <p>{detachedWords()}</p>
        </StatusLine>
      ) : null}

      <Messages
        id={id}
        place={place}
        siteId={thread.website_match?.site_visitor_id}
        onNew={(count) => setAnnouncement(newMessagesWords(count))}
        notes={notes}
        me={me}
        people={members}
        onNoteGone={() => setFocusAfter((f) => ({ to: 'heading', n: (f?.n ?? 0) + 1 }))}
        first={thread.referral_headline ? <FirstContact headline={thread.referral_headline} /> : null}
      />

      <Composer
        id={id}
        locationId={thread.location_id}
        windowOpen={windowOpen}
        canSend={canSend}
        detached={detached}
        people={members}
        me={me}
        peopleFailed={assignable.failed}
        notesOff={notesOff}
        sending={sending}
        send={sendBody}
        onTemplate={() => setTemplates({ reason: null })}
        templateDisabled={detached}
        onNotice={setNotice}
        onAnnounce={setAnnouncement}
        reasonId={reasonId}
      />

      {templates ? (
        <Suspense fallback={null}>
          <TemplateDialog
            id={id}
            reason={templates.reason}
            optedOut={thread.opted_out === true}
            detached={detached}
            contactId={thread.contact_id}
            locationName={locations.nameOf(thread.location_id)}
            send={(body) => reply(body)}
            onClose={() => setTemplates(null)}
          />
        </Suspense>
      ) : null}
      {picking ? (
        <Suspense fallback={null}>
          <PickPatientDialog
            id={id}
            place={place}
            onPicked={(picked) => setPickedName(picked)}
            onClose={() => setPicking(false)}
          />
        </Suspense>
      ) : null}
      {sentTwice ? (
        <Suspense fallback={null}>
          <SentTwiceDialog id={id} onClose={() => setSentTwice(false)} />
        </Suspense>
      ) : null}
      {linking && thread.contact_id ? (
        <Suspense fallback={null}>
          <LinkLeadDialog
            id={id}
            contactId={thread.contact_id}
            linkedId={thread.inquiry_id}
            onClose={() => setLinking(false)}
          />
        </Suspense>
      ) : null}
      {booking && thread.contact_id ? (
        <Suspense fallback={null}>
          <BookVisit
            contactId={thread.contact_id}
            locationId={thread.location_id}
            name={name}
            onClose={() => setBooking(false)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function FirstContact({ headline }: { headline: string }) {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} className="border-b border-[var(--color-line)] px-4 py-2">
      <h3 id={labelId} className="text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]">
        {msg({ id: 'inbox.firstContact', message: 'First contact' })}
      </h3>
      <p className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">{headline}</p>
    </section>
  );
}
