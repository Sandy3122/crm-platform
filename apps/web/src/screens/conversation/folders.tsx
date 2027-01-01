// The inbox's one set of filters (M15-IX, owner 2027-01-01): All chats, Unassigned, Assigned to me, Needs reply, Held,
// Mentions, Pinned, Open and Resolved, the server folders with their count (GET /v1/conversations/counts, the caller's own
// Locations only; a count at the cap reads "999+"), then the business's teams, its chat tags and the saved views (M15-IX-6,
// the person's own and the shared ones). One choice at a time: a folder, a team, a tag or a view.
//
// Two looks of the same choice. The folder column is a listbox (one tab stop, the arrow keys move between the folders and
// Enter or a click opens one: a list is read from the server, so it never opens on an arrow key alone; the open chat tag
// chosen again goes back to All chats). Where the column
// would squeeze the thread (a phone, or a thread open on a narrower screen) the list pane carries a compact folder menu at
// its top instead. Either way the list pane says which folder is open.
import type { LucideIcon } from 'lucide-react';
import {
  AtSign,
  Bookmark,
  ChevronDown,
  CircleCheck,
  Inbox,
  MessageCircle,
  MessageCircleReply,
  Pin,
  Tag,
  UserRound,
  UserRoundSearch,
  UserRoundX,
  UsersRound,
} from 'lucide-react';
import { Header, ListBox, ListBoxItem, ListBoxSection, type Selection } from 'react-aria-components';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { num, t } from '@/records/t';
import { FOLDERS, type Folder } from './data';
import { type ChatTag, type Counts, useChatTags, useCounts, useTeams } from './inbox-data';
import {
  fromViewFilters,
  type InboxFilters,
  NO_FILTERS,
  sameFilters,
  useInboxViews,
  ViewsMenu,
} from './views';
import { patientsWord } from './words';

const FOLDER_WORDS: Record<Folder, () => string> = {
  all: () => t('inbox.folder.all', 'All chats'),
  unassigned: () => t('inbox.folder.unassigned', 'Unassigned'),
  mine: () => t('inbox.folder.mine', 'Assigned to me'),
  needs_reply: () => t('inbox.folder.needsReply', 'Needs reply'),
  held: () => t('inbox.folder.held', 'Held'),
  mentions: () => t('inbox.folder.mentions', 'Mentions'),
  pinned: () => t('inbox.folder.pinned', 'Pinned'),
  open: () => t('inbox.folder.open', 'Open'),
  resolved: () => t('inbox.folder.resolved', 'Resolved'),
};

const FOLDER_ICONS: Record<Folder, [LucideIcon, string]> = {
  all: [Inbox, 'Inbox'],
  unassigned: [UserRoundX, 'UserRoundX'],
  mine: [UserRound, 'UserRound'],
  needs_reply: [MessageCircleReply, 'MessageCircleReply'],
  held: [UserRoundSearch, 'UserRoundSearch'],
  mentions: [AtSign, 'AtSign'],
  pinned: [Pin, 'Pin'],
  open: [MessageCircle, 'MessageCircle'],
  resolved: [CircleCheck, 'CircleCheck'],
};

/** What an empty list says, for the folder, team, chat tag or view that is open: it names what is empty. `name` is the team's,
 * the tag's or the view's own name (null for a plain folder). */
export function emptyWords(
  choice: FolderChoice,
  name: string | null,
): { title: string; hint: string | null } {
  const { folder, tagId, teamId } = choice;
  const mixed = (folder !== 'all' ? 1 : 0) + (tagId ? 1 : 0) + (teamId ? 1 : 0) > 1;
  if (mixed) {
    return { title: t('inbox.empty.view', 'No chats match “{name}”.', { name: name ?? '' }), hint: null };
  }
  if (teamId) {
    return {
      title: t('inbox.empty.team', 'No chats belong to the team “{team}”.', { team: name ?? '' }),
      hint: null,
    };
  }
  if (tagId) {
    return {
      title: t('inbox.empty.tag', 'No chats carry the chat tag “{tag}”.', { tag: name ?? '' }),
      hint: null,
    };
  }
  switch (folder) {
    case 'all':
      return {
        title: t('inbox.empty.all', 'No conversations yet.'),
        hint: t('inbox.empty.hint', 'New messages from {patients} appear here.', {
          patients: patientsWord(),
        }),
      };
    case 'unassigned':
      return { title: t('inbox.empty.unassigned', 'No unassigned conversations.'), hint: null };
    case 'mine':
      return { title: t('inbox.empty.mine', 'No conversations assigned to you.'), hint: null };
    case 'needs_reply':
      return { title: t('inbox.empty.needsReply', 'Nothing needs a reply.'), hint: null };
    case 'held':
      return { title: t('inbox.empty.held', 'No held conversations.'), hint: null };
    case 'mentions':
      return { title: t('inbox.empty.mentions', 'Nobody has mentioned you in a chat.'), hint: null };
    case 'pinned':
      return {
        title: t('inbox.empty.pinned', 'You have not pinned a chat.'),
        hint: t('inbox.empty.pinned.hint', 'Pin a chat from its “More actions” menu to keep it here.'),
      };
    case 'open':
      return { title: t('inbox.empty.open', 'No open conversations.'), hint: null };
    case 'resolved':
      return { title: t('inbox.empty.resolved', 'No resolved conversations.'), hint: null };
  }
}

/** "12", or "999+" at the cap; nothing for a folder without a count or while the counts are not known. */
function countOf(counts: Counts | undefined, folder: Folder): string | null {
  if (!counts || folder === 'all' || folder === 'held' || folder === 'needs_reply') return null;
  const n = counts[folder];
  return n >= counts.cap ? t('inbox.folder.capped', '{count}+', { count: num(counts.cap) }) : num(n);
}

const TAG_KEY = 'tag:';
const TEAM_KEY = 'team:';
const VIEW_KEY = 'view:';

/** The chosen folder, team or chat tag (or the few a saved view names together), as the screen keeps it. */
export type FolderChoice = InboxFilters;

interface FolderProps {
  choice: FolderChoice;
  onChoose: (next: FolderChoice) => void;
}

/** The one key a choice has in the list: its team, its chat tag or its folder; none for a mix that is not a saved view. */
function keyOf(choice: FolderChoice, viewId: string | undefined): string | undefined {
  const { folder, tagId, teamId } = choice;
  const set = (folder !== 'all' ? 1 : 0) + (tagId ? 1 : 0) + (teamId ? 1 : 0);
  if (set > 1) return viewId ? `${VIEW_KEY}${viewId}` : undefined;
  if (teamId) return `${TEAM_KEY}${teamId}`;
  if (tagId) return `${TAG_KEY}${tagId}`;
  return folder;
}

function useFolderData(choice: FolderChoice) {
  const counts = useCounts();
  const tags = useChatTags();
  const teams = useTeams();
  const { list: views, matching } = useInboxViews(choice);
  const all: ChatTag[] = tags.data ?? [];
  return {
    counts: counts.data,
    live: all.filter((tag) => !tag.retired),
    all,
    teams: teams.data ?? [],
    views,
    selected: keyOf(choice, matching?.id),
  };
}

/** A key of any section back to the choice; a view brings every filter it holds. */
function choiceOf(key: string, views: { id: string; filters: Record<string, unknown> }[]): FolderChoice {
  if (key.startsWith(TEAM_KEY)) return { ...NO_FILTERS, teamId: key.slice(TEAM_KEY.length) };
  if (key.startsWith(TAG_KEY)) return { ...NO_FILTERS, tagId: key.slice(TAG_KEY.length) };
  if (key.startsWith(VIEW_KEY)) {
    const view = views.find((v) => v.id === key.slice(VIEW_KEY.length));
    return view ? fromViewFilters(view.filters) : NO_FILTERS;
  }
  return { ...NO_FILTERS, folder: FOLDERS.find((f) => f === key) ?? 'all' };
}

/** The open folder's name, the team's or the chat tag's label, or the saved view's name. */
export function useFolderName(choice: FolderChoice): string {
  const { all, teams, views } = useFolderData(choice);
  const { folder, tagId, teamId } = choice;
  const set = (folder !== 'all' ? 1 : 0) + (tagId ? 1 : 0) + (teamId ? 1 : 0);
  if (set > 1)
    return (
      views.find((v) => sameFilters(fromViewFilters(v.filters), choice))?.name ??
      t('inbox.folder.mix', 'Chosen filters')
    );
  if (teamId) return teams.find((team) => team.id === teamId)?.name ?? t('inbox.folder.team', 'Team');
  if (tagId) return all.find((tag) => tag.id === tagId)?.label ?? t('inbox.folder.tag', 'Chat tag');
  return FOLDER_WORDS[folder]();
}

const ITEM =
  'flex w-full cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-start text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] data-[hovered]:bg-[var(--color-canvas)] data-[selected]:bg-[var(--color-canvas)] data-[selected]:font-medium data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]';
const COUNT = 'tabular-nums text-[length:var(--text-xs)] text-[color:var(--color-muted)]';
const ICON = 'size-4 shrink-0 text-[color:var(--color-muted)]';
const SECTION = 'px-2.5 pb-1 text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]';

/** The folder column: one listbox, the folders and then the teams, the chat tags and the saved views. */
export function FolderColumn({ choice, onChoose }: FolderProps) {
  const { counts, live, teams, views, selected } = useFolderData(choice);
  const onSelectionChange = (keys: Selection) => {
    if (keys === 'all') return;
    const [key] = [...keys];
    if (key !== undefined) onChoose(choiceOf(String(key), views));
    // a team, a chat tag or a view chosen again is put away (back to All chats); the open folder stays open
    else if (choice.tagId || choice.teamId || selected?.startsWith(VIEW_KEY)) onChoose(NO_FILTERS);
  };
  return (
    <div
      data-pane="folders"
      className="flex w-52 shrink-0 flex-col overflow-y-auto border-e border-[var(--color-line)] p-2"
    >
      <ListBox
        aria-label={t('inbox.folders', 'Folders')}
        selectionMode="single"
        selectedKeys={selected === undefined ? [] : [selected]}
        onSelectionChange={onSelectionChange}
        className="flex flex-col gap-0.5 outline-none"
      >
        {FOLDERS.map((f) => {
          const [icon, iconName] = FOLDER_ICONS[f];
          const count = countOf(counts, f);
          return (
            <ListBoxItem key={f} id={f} textValue={FOLDER_WORDS[f]()} data-folder={f} className={ITEM}>
              <Icon icon={icon} name={iconName} className={ICON} />
              <span className="min-w-0 flex-1 truncate">{FOLDER_WORDS[f]()}</span>
              {count === null ? null : <span className={COUNT}>{count}</span>}
            </ListBoxItem>
          );
        })}
        {teams.length > 0 ? (
          <ListBoxSection className="mt-3 flex flex-col gap-0.5">
            <Header className={SECTION}>{t('inbox.folder.teams', 'Teams')}</Header>
            {teams.map((team) => (
              <ListBoxItem
                key={team.id}
                id={`${TEAM_KEY}${team.id}`}
                textValue={team.name}
                data-team-filter={team.id}
                className={ITEM}
              >
                <Icon icon={UsersRound} name="UsersRound" className={ICON} />
                <span dir="auto" className="min-w-0 flex-1 truncate">
                  {team.name}
                </span>
              </ListBoxItem>
            ))}
          </ListBoxSection>
        ) : null}
        {live.length > 0 ? (
          <ListBoxSection className="mt-3 flex flex-col gap-0.5">
            <Header className={SECTION}>{t('inbox.folder.tags', 'Chat tags')}</Header>
            {live.map((tag) => (
              <ListBoxItem
                key={tag.id}
                id={`${TAG_KEY}${tag.id}`}
                textValue={tag.label}
                data-tag-filter={tag.id}
                className={ITEM}
              >
                <Icon icon={Tag} name="Tag" className={ICON} />
                <span dir="auto" className="min-w-0 flex-1 truncate">
                  {tag.label}
                </span>
              </ListBoxItem>
            ))}
          </ListBoxSection>
        ) : null}
        {views.length > 0 ? (
          <ListBoxSection className="mt-3 flex flex-col gap-0.5">
            <Header className={SECTION}>{t('inbox.views.title', 'Views')}</Header>
            {views.map((v) => (
              <ListBoxItem
                key={v.id}
                id={`${VIEW_KEY}${v.id}`}
                textValue={v.name}
                data-view={v.id}
                className={ITEM}
              >
                <Icon icon={Bookmark} name="Bookmark" className={ICON} />
                <span dir="auto" className="min-w-0 flex-1 truncate">
                  {v.name}
                </span>
              </ListBoxItem>
            ))}
          </ListBoxSection>
        ) : null}
      </ListBox>
    </div>
  );
}

/** The compact look: a menu at the top of the list pane that names the open folder and offers every other one. */
function FolderMenu({ choice, onChoose, name }: FolderProps & { name: string }) {
  const { counts, live, teams, views, selected } = useFolderData(choice);
  const { folder, tagId, teamId } = choice;
  const plain = !tagId && !teamId && selected === folder;
  const count = plain ? countOf(counts, folder) : null;
  const [icon, iconName] = plain
    ? FOLDER_ICONS[folder]
    : teamId
      ? [UsersRound, 'UsersRound']
      : tagId
        ? [Tag, 'Tag']
        : [Bookmark, 'Bookmark'];
  return (
    <DropdownMenu>
      <Button
        variant="ghost"
        size="sm"
        data-action="folder-menu"
        aria-label={t('inbox.folder.menu.open', 'Folder: {folder}', { folder: name })}
        className="min-w-0 max-w-full justify-start gap-2 px-2"
      >
        <Icon icon={icon} name={iconName} className={ICON} />
        <span dir="auto" className="min-w-0 truncate font-semibold">
          {name}
        </span>
        {count === null ? null : <span className={COUNT}>{count}</span>}
        <Icon icon={ChevronDown} name="ChevronDown" className="size-4 shrink-0" />
      </Button>
      <DropdownMenuContent
        aria-label={t('inbox.folders', 'Folders')}
        placement="bottom start"
        selectionMode="single"
        selectedKeys={selected === undefined ? [] : [selected]}
        onAction={(key) => onChoose(choiceOf(String(key), views))}
        className="max-h-[min(28rem,70dvh)]"
      >
        {FOLDERS.map((f) => {
          const [fIcon, fIconName] = FOLDER_ICONS[f];
          const n = countOf(counts, f);
          return (
            <DropdownMenuItem key={f} id={f} textValue={FOLDER_WORDS[f]()} data-folder={f}>
              <span className="flex items-center gap-2">
                <Icon icon={fIcon} name={fIconName} className="size-4 shrink-0" />
                <span className="flex-1">{FOLDER_WORDS[f]()}</span>
                {n === null ? null : <span className="tabular-nums text-[length:var(--text-xs)]">{n}</span>}
              </span>
            </DropdownMenuItem>
          );
        })}
        {teams.length > 0 ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('inbox.folder.teams', 'Teams')}</DropdownMenuLabel>
            {teams.map((team) => (
              <DropdownMenuItem
                key={team.id}
                id={`${TEAM_KEY}${team.id}`}
                textValue={team.name}
                data-team-filter={team.id}
              >
                <span className="flex items-center gap-2">
                  <Icon icon={UsersRound} name="UsersRound" className="size-4 shrink-0" />
                  <span dir="auto">{team.name}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ) : null}
        {live.length > 0 ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('inbox.folder.tags', 'Chat tags')}</DropdownMenuLabel>
            {live.map((tag) => (
              <DropdownMenuItem
                key={tag.id}
                id={`${TAG_KEY}${tag.id}`}
                textValue={tag.label}
                data-tag-filter={tag.id}
              >
                <span className="flex items-center gap-2">
                  <Icon icon={Tag} name="Tag" className="size-4 shrink-0" />
                  <span dir="auto">{tag.label}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ) : null}
        {views.length > 0 ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('inbox.views.title', 'Views')}</DropdownMenuLabel>
            {views.map((v) => (
              <DropdownMenuItem key={v.id} id={`${VIEW_KEY}${v.id}`} textValue={v.name} data-view={v.id}>
                <span className="flex items-center gap-2">
                  <Icon icon={Bookmark} name="Bookmark" className="size-4 shrink-0" />
                  <span dir="auto">{v.name}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The top of the list pane: the open folder's name (the column beside it changes it), or the compact folder menu; at its
 * end the views menu (save the filters applied now, rename, share or delete one's own view).
 */
export function ListPaneTop({
  compact,
  me,
  ...props
}: FolderProps & { compact: boolean; me: string | null }) {
  const name = useFolderName(props.choice);
  return (
    <div
      data-part="folder-top"
      className={cn(
        'flex min-h-11 shrink-0 items-center justify-between gap-1 border-b border-[var(--color-line)]',
        compact ? 'px-1.5' : 'px-3',
      )}
    >
      {compact ? (
        <FolderMenu {...props} name={name} />
      ) : (
        <h2
          dir="auto"
          className="min-w-0 truncate text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]"
        >
          {name}
        </h2>
      )}
      <ViewsMenu current={props.choice} me={me} />
    </div>
  );
}
