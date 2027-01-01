// The folder column of the inbox (M15-IX, owner 2027-01-01): All, Unassigned, Assigned to me, Mentions, Pinned, Open and
// Resolved, each with its count (GET /v1/conversations/counts, the caller's own Locations only; a count at the cap reads
// "999+"), then the business's chat tags as a filter. A folder is a link-like button list (aria-current marks the open
// one), not tabs: the tabs inside the list pane still narrow the folder. On a phone the column is a row of chips.

import type { LucideIcon } from 'lucide-react';
import { AtSign, CircleCheck, Inbox, MessageCircle, Pin, Tag, UserRound, UserRoundX } from 'lucide-react';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { num, t } from '@/records/t';
import { type Counts, FOLDERS, type Folder, useChatTags, useCounts } from './inbox-data';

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
  folder,
  tagId,
  onFolder,
  onTag,
}: {
  folder: Folder;
  tagId: string | null;
  onFolder: (next: Folder) => void;
  onTag: (next: string | null) => void;
}) {
  const counts = useCounts();
  const tags = useChatTags();
  const live = (tags.data ?? []).filter((tag) => !tag.retired);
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
                aria-current={folder === f && !tagId ? 'true' : undefined}
                onClick={() => {
                  onTag(null);
                  onFolder(f);
                }}
                className={cn(ITEM, folder === f && !tagId && CURRENT)}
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
      {live.length > 0 ? (
        <div className="flex gap-1 md:mt-3 md:flex-col">
          <p className="hidden px-2.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-[color:var(--color-muted)] md:block">
            {t('inbox.folder.tags', 'Tags')}
          </p>
          <ul className="flex gap-1 md:flex-col">
            {live.map((tag) => (
              <li key={tag.id} className="shrink-0">
                <button
                  type="button"
                  data-tag-filter={tag.id}
                  aria-current={tagId === tag.id ? 'true' : undefined}
                  onClick={() => {
                    onFolder('all');
                    onTag(tagId === tag.id ? null : tag.id);
                  }}
                  className={cn(ITEM, tagId === tag.id && CURRENT)}
                >
                  <Icon icon={Tag} name="Tag" className="size-4 shrink-0 text-[var(--color-muted)]" />
                  <span className="min-w-0 flex-1 truncate">{tag.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </nav>
  );
}
