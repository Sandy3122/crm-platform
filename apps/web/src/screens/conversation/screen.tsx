// The shared inbox (M4-09): the list of conversations on the inline-start side, the chosen thread beside it; on a phone one
// pane at a time with a back control. A lazy module (routes.ts): nothing of it is in the first load.
// M15-IX-7: a third pane on the inline-end side, the customer panel, that the thread's header can hide and show again; on a
// narrower screen the same panel opens as a drawer from that side instead.
//
// Privacy (PADR-070 §7): the chosen conversation is React state (an id and the name of the row, in memory); the address is
// always /inbox, the page title is the fixed one, and nothing of a message, a name or a number is stored by the browser.
// M15-IX-5: the search words are React state of this screen only (never the address, a query key, the title or storage); the
// screen is emptied when the session ends, so they go with a tenant switch, a lock or a logout.
import { type InfiniteData, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { Lock, WifiOff, X } from 'lucide-react';
import { useCallback, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useSession } from '@/api/session';
import { RecordPage } from '@/components/patterns/record-page';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { SheetClose, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { label } from '@/nav/labels';
import { ListHeader } from '@/records/display';
import { t } from '@/records/t';
import { useMediaQuery } from '../calendar/clock';
import { CustomerPanel, customerPanelTitle } from './customer-panel';
import { type Conversation, type Filter, isRefused, useConversations, useMyMembership } from './data';
import { FolderColumn } from './folders';
import { useInboxSearch } from './inbox-search';
import { ConversationList, SearchBox, SearchResults } from './list';
import { Thread } from './thread';
import { type InboxFilters, NO_FILTERS } from './views';

function subscribeOnline(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}
const isOnline = () => navigator.onLine;

/** The inbox is a live view of the server: offline it says so, in the page's banner look. */
function OfflineLine() {
  return (
    <div
      role="status"
      data-state="offline"
      className="flex items-start gap-3 rounded-[var(--radius-panel)] border border-[var(--color-warning)] bg-[color-mix(in_srgb,var(--color-warning)_10%,var(--color-surface))] px-4 py-2.5 text-[length:var(--text-sm)] text-[color:var(--color-ink)]"
    >
      <Icon icon={WifiOff} name="WifiOff" className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]" />
      <p>{t('inbox.offline', 'You are offline. The inbox needs a connection.')}</p>
    </div>
  );
}

/** The name of one conversation by id: the current tab's rows first, then every other list that is held in memory. */
function nameFromLists(
  queryClient: QueryClient,
  id: string,
  opened: string | null,
  current: Conversation[],
): string | null {
  const own = current.find((r) => r.id === id);
  if (own) return own.contact_display_name ?? null;
  for (const [, data] of queryClient.getQueriesData<InfiniteData<{ data: Conversation[] }>>({
    queryKey: ['conversations', 'list'],
  })) {
    const row = data?.pages.flatMap((p) => p.data).find((r) => r.id === id);
    if (row?.contact_display_name) return row.contact_display_name;
  }
  return opened;
}

function Inbox() {
  // the tab of the list pane, and the folder, chat tag and team of the left column (M15-IX); ids in memory only, never in the
  // address. A saved view (M15-IX-6) sets all four at once.
  const [narrow, setNarrow] = useState<InboxFilters>(NO_FILTERS);
  const { filter, folder, tagId, teamId } = narrow;
  const setFilter = useCallback((next: Filter) => setNarrow((n) => ({ ...n, filter: next })), []);
  // the search words (M15-IX-5): React state only
  const [words, setWords] = useState('');
  const search = useInboxSearch(words);
  // the id of the open conversation; the name is read from the current rows on every render (a picked patient arrives there)
  const [chosen, setChosen] = useState<{ id: string; name: string | null } | null>(null);
  const queryClient = useQueryClient();
  const list = useConversations(filter, folder, tagId, teamId);
  // a tab is a live view: opening it reads it again, even when it was read a moment ago
  const changeFilter = useCallback(
    (next: Filter) => {
      void queryClient.invalidateQueries({ queryKey: ['conversations', 'list', next], refetchType: 'none' });
      setFilter(next);
    },
    [queryClient, setFilter],
  );
  const me = useMyMembership();
  const online = useSyncExternalStore(subscribeOnline, isOnline, () => true);
  // the customer panel: a pane of its own on a wide screen (shown until the person hides it), a drawer on a narrower one
  const wide = useMediaQuery('(min-width: 88rem)');
  const [panelShown, setPanelShown] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const panelId = useId();
  const panelTitleId = useId();
  const customer = {
    open: wide ? panelShown : drawer,
    controls: wide && panelShown ? panelId : undefined,
    onToggle: () => (wide ? setPanelShown((shown) => !shown) : setDrawer(true)),
  };

  const choose = useCallback((row: Conversation) => {
    setChosen({ id: row.id, name: row.contact_display_name ?? null });
  }, []);
  const back = useCallback(() => {
    const id = chosen?.id;
    setChosen(null);
    // the list comes back: focus returns to the row that was open
    if (id)
      window.setTimeout(() => {
        document.querySelector<HTMLElement>(`[data-row-id="${id}"]`)?.focus();
      }, 0);
  }, [chosen]);

  // the name comes from the rows as they are now, in any tab read so far (a picked patient leaves the Held tab but is in
  // All); the name the row had when it was opened is the last resort
  const chosenName = chosen ? nameFromLists(queryClient, chosen.id, chosen.name, list.rows) : null;

  const title = label({ id: 'nav.inbox', message: 'Inbox' });
  const refused = list.isError && isRefused(list.error);

  if (refused) {
    return (
      <RecordPage>
        <ListHeader title={title} />
        <EmptyState data-state="not-permitted">
          <EmptyStateIcon>
            <Icon icon={Lock} name="Lock" />
          </EmptyStateIcon>
          <EmptyStateTitle>{t('inbox.notPermitted', 'You do not have access to the inbox.')}</EmptyStateTitle>
          <EmptyStateDescription>
            {t(
              'states.notPermitted.description',
              'Ask your administrator to change your role if you need it.',
            )}
          </EmptyStateDescription>
        </EmptyState>
      </RecordPage>
    );
  }

  return (
    <RecordPage className="gap-4">
      <ListHeader title={title} />
      {online ? null : <OfflineLine />}
      <div className="flex h-[calc(100dvh-13rem)] min-h-[26rem] overflow-hidden rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
        <div
          className={cn('min-w-0 flex-col md:flex md:flex-row', chosen ? 'hidden' : 'flex w-full md:w-auto')}
        >
          <FolderColumn current={narrow} me={me.data ?? null} onChange={setNarrow} />
          <section
            data-pane="list"
            aria-label={t('inbox.pane.list', 'Conversation list')}
            className={cn(
              'flex min-h-0 min-w-0 flex-1 flex-col md:w-80 md:flex-none md:shrink-0 md:border-e md:border-[var(--color-line)] lg:w-96',
            )}
          >
            <SearchBox value={words} onChange={setWords} />
            {search.active ? (
              <SearchResults search={search} selectedId={chosen?.id ?? null} onChoose={choose} />
            ) : (
              <ConversationList
                list={list}
                filter={filter}
                onFilter={changeFilter}
                selectedId={chosen?.id ?? null}
                onChoose={choose}
                narrowed={folder !== 'all' || tagId !== null || teamId !== null}
              />
            )}
          </section>
        </div>
        <section
          data-pane="thread"
          aria-label={t('inbox.pane.thread', 'Conversation')}
          className={cn('min-w-0 flex-1 flex-col md:flex', chosen ? 'flex' : 'hidden')}
        >
          {chosen ? (
            // a new thread starts clean: its draft and notices belong to it alone
            <Thread
              key={chosen.id}
              id={chosen.id}
              name={chosenName}
              me={me.data ?? null}
              onBack={back}
              customer={customer}
            />
          ) : (
            <p className="m-auto p-6 text-center text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              {t('inbox.choose', 'Choose a conversation to read it.')}
            </p>
          )}
        </section>
        {chosen && wide && panelShown ? (
          <aside
            id={panelId}
            data-pane="customer"
            aria-labelledby={panelTitleId}
            className="flex w-72 shrink-0 flex-col overflow-y-auto border-s border-[var(--color-line)]"
          >
            <h2
              id={panelTitleId}
              className="border-b border-[var(--color-line)] px-4 py-3 text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]"
            >
              {customerPanelTitle()}
            </h2>
            <CustomerPanel key={chosen.id} conversationId={chosen.id} />
          </aside>
        ) : null}
      </div>
      {chosen && !wide ? (
        <SheetContent isOpen={drawer} onOpenChange={setDrawer} side="end" className="pb-4">
          <SheetHeader className="flex-row items-center justify-between gap-2 p-4 pb-2">
            <SheetTitle className="text-[length:var(--text-base)]">{customerPanelTitle()}</SheetTitle>
            <SheetClose aria-label={t('form.close', 'Close')} className="size-8">
              <Icon icon={X} name="X" className="size-4" />
            </SheetClose>
          </SheetHeader>
          <div data-pane="customer">
            <CustomerPanel key={chosen.id} conversationId={chosen.id} />
          </div>
        </SheetContent>
      ) : null}
    </RecordPage>
  );
}

/**
 * The inbox of ONE session. When the client state is cleared (the session ended, a tenant switch, a logout) the screen is
 * emptied at once and stays empty for the rest of its life, even if a session is restored behind it before the router has
 * moved on: it must not read and show the next session's data under the old screen. A new visit mounts a fresh one.
 */
export function Component() {
  const session = useSession();
  const ended = useRef(false);
  if (!session) ended.current = true;
  return ended.current ? null : <Inbox />;
}
