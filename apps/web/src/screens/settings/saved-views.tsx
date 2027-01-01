// Settings > Data > Saved views (UI1-07). API: GET/PATCH/DELETE /v1/saved-views. Lists the Lead views the person can
// use (their own and shared ones), and lets the owner rename, share or unshare, and delete. A view keeps FILTERS only:
// the API cannot store columns or a default view yet (contract change first), so there is no column chooser. Only the
// owner can change or delete a view (anyone else is answered "not found" by the API); the buttons show for everyone,
// because the client does not know the owner, and a refusal is said in words (same rule as the other Settings pages).
import { Bookmark, Pencil, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { FormSheet } from '@/records/form-sheet';
import { useStages } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { DeleteViewDialog, EditViewForm } from '@/records/saved-view-forms';
import { type SavedView, useSavedViews } from '@/records/saved-views';
import { lower, t } from '@/records/t';
import { sourceLabel } from '../lead/shared';
import { fromView } from '../lead/views';
import { SettingsPage } from './frame';

/** "Won · Stage: Booked · Source: Website", or "No filters". Names come from the lookups, never from the view. */
export function describeFilters(
  view: Pick<SavedView, 'filters'>,
  stageName: (id: string) => string | undefined,
): string {
  const f = fromView(view);
  const parts = [
    f.outcome ? outcomeWord(f.outcome) : null,
    f.stageId
      ? t('settings.views.filter.stage', 'Stage: {name}', {
          name: stageName(f.stageId) ?? t('leads.stage.unknown', 'Unknown stage'),
        })
      : null,
    f.source ? t('settings.views.filter.source', 'Source: {name}', { name: sourceLabel(f.source) }) : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(' · ') : t('settings.views.filter.none', 'No filters');
}

function RowActions({ view }: { view: SavedView }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const leads = lower(entityLabel('inquiry', 'many'));
  return (
    <div className="flex items-center justify-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setEditing(true)}
        aria-label={t('settings.views.edit.named', 'Edit {name}', { name: view.name })}
      >
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('settings.views.edit', 'Edit')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setDeleting(true)}
        aria-label={t('settings.views.delete.named', 'Delete {name}', { name: view.name })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.views.delete', 'Delete')}
      </Button>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('settings.views.edit.title', 'Edit view')}
        description={t(
          'settings.views.edit.description',
          'Only the name and who can use it change. The filters stay as they are.',
        )}
      >
        <EditViewForm
          view={view}
          shareLabel={t('settings.views.share', 'Share with everyone who can see {leads}', { leads })}
          onClose={() => setEditing(false)}
        />
      </FormSheet>
      <DeleteViewDialog
        view={view}
        open={deleting}
        onClose={() => setDeleting(false)}
        description={t(
          'settings.views.delete.description',
          'The view is removed for everyone it is shared with. The {leads} themselves are not changed.',
          { leads },
        )}
      />
    </div>
  );
}

export function Component() {
  const query = useSavedViews('inquiry');
  const stages = useStages();
  const rows = useMemo(
    () => [...(query.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [query.data],
  );
  const columns = useMemo<ColumnDef<SavedView>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (v) => v.name,
        header: t('settings.views.col.name', 'Name'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.name}</span>,
      },
      {
        id: 'filters',
        header: t('settings.views.col.filters', 'Filters'),
        enableSorting: false,
        cell: ({ row }) => describeFilters(row.original, stages.nameOf),
      },
      {
        id: 'visibility',
        accessorFn: (v) => v.shared,
        header: t('settings.views.col.visibility', 'Who can use it'),
        cell: ({ row }) =>
          row.original.shared ? (
            <Badge variant="outline">{t('settings.views.shared', 'Shared')}</Badge>
          ) : (
            <Badge variant="secondary">{t('settings.views.private', 'Only the owner')}</Badge>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.views.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => <RowActions view={row.original} />,
      },
    ],
    [stages.nameOf],
  );
  return (
    <SettingsPage
      title={t('settings.views.title', 'Saved views')}
      description={t(
        'settings.views.description',
        'Filters you saved on the {leads} list. A shared view is open to everyone who can see {leads}.',
        { leads: lower(entityLabel('inquiry', 'many')) },
      )}
      {...(query.status === 'success' ? { count: rows.length } : {})}
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Bookmark}
            iconName="Bookmark"
            title={t('settings.views.empty.title', 'No saved views yet')}
            description={t(
              'settings.views.empty.description',
              'Apply filters on the {leads} list and choose Save view.',
              { leads: lower(entityLabel('inquiry', 'many')) },
            )}
          />
        }
      >
        <DataTable
          aria-label={t('settings.views.title', 'Saved views')}
          columns={columns}
          data={rows}
          getRowId={(v) => v.id}
          pagination={{
            pageIndex: 0,
            pageSize: Math.max(rows.length, 1),
            total: rows.length,
            onPageChange: () => {},
          }}
          showPagination={false}
          maxBodyHeight="65svh"
          density="compact"
        />
        <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.views.columnsNote',
            'Choosing and ordering columns, and a default view, are not available yet.',
          )}
        </p>
      </RecordList>
    </SettingsPage>
  );
}
