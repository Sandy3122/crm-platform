// The list pane of the inbox (M4-09): the five filter tabs, then one button per conversation. A row shows the initials, who,
// when, the channel, the last message's preview, a pin and the badges. M15-IX (PADR-109, owner 2027-01-01) reverses the rule
// that a row never shows message text: the preview comes with the list (the list still never reads messages), only when the
// business left it on, and its text for everyone who sees the chat in the list (owner, 2027-01-01); a photo or a file says
// its kind. The text is drawn in the row only: never in a URL, a page title, a query key or browser storage.
// States: loading (skeleton), empty (says what is empty for the tab), error (retry), not permitted (drawn by the screen).
import { Inbox, MessageCircle, Pin, Search, SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Key } from 'react-aria-components';
import { ApiError, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { type Conversation, FILTERS, type Filter, type useConversations } from './data';
import { MIN_CHARS, SEARCH_MAX, type useInboxSearch } from './inbox-search';
import { patientsWord } from './words';

const TAB_WORDS: Record<Filter, () => string> = {
  mine: () => t('inbox.tab.mine', 'Mine'),
  unassigned: () => t('inbox.tab.unassigned', 'Unassigned'),
  held: () => t('inbox.tab.held', 'Held'),
  needs_reply: () => t('inbox.tab.needsReply', 'Needs reply'),
  all: () => t('inbox.tab.all', 'All'),
};

const EMPTY_WORDS: Record<Filter, () => string> = {
  mine: () => t('inbox.empty.mine', 'No conversations assigned to you.'),
  unassigned: () => t('inbox.empty.unassigned', 'No unassigned conversations.'),
  held: () => t('inbox.empty.held', 'No held conversations.'),
  needs_reply: () => t('inbox.empty.needsReply', 'Nothing needs a reply.'),
  all: () => t('inbox.empty.all', 'No conversations yet.'),
};

/** The name a row goes by. The API omits it for a thread nobody is known for, and without `contacts.view`. */
export const unknownSender = (): string => t('inbox.unknownSender', 'Unknown sender');

export const nameOfRow = (c: Pick<Conversation, 'contact_display_name'>): string =>
  c.contact_display_name || unknownSender();

type Preview = NonNullable<Conversation['last_message_preview']>;
const KIND_WORDS: Record<Preview['kind'], () => string> = {
  text: () => t('inbox.preview.text', 'Message'),
  photo: () => t('inbox.preview.photo', 'Photo'),
  voice: () => t('inbox.preview.voice', 'Voice note'),
  audio: () => t('inbox.preview.audio', 'Audio'),
  video: () => t('inbox.preview.video', 'Video'),
  file: () => t('inbox.preview.file', 'File'),
  sticker: () => t('inbox.preview.sticker', 'Sticker'),
  location: () => t('inbox.preview.location', 'Location'),
  contact: () => t('inbox.preview.contact', 'Shared phone book entry'),
  other: () => t('inbox.preview.other', 'Message'),
};

/** The preview line: the text when it came, else the kind of the message ("Photo"); nothing when there is none. */
export const previewOf = (p: Conversation['last_message_preview']): string | null =>
  p ? (p.text ?? KIND_WORDS[p.kind]()) : null;

/** Up to two letters of the name, for the round mark; "?" for a sender nobody knows. */
export const initialsOf = (name: string | undefined | null): string => {
  const words = (name ?? '').trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return '?';
  const first = [...(words[0] ?? '')][0] ?? '';
  const last = words.length > 1 ? ([...(words[words.length - 1] ?? '')][0] ?? '') : '';
  return (first + last).toLocaleUpperCase();
};

const ROW_FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]';

function Row({
  row,
  selected,
  onChoose,
  snippet,
}: {
  row: Conversation;
  selected: boolean;
  onChoose: (row: Conversation) => void;
  /** a search hit inside message text: the words around it, in place of the preview */
  snippet?: string | undefined;
}) {
  const locations = useLocations();
  const place = locations.placeFor(row.location_id);
  const held = row.identity_state === 'held_for_staff';
  const preview = snippet ?? previewOf(row.last_message_preview);
  return (
    <li className="border-b border-[var(--color-line)] last:border-b-0">
      <button
        type="button"
        data-row-id={row.id}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onChoose(row)}
        className={cn(
          'flex w-full flex-col gap-1.5 px-3 py-2.5 text-start transition-colors duration-[var(--duration-fast)] border-s-[3px] border-s-transparent hover:border-s-[var(--color-line)]',
          // a bar at the inline-start edge marks the open one (not a tint: badges keep their contrast on the plain surface)
          selected && 'border-s-[var(--color-accent)] hover:border-s-[var(--color-accent)]',
          ROW_FOCUS,
        )}
      >
        <span className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-canvas)] text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)]"
          >
            {initialsOf(row.contact_display_name)}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate text-[length:var(--text-base)] font-medium text-[color:var(--color-ink)]">
                {nameOfRow(row)}
              </span>
              {row.last_message_at ? (
                <time
                  dateTime={row.last_message_at}
                  className="shrink-0 text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                >
                  {formatDateTime(row.last_message_at, place)}
                </time>
              ) : null}
            </span>
            <span className="flex items-center gap-1.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              <Icon icon={MessageCircle} name="MessageCircle" className="size-3.5 shrink-0" />
              <span className="sr-only">{t('inbox.channel.whatsapp', 'WhatsApp')}</span>
              {preview ? (
                <span className="min-w-0 flex-1 truncate" data-part="preview">
                  {preview}
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {row.pinned ? (
                <>
                  <Icon icon={Pin} name="Pin" className="size-3.5 shrink-0" />
                  <span className="sr-only">{t('inbox.pinned', 'Pinned')}</span>
                </>
              ) : null}
            </span>
          </span>
        </span>
        <span className="flex flex-wrap gap-1">
          {row.window_open === undefined ? null : (
            <Badge variant={row.window_open ? 'success' : 'secondary'}>
              {row.window_open
                ? t('inbox.badge.windowOpen', 'Window open')
                : t('inbox.badge.windowClosed', 'Window closed')}
            </Badge>
          )}
          {row.needs_reply ? <Badge>{t('inbox.badge.needsReply', 'Needs reply')}</Badge> : null}
          {row.opted_out ? (
            <Badge variant="warning">{t('inbox.badge.optedOut', 'Opted out of marketing')}</Badge>
          ) : null}
          {held ? <Badge variant="warning">{t('inbox.badge.held', 'Held')}</Badge> : null}
        </span>
      </button>
    </li>
  );
}

export function ConversationList({
  list,
  filter,
  onFilter,
  selectedId,
  onChoose,
  narrowed = false,
}: {
  /** a folder or a chat tag narrows the list: its empty state says so */
  narrowed?: boolean;
  /** the read of the chosen tab (the screen holds it, because a refusal replaces the whole inbox) */
  list: ReturnType<typeof useConversations>;
  filter: Filter;
  onFilter: (next: Filter) => void;
  selectedId: string | null;
  onChoose: (row: Conversation) => void;
}) {
  return (
    <Tabs
      className="min-h-0 flex-1"
      selectedKey={filter}
      // each tab reads a list from the server, so it opens on Enter or Space, not on every arrow key
      keyboardActivation="manual"
      onSelectionChange={(key: Key) => {
        const next = FILTERS.find((f) => f === key);
        if (next) onFilter(next);
      }}
    >
      <TabList
        aria-label={t('inbox.tabs', 'Conversation filters')}
        className="overflow-x-auto rounded-none border-b border-[var(--color-line)] p-1"
      >
        {FILTERS.map((f) => (
          <Tab
            key={f}
            id={f}
            // the track stays; the open tab also carries an accent underline, so it is not told by colour alone
            className="shrink-0 whitespace-nowrap [border-block-end:2px_solid_transparent] data-[selected]:[border-block-end-color:var(--color-accent)]"
          >
            {TAB_WORDS[f]()}
          </Tab>
        ))}
      </TabList>
      <TabPanel id={filter} className="flex min-h-0 flex-1 flex-col pt-0">
        {list.isPending ? (
          <LoadingState variant="list" rows={6} className="p-3" />
        ) : list.isError ? (
          <ErrorState
            title={t('inbox.error', 'Conversations could not be loaded.')}
            description={list.error instanceof ApiError ? problemMessage(list.error) : undefined}
            onRetry={() => void list.refetch()}
            className="m-3"
          />
        ) : list.rows.length === 0 ? (
          <EmptyState data-state="empty">
            <EmptyStateIcon>
              <Icon icon={Inbox} name="Inbox" />
            </EmptyStateIcon>
            <EmptyStateTitle>
              {narrowed && filter === 'all'
                ? t('inbox.empty.folder', 'Nothing in this folder.')
                : EMPTY_WORDS[filter]()}
            </EmptyStateTitle>
            {filter === 'all' && !narrowed ? (
              <EmptyStateDescription>
                {t('inbox.empty.hint', 'New messages from {patients} appear here.', {
                  patients: patientsWord(),
                })}
              </EmptyStateDescription>
            ) : null}
          </EmptyState>
        ) : (
          <>
            <ul aria-label={t('inbox.list', 'Conversations')} className="min-h-0 flex-1 overflow-y-auto">
              {list.rows.map((row) => (
                <Row key={row.id} row={row} selected={row.id === selectedId} onChoose={onChoose} />
              ))}
            </ul>
            {list.hasNextPage ? (
              <div className="border-t border-[var(--color-line)] p-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  isDisabled={list.isFetchingNextPage}
                  onPress={() => void list.fetchNextPage()}
                >
                  {t('inbox.loadMore', 'Load more')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </TabPanel>
    </Tabs>
  );
}

/**
 * The search box of the list pane (M15-IX-5). A `search` landmark with a labelled field; results appear as the person types
 * (no Enter handling, so an IME's confirming Enter never sends anything). The words stay in the screen's React state only.
 */
export function SearchBox({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  return (
    <search className="border-b border-[var(--color-line)] p-2">
      <label htmlFor="inbox-search" className="sr-only">
        {t('inbox.search.label', 'Search chats')}
      </label>
      <div className="relative">
        <Icon
          icon={Search}
          name="Search"
          className="pointer-events-none absolute inset-y-0 start-2.5 my-auto size-3.5 text-[color:var(--color-muted)]"
        />
        <Input
          id="inbox-search"
          type="search"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          maxLength={SEARCH_MAX}
          placeholder={t('inbox.search.placeholder', 'Name, phone or message')}
          value={value}
          onChange={(e) => onChange(e.target.value.slice(0, SEARCH_MAX))}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && value !== '') {
              e.preventDefault();
              onChange('');
            }
          }}
          className="ps-8"
        />
      </div>
    </search>
  );
}

/** The search's answer in the list pane: too short, searching, nothing found, the hits (with "Load more") or an error. */
export function SearchResults({
  search,
  selectedId,
  onChoose,
}: {
  search: ReturnType<typeof useInboxSearch>;
  selectedId: string | null;
  onChoose: (row: Conversation) => void;
}) {
  const s = search.state;
  let body: ReactNode = null;
  let status = '';
  if (s.phase === 'short') {
    status = t('inbox.search.short', 'Type at least {count} characters to search.', { count: MIN_CHARS });
    body = (
      <p data-state="too-short" className="p-4 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
        {status}
      </p>
    );
  } else if (s.phase === 'loading' || s.phase === 'idle') {
    status = t('inbox.search.searching', 'Searching…');
    body = <LoadingState variant="list" rows={4} className="p-3" />;
  } else if (s.phase === 'error') {
    body = (
      <ErrorState
        title={t('inbox.search.error', 'The search did not finish.')}
        description={s.error instanceof ApiError ? problemMessage(s.error) : undefined}
        onRetry={search.retry}
        className="m-3"
      />
    );
  } else if (s.hits.length === 0) {
    status = t('inbox.search.none', 'No chats match.');
    body = (
      <EmptyState data-state="no-results">
        <EmptyStateIcon>
          <Icon icon={SearchX} name="SearchX" />
        </EmptyStateIcon>
        <EmptyStateTitle>{status}</EmptyStateTitle>
        <EmptyStateDescription>
          {t('inbox.search.noneHint', 'Search finds a name, a phone number, or words of recent messages.')}
        </EmptyStateDescription>
      </EmptyState>
    );
  } else {
    status = t('inbox.search.found', '{count, plural, one {# chat found} other {# chats found}}', {
      count: s.hits.length,
    });
    body = (
      <>
        <ul
          aria-label={t('inbox.search.results', 'Search results')}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {s.hits.map((h) => (
            <Row
              key={h.conversation.id}
              row={h.conversation}
              snippet={h.snippet}
              selected={h.conversation.id === selectedId}
              onChoose={onChoose}
            />
          ))}
        </ul>
        {s.next ? (
          <div className="border-t border-[var(--color-line)] p-2">
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              isDisabled={s.more === 'loading'}
              onPress={search.more}
            >
              {s.more === 'error'
                ? t('inbox.search.moreAgain', 'Try loading more again')
                : t('inbox.loadMore', 'Load more')}
            </Button>
          </div>
        ) : null}
      </>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-state="search">
      {body}
      <p role="status" className="sr-only">
        {status}
      </p>
    </div>
  );
}
