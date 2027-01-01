// The inbox's one set of filters (M15-IX, owner 2027-01-01): All chats, Unassigned, Assigned to me, Needs reply, Held,
// Mentions, Pinned, Open and Resolved, the server folders with their count (GET /v1/conversations/counts, the caller's own
// Locations only; a count at the cap reads "999+"), then the business's chat tags. One choice at a time: a folder or a tag.
//
// Two looks of the same choice. The folder column is a listbox (one tab stop, the arrow keys move between the folders and
// Enter or a click opens one: a list is read from the server, so it never opens on an arrow key alone; the open chat tag
// chosen again goes back to All chats). Where the column
// would squeeze the thread (a phone, or a thread open on a narrower screen) the list pane carries a compact folder menu at
// its top instead. Either way the list pane says which folder is open.
import type { LucideIcon } from 'lucide-react';
import {
  AtSign,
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
import { type ChatTag, type Counts, FOLDERS, type Folder, useChatTags, useCounts } from './inbox-data';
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

/** What an empty list says, for the folder or the chat tag that is open: it names what is empty. */
export function emptyWords(folder: Folder, tag: string | null): { title: string; hint: string | null } {
  if (tag !== null) {
    return { title: t('inbox.empty.tag', 'No chats carry the chat tag “{tag}”.', { tag }), hint: null };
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
const keyOf = (folder: Folder, tagId: string | null) => (tagId ? `${TAG_KEY}${tagId}` : folder);

/** The chosen folder or chat tag, as the screen keeps it. */
export interface FolderChoice {
  folder: Folder;
  tagId: string | null;
}

interface FolderProps extends FolderChoice {
  onChoose: (next: FolderChoice) => void;
}

/** A key of either look back to the choice. */
function choiceOf(key: string): FolderChoice {
  if (key.startsWith(TAG_KEY)) return { folder: 'all', tagId: key.slice(TAG_KEY.length) };
  return { folder: FOLDERS.find((f) => f === key) ?? 'all', tagId: null };
}

function useFolderData() {
  const counts = useCounts();
  const tags = useChatTags();
  const all: ChatTag[] = tags.data ?? [];
  return { counts: counts.data, live: all.filter((tag) => !tag.retired), all };
}

/** The open folder's name, or the chat tag's label. */
export function useFolderName({ folder, tagId }: FolderChoice): string {
  const { all } = useFolderData();
  if (tagId) return all.find((tag) => tag.id === tagId)?.label ?? t('inbox.folder.tag', 'Chat tag');
  return FOLDER_WORDS[folder]();
}

const ITEM =
  'flex w-full cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-start text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] data-[hovered]:bg-[var(--color-canvas)] data-[selected]:bg-[var(--color-canvas)] data-[selected]:font-medium data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]';
const COUNT = 'tabular-nums text-[length:var(--text-xs)] text-[color:var(--color-muted)]';
const ICON = 'size-4 shrink-0 text-[color:var(--color-muted)]';

/** The folder column: one listbox, the folders and then the chat tags. */
export function FolderColumn({ folder, tagId, onChoose }: FolderProps) {
  const { counts, live } = useFolderData();
  const onSelectionChange = (keys: Selection) => {
    if (keys === 'all') return;
    const [key] = [...keys];
    if (key !== undefined) onChoose(choiceOf(String(key)));
    // the open chat tag chosen again is put away (back to All chats); the open folder stays open
    else if (tagId) onChoose({ folder: 'all', tagId: null });
  };
  return (
    <div
      data-pane="folders"
      className="flex w-52 shrink-0 flex-col overflow-y-auto border-e border-[var(--color-line)] p-2"
    >
      <ListBox
        aria-label={t('inbox.folders', 'Folders')}
        selectionMode="single"
        selectedKeys={[keyOf(folder, tagId)]}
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
        {live.length > 0 ? (
          <ListBoxSection className="mt-3 flex flex-col gap-0.5">
            <Header className="px-2.5 pb-1 text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]">
              {t('inbox.folder.tags', 'Chat tags')}
            </Header>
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
      </ListBox>
    </div>
  );
}

/** The compact look: a menu at the top of the list pane that names the open folder and offers every other one. */
function FolderMenu({ folder, tagId, onChoose, name }: FolderProps & { name: string }) {
  const { counts, live } = useFolderData();
  const count = tagId ? null : countOf(counts, folder);
  const [icon, iconName] = tagId ? [Tag, 'Tag'] : FOLDER_ICONS[folder];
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
        selectedKeys={[keyOf(folder, tagId)]}
        onAction={(key) => onChoose(choiceOf(String(key)))}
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The top of the list pane: the open folder's name (the column beside it changes it), or the compact folder menu. */
export function ListPaneTop({ compact, ...props }: FolderProps & { compact: boolean }) {
  const name = useFolderName(props);
  return (
    <div
      data-part="folder-top"
      className={cn(
        'flex min-h-11 shrink-0 items-center border-b border-[var(--color-line)]',
        compact ? 'px-1.5' : 'px-3',
      )}
    >
      {compact ? (
        <FolderMenu {...props} name={name} />
      ) : (
        <h2
          dir="auto"
          className="truncate text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]"
        >
          {name}
        </h2>
      )}
    </div>
  );
}
