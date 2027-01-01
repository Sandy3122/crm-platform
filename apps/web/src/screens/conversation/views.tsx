// Saved views in the inbox (M15-IX-6): the folder column lists the person's own views and the shared ones (GET /v1/saved-views,
// entity_type conversation). Pressing one applies its filters; "Save view" names the filters applied now (a folder, a team, a
// chat tag and the list's tab); the owner of a view renames or deletes it from its menu. A view keeps ids and fixed words only,
// never search words, and each person who uses a shared view still sees only the chats they may see.
import { Bookmark, EllipsisVertical, Plus } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { FormSheet } from '@/records/form-sheet';
import { DeleteViewDialog, EditViewForm, SaveViewForm } from '@/records/saved-view-forms';
import { type SavedView, useSavedViews } from '@/records/saved-views';
import { t } from '@/records/t';
import { FILTERS, type Filter } from './data';
import { FOLDERS, type Folder } from './inbox-data';

/** What the inbox list is narrowed by: the tab of the list pane and the folder column's folder, chat tag and team. */
export interface InboxFilters {
  filter: Filter;
  folder: Folder;
  tagId: string | null;
  teamId: string | null;
}

export const NO_FILTERS: InboxFilters = { filter: 'all', folder: 'all', tagId: null, teamId: null };

/** The filters as the list route names them (GET /v1/conversations), which is what the API stores. */
export function toViewFilters(f: InboxFilters): Record<string, string> {
  return {
    ...(f.folder !== 'all' ? { folder: f.folder } : {}),
    ...(f.tagId ? { tag_id: f.tagId } : {}),
    ...(f.teamId ? { team_id: f.teamId } : {}),
    ...(f.filter !== 'all' ? { [f.filter]: 'true' } : {}),
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** A stored view read back; a key this screen does not draw (a `status` only) maps to the nearest folder. */
export function fromViewFilters(filters: Record<string, unknown>): InboxFilters {
  const folder = FOLDERS.find((f) => f !== 'all' && f === filters.folder);
  const status = filters.status;
  const tab = FILTERS.find((f) => f !== 'all' && filters[f] === 'true');
  return {
    folder: folder ?? (status === 'open' ? 'open' : status === 'closed' ? 'resolved' : 'all'),
    tagId: str(filters.tag_id),
    teamId: str(filters.team_id),
    filter: tab ?? 'all',
  };
}

export const sameFilters = (a: InboxFilters, b: InboxFilters): boolean =>
  a.filter === b.filter && a.folder === b.folder && a.tagId === b.tagId && a.teamId === b.teamId;

const ITEM =
  'flex w-full min-w-0 items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-start text-[length:var(--text-sm)] text-[color:var(--color-ink)] transition-colors duration-[var(--duration-fast)] hover:bg-[var(--color-canvas)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]';

const shareLabel = () => t('inbox.views.share', 'Share with everyone who can see the inbox');

function OwnMenu({ view }: { view: SavedView }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <DropdownMenu>
        <Button
          size="sm"
          variant="ghost"
          className="size-7 shrink-0 px-0"
          aria-label={t('inbox.views.menu', 'Change {name}', { name: view.name })}
        >
          <Icon icon={EllipsisVertical} name="EllipsisVertical" className="size-4" />
        </Button>
        <DropdownMenuContent
          aria-label={t('inbox.views.menu', 'Change {name}', { name: view.name })}
          placement="bottom end"
          onAction={(key) => (key === 'rename' ? setEditing(true) : setDeleting(true))}
        >
          <DropdownMenuItem id="rename">{t('inbox.views.rename', 'Rename or share')}</DropdownMenuItem>
          <DropdownMenuItem id="delete">{t('inbox.views.delete', 'Delete')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('settings.views.edit.title', 'Edit view')}
        description={t(
          'settings.views.edit.description',
          'Only the name and who can use it change. The filters stay as they are.',
        )}
      >
        <EditViewForm view={view} shareLabel={shareLabel()} onClose={() => setEditing(false)} />
      </FormSheet>
      <DeleteViewDialog
        view={view}
        open={deleting}
        onClose={() => setDeleting(false)}
        description={t(
          'inbox.views.delete.description',
          'The view is removed for everyone it is shared with. The chats themselves are not changed.',
        )}
      />
    </>
  );
}

export function InboxViews({
  current,
  me,
  onApply,
}: {
  current: InboxFilters;
  /** the caller's Membership id: only the owner of a view may change it */
  me: string | null;
  onApply: (next: InboxFilters) => void;
}) {
  const views = useSavedViews('conversation');
  const [saving, setSaving] = useState(false);
  const list = views.data ?? [];
  const matching = list.find((v) => sameFilters(fromViewFilters(v.filters), current));
  const narrowed = !sameFilters(current, NO_FILTERS);
  if (views.isError || (list.length === 0 && !narrowed)) return null;
  return (
    <div className="flex gap-1 md:mt-3 md:flex-col">
      <p className="hidden px-2.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-[color:var(--color-muted)] md:block">
        {t('inbox.views.title', 'Views')}
      </p>
      <ul className="flex gap-1 md:flex-col">
        {list.map((v) => (
          <li key={v.id} className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-view={v.id}
              aria-current={matching?.id === v.id ? 'true' : undefined}
              onClick={() => onApply(fromViewFilters(v.filters))}
              className={cn(ITEM, matching?.id === v.id && 'bg-[var(--color-canvas)] font-medium')}
            >
              <Icon icon={Bookmark} name="Bookmark" className="size-4 shrink-0 text-[var(--color-muted)]" />
              <span className="min-w-0 flex-1 truncate">{v.name}</span>
            </button>
            {me !== null && v.owner_member_id === me ? <OwnMenu view={v} /> : null}
          </li>
        ))}
        {narrowed && !matching ? (
          <li className="shrink-0">
            <button type="button" data-action="save-view" onClick={() => setSaving(true)} className={ITEM}>
              <Icon icon={Plus} name="Plus" className="size-4 shrink-0 text-[var(--color-muted)]" />
              <span className="min-w-0 flex-1 truncate">{t('inbox.views.save', 'Save view')}</span>
            </button>
          </li>
        ) : null}
      </ul>
      <FormSheet
        open={saving}
        onClose={() => setSaving(false)}
        title={t('leads.views.save.title', 'Save this view')}
        description={t(
          'inbox.views.save.description',
          'Saves the folder, team, tag and tab applied now. Each person still sees only the chats they may see.',
        )}
      >
        <SaveViewForm
          entity="conversation"
          filters={toViewFilters(current)}
          shareLabel={shareLabel()}
          onClose={() => setSaving(false)}
        />
      </FormSheet>
    </div>
  );
}
