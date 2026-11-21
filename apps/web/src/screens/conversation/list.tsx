// The list pane of the inbox (M4-09): the five filter tabs, then one button per conversation. A row shows who, when,
// the window state and the badges; it NEVER shows message text and the list never reads messages (PADR-070 §7).
// States: loading (skeleton), empty (says what is empty for the tab), error (retry), not permitted (drawn by the screen).
import { Inbox } from 'lucide-react';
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
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { type Conversation, FILTERS, type Filter, type useConversations } from './data';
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

const ROW_FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]';

function Row({
  row,
  selected,
  onChoose,
}: {
  row: Conversation;
  selected: boolean;
  onChoose: (row: Conversation) => void;
}) {
  const locations = useLocations();
  const place = locations.placeFor(row.location_id);
  const held = row.identity_state === 'held_for_staff';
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
}: {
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
            <EmptyStateTitle>{EMPTY_WORDS[filter]()}</EmptyStateTitle>
            {filter === 'all' ? (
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
