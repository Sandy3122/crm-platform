// Saved views in the inbox (M15-IX-6): the folder column (and the compact folder menu) lists the person's own views and the
// shared ones (GET /v1/saved-views, entity_type conversation) as one more section of its list; choosing one applies its
// filters. The views menu at the top of the list pane saves the filters applied now ("Save view") and lets the owner of a
// view rename, share or delete it. A view keeps ids and fixed words only, never search words, and each person who uses a
// shared view still sees only the chats they may see.
import { Bookmark } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { FormSheet } from '@/records/form-sheet';
import { DeleteViewDialog, EditViewForm, SaveViewForm } from '@/records/saved-view-forms';
import { type SavedView, useSavedViews } from '@/records/saved-views';
import { t } from '@/records/t';
import { FOLDERS, type Folder } from './data';

/** What the inbox list is narrowed by: the folder column's folder, chat tag and team (a view may hold more than one). */
export interface InboxFilters {
  folder: Folder;
  tagId: string | null;
  teamId: string | null;
}

export const NO_FILTERS: InboxFilters = { folder: 'all', tagId: null, teamId: null };

/** Held and Needs reply are list flags, not server folders: a view stores them the way the list route names them. */
const FLAG_FOLDERS = ['held', 'needs_reply'] as const;

/** The filters as the list route names them (GET /v1/conversations), which is what the API stores. */
export function toViewFilters(f: InboxFilters): Record<string, string> {
  const flag = (FLAG_FOLDERS as readonly string[]).includes(f.folder);
  return {
    ...(f.folder !== 'all' ? (flag ? { [f.folder]: 'true' } : { folder: f.folder }) : {}),
    ...(f.tagId ? { tag_id: f.tagId } : {}),
    ...(f.teamId ? { team_id: f.teamId } : {}),
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * A stored view read back. A key this screen does not draw maps to the nearest folder (`status` open or closed, the flags
 * `mine` and `unassigned`); a view that names a folder and a flag keeps the folder.
 */
export function fromViewFilters(filters: Record<string, unknown>): InboxFilters {
  const named = FOLDERS.find((f) => f !== 'all' && f === filters.folder);
  const flagged = ['held', 'needs_reply', 'mine', 'unassigned'].find(
    (k) => filters[k] === 'true' || filters[k] === true,
  );
  const status = filters.status;
  return {
    folder:
      named ??
      (flagged as Folder | undefined) ??
      (status === 'open' ? 'open' : status === 'closed' ? 'resolved' : 'all'),
    tagId: str(filters.tag_id),
    teamId: str(filters.team_id),
  };
}

export const sameFilters = (a: InboxFilters, b: InboxFilters): boolean =>
  a.folder === b.folder && a.tagId === b.tagId && a.teamId === b.teamId;

/** The person's own views and the shared ones, and the one (if any) that the filters applied now are exactly. */
export function useInboxViews(current: InboxFilters) {
  const views = useSavedViews('conversation');
  const list: SavedView[] = views.isError ? [] : (views.data ?? []);
  const matching = list.find((v) => sameFilters(fromViewFilters(v.filters), current));
  return { list, matching, narrowed: !sameFilters(current, NO_FILTERS) };
}

const shareLabel = () => t('inbox.views.share', 'Share with everyone who can see the inbox');

/**
 * The views menu of the list pane's top: "Save view" for the filters applied now, and, for each view the person owns, a way
 * to rename or share it and a way to delete it. Nothing is drawn when there is nothing to do.
 */
export function ViewsMenu({ current, me }: { current: InboxFilters; me: string | null }) {
  const { list, matching, narrowed } = useInboxViews(current);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<SavedView | null>(null);
  const [deleting, setDeleting] = useState<SavedView | null>(null);
  const own = me === null ? [] : list.filter((v) => v.owner_member_id === me);
  const canSave = narrowed && !matching;
  if (!canSave && own.length === 0) return null;
  const onAction = (key: unknown) => {
    const k = String(key);
    if (k === 'save') setSaving(true);
    else if (k.startsWith('rename:')) setEditing(own.find((v) => v.id === k.slice(7)) ?? null);
    else if (k.startsWith('delete:')) setDeleting(own.find((v) => v.id === k.slice(7)) ?? null);
  };
  return (
    <>
      <DropdownMenu>
        <Button
          size="sm"
          variant="ghost"
          data-action="views-menu"
          className="size-8 shrink-0 px-0"
          aria-label={t('inbox.views.manage', 'Saved views')}
        >
          <Icon icon={Bookmark} name="Bookmark" className="size-4" />
        </Button>
        <DropdownMenuContent
          aria-label={t('inbox.views.manage', 'Saved views')}
          placement="bottom end"
          onAction={onAction}
        >
          {canSave ? (
            <DropdownMenuItem id="save" data-action="save-view">
              {t('inbox.views.save', 'Save view')}
            </DropdownMenuItem>
          ) : null}
          {own.length > 0 ? (
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('inbox.views.renameGroup', 'Rename or share')}</DropdownMenuLabel>
              {own.map((v) => (
                <DropdownMenuItem key={v.id} id={`rename:${v.id}`} textValue={v.name}>
                  <span dir="auto">{v.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ) : null}
          {own.length > 0 ? (
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('inbox.views.deleteGroup', 'Delete')}</DropdownMenuLabel>
              {own.map((v) => (
                <DropdownMenuItem key={v.id} id={`delete:${v.id}`} textValue={v.name} destructive>
                  <span dir="auto">{v.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <FormSheet
        open={saving}
        onClose={() => setSaving(false)}
        title={t('leads.views.save.title', 'Save this view')}
        description={t(
          'inbox.views.save.description',
          'Saves the folder, team and chat tag applied now. Each person still sees only the chats they may see.',
        )}
      >
        <SaveViewForm
          entity="conversation"
          filters={toViewFilters(current)}
          shareLabel={shareLabel()}
          onClose={() => setSaving(false)}
        />
      </FormSheet>
      <FormSheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={t('settings.views.edit.title', 'Edit view')}
        description={t(
          'settings.views.edit.description',
          'Only the name and who can use it change. The filters stay as they are.',
        )}
      >
        {editing ? (
          <EditViewForm view={editing} shareLabel={shareLabel()} onClose={() => setEditing(null)} />
        ) : null}
      </FormSheet>
      {deleting ? (
        <DeleteViewDialog
          view={deleting}
          open
          onClose={() => setDeleting(null)}
          description={t(
            'inbox.views.delete.description',
            'The view is removed for everyone it is shared with. The chats themselves are not changed.',
          )}
        />
      ) : null}
    </>
  );
}
