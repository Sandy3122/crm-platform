// The folder column of the inbox (M15-IX, owner 2027-01-01): All, Unassigned, Assigned to me, Mentions, Pinned, Open and
// Resolved, each with its count (GET /v1/conversations/counts, the caller's own Locations only; a count at the cap reads
// "999+"), then the business's chat tags as a filter. A folder is a link-like button list (aria-current marks the open
// one), not tabs: the tabs inside the list pane still narrow the folder. On a phone the column is a row of chips.
// M15-IX-6: the business's teams as a filter too, and the saved views (the person's own and the shared ones) below them.

import type { LucideIcon } from 'lucide-react';
import {
  AtSign,
  CircleCheck,
  Inbox,
  MessageCircle,
  Pin,
  Tag,
  UserRound,
  UserRoundX,
  UsersRound,
} from 'lucide-react';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { num, t } from '@/records/t';
import { type Counts, FOLDERS, type Folder, useChatTags, useCounts, useTeams } from './inbox-data';
import { type InboxFilters, InboxViews } from './views';

const FOLDER_WORDS: Record<Folder, () => string> = {
  all: () => t('inbox.folder.all', 'All chats'),
  unassigned: () => t('inbox.folder.unassigned', 'Unassigned'),
  mine: () => t('inbox.folder.mine', 'Assigned to me'),
  mentions: () => t('inbox.folder.mentions', 'Mentions'),
  pinned: () => t('inbox.folder.pinned', 'Pinned'),
  open: () => t('inbox.folder.open', 'Open'),
  resolved: () => t('inbox.folder.resolved', 'Resolved'),
};

const FOLDER_ICONS: Record<Folder, [LucideIcon, string]> = {
  all: [Inbox, 'Inbox'],
  unassigned: [UserRoundX, 'UserRoundX'],
  mine: [UserRound, 'UserRound'],
  mentions: [AtSign, 'AtSign'],
  pinned: [Pin, 'Pin'],
  open: [MessageCircle, 'MessageCircle'],
  resolved: [CircleCheck, 'CircleCheck'],
};

/** "12", or "999+" at the cap; nothing for All (it has no count) or while the counts are not known. */
function countOf(counts: Counts | undefined, folder: Folder): string | null {
  if (!counts || folder === 'all') return null;
  const n = counts[folder];
  return n >= counts.cap ? t('inbox.folder.capped', '{count}+', { count: num(counts.cap) }) : num(n);
}

const ITEM =
  'flex w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-start text-[length:var(--text-sm)] text-[color:var(--color-ink)] transition-colors duration-[var(--duration-fast)] hover:bg-[var(--color-canvas)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]';
const CURRENT = 'bg-[var(--color-canvas)] font-medium';

export function FolderColumn({
  current,
  me,
  onChange,
}: {
  current: InboxFilters;
  me: string | null;
  onChange: (next: InboxFilters) => void;
}) {
  const counts = useCounts();
  const tags = useChatTags();
  const teams = useTeams();
  const live = (tags.data ?? []).filter((tag) => !tag.retired);
  const { folder, tagId, teamId } = current;
  const plain = !tagId && !teamId;
  // a folder, a tag and a team are one choice each: picking one clears the other two (the list pane's tab stays)
  const pick = (next: Partial<Pick<InboxFilters, 'folder' | 'tagId' | 'teamId'>>) =>
    onChange({ filter: current.filter, folder: 'all', tagId: null, teamId: null, ...next });
  return (
    <nav
      aria-label={t('inbox.folders', 'Folders')}
      className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-line)] p-2 md:w-52 md:flex-col md:overflow-y-auto md:border-b-0 md:border-e"
    >
      <ul className="flex gap-1 md:flex-col">
        {FOLDERS.map((f) => {
          const [icon, iconName] = FOLDER_ICONS[f];
          const count = countOf(counts.data, f);
          return (
            <li key={f} className="shrink-0">
              <button
                type="button"
                data-folder={f}
                aria-current={folder === f && plain ? 'true' : undefined}
                onClick={() => pick({ folder: f })}
                className={cn(ITEM, folder === f && plain && CURRENT)}
              >
                <Icon icon={icon} name={iconName} className="size-4 shrink-0 text-[var(--color-muted)]" />
                <span className="min-w-0 flex-1 truncate">{FOLDER_WORDS[f]()}</span>
                {count === null ? null : (
                  <span className="tabular-nums text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
                    {count}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <Group
        title={t('inbox.folder.teams', 'Teams')}
        items={(teams.data ?? []).map((team) => ({ id: team.id, label: team.name }))}
        icon={[UsersRound, 'UsersRound']}
        attr="data-team-filter"
        chosen={teamId}
        onPick={(id) => pick({ teamId: teamId === id ? null : id })}
      />
      <Group
        title={t('inbox.folder.tags', 'Tags')}
        items={live.map((tag) => ({ id: tag.id, label: tag.label }))}
        icon={[Tag, 'Tag']}
        attr="data-tag-filter"
        chosen={tagId}
        onPick={(id) => pick({ tagId: tagId === id ? null : id })}
      />
      <InboxViews current={current} me={me} onApply={onChange} />
    </nav>
  );
}

/** A titled list of filters (the teams, the chat tags): pressing the chosen one again takes it off. */
function Group({
  title,
  items,
  icon,
  attr,
  chosen,
  onPick,
}: {
  title: string;
  items: { id: string; label: string }[];
  icon: [LucideIcon, string];
  attr: 'data-team-filter' | 'data-tag-filter';
  chosen: string | null;
  onPick: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex gap-1 md:mt-3 md:flex-col">
      <p className="hidden px-2.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-[color:var(--color-muted)] md:block">
        {title}
      </p>
      <ul className="flex gap-1 md:flex-col">
        {items.map((item) => (
          <li key={item.id} className="shrink-0">
            <button
              type="button"
              {...{ [attr]: item.id }}
              aria-current={chosen === item.id ? 'true' : undefined}
              onClick={() => onPick(item.id)}
              className={cn(ITEM, chosen === item.id && CURRENT)}
            >
              <Icon icon={icon[0]} name={icon[1]} className="size-4 shrink-0 text-[var(--color-muted)]" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
