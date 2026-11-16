// Settings > Data > Saved views (UI1-07). API: GET/PATCH/DELETE /v1/saved-views. Lists the Lead views the person can
// use (their own and shared ones), and lets the owner rename, share or unshare, and delete. A view keeps FILTERS only:
// the API cannot store columns or a default view yet (contract change first), so there is no column chooser. Only the
// owner can change or delete a view (anyone else is answered "not found" by the API); the buttons show for everyone,
// because the client does not know the owner, and a refusal is said in words (same rule as the other Settings pages).
import { Bookmark, Pencil, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '@/api/client';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { useStages } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { type SavedView, useSavedViews } from '@/records/saved-views';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { VIEW_NAME_MAX } from '../lead/save-view';
import { sourceLabel } from '../lead/shared';
import { fromView } from '../lead/views';
import { etagOfVersion } from './choice-rules';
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

function EditForm({ view, onClose }: { view: SavedView; onClose: () => void }) {
  const [name, setName] = useState(view.name);
  const [shared, setShared] = useState(view.shared);
  const [nothing, setNothing] = useState(false);
  const write = useWrite<{ name?: string; shared?: boolean }, SavedView>({
    resource: 'saved-views',
    recordId: view.id,
    etag: etagOfVersion(view.version),
    deferRefresh: true,
    place: (field) => (field === 'name' ? 'name' : null),
    send: (body, h) =>
      api().PATCH('/v1/saved-views/{id}', {
        params: {
          path: { id: view.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
  const submit = async () => {
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > VIEW_NAME_MAX) {
      write.errors.applyProblem(
        {
          errors: {
            name: [
              trimmed.length === 0
                ? t('leads.views.name.required', 'Enter a name for this view.')
                : t('leads.views.name.tooLong', 'Use {max} characters or fewer.', {
                    max: String(VIEW_NAME_MAX),
                  }),
            ],
          },
        },
        400,
      );
      return;
    }
    const body = {
      ...(trimmed !== view.name ? { name: trimmed } : {}),
      ...(shared !== view.shared ? { shared } : {}),
    };
    if (Object.keys(body).length === 0) {
      setNothing(true);
      return;
    }
    const done = await write.submit(body);
    if (done) {
      onClose();
      toast(t('settings.views.saved', 'View updated'));
    }
  };
  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={t('form.save', 'Save changes')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('leads.views.name', 'Name')}
        value={name}
        onChange={(v) => {
          setName(v);
          setNothing(false);
        }}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <Checkbox
        isSelected={shared}
        onChange={(v) => {
          setShared(v);
          setNothing(false);
        }}
      >
        {t('settings.views.share', 'Share with everyone who can see {leads}', {
          leads: lower(entityLabel('inquiry', 'many')),
        })}
      </Checkbox>
    </SheetForm>
  );
}

function RowActions({ view }: { view: SavedView }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const remove = useWrite<Record<string, never>, { id: string }>({
    resource: 'saved-views',
    recordId: view.id,
    precondition: 'none',
    place: () => null,
    send: (_body, h) =>
      api().DELETE('/v1/saved-views/{id}', {
        params: { path: { id: view.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });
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
        <EditForm view={view} onClose={() => setEditing(false)} />
      </FormSheet>
      <ConfirmDialog
        open={deleting}
        onClose={() => {
          remove.reset();
          setDeleting(false);
        }}
        title={t('settings.views.delete.title', 'Delete "{name}"?', { name: view.name })}
        description={t(
          'settings.views.delete.description',
          'The view is removed for everyone it is shared with. The {leads} themselves are not changed.',
          { leads: lower(entityLabel('inquiry', 'many')) },
        )}
        confirmLabel={t('settings.views.delete.confirm', 'Delete view')}
        pendingLabel={t('settings.views.deleting', 'Deleting…')}
        destructive
        write={remove}
        onConfirm={() =>
          void remove.submit({}).then((done) => {
            if (done) {
              setDeleting(false);
              toast(t('settings.views.deleted', 'View deleted'));
            }
          })
        }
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
