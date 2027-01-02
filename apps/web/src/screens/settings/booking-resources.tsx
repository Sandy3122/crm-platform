// Booking setup, part two (M15-DEL-UI3): the bookable resources (a person, a room, a chair) and the resource types.
// API: GET/POST /v1/scheduling/resources, PATCH /v1/scheduling/resources/{id} (name and type; `If-Match` from the row's
// version; a resource keeps its Location), GET/POST /v1/scheduling/resource-types (a type has no rename), and the shared
// Delete dialog. A resource that was ever booked cannot be deleted (its bookings stay true): the dialog says so. The
// services it may do pass to the resource picked. A type's resources move to the type picked.
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type RefObject, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { DeleteDialog } from '@/records/delete-dialog';
import { EmptyPlace } from '@/records/display';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import {
  QUIET,
  type Resource,
  type ResourceType,
  SCHEDULING,
  useAllResources,
  useResourceTypes,
} from './booking-data';
import { etagOfVersion } from './choice-rules';
import { settingDeletion } from './setting-delete';

const byName = <T extends { name: string }>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) => a.name.localeCompare(b.name));

const tableProps = <T,>(rows: T[]) => ({
  pagination: {
    pageIndex: 0,
    pageSize: Math.max(rows.length, 1),
    total: rows.length,
    onPageChange: () => {},
  },
  showPagination: false,
  maxBodyHeight: '50svh',
  density: 'compact' as const,
});

function DeleteButton({ name, onPress }: { name: string; onPress: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onPress={onPress}
      aria-label={t('settings.booking.delete.named', 'Delete {name}', { name })}
    >
      <Icon icon={Trash2} name="Trash2" className="size-4" />
      {t('settings.booking.delete', 'Delete')}
    </Button>
  );
}

interface ResourceBody {
  name?: string;
  location_id?: string;
  resource_type_id?: string | null;
}

function ResourceForm({
  row,
  types,
  onClose,
  onSaved,
}: {
  row?: Resource;
  types: readonly ResourceType[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const locations = useLocationsQuery();
  const [name, setName] = useState(row?.name ?? '');
  const [location, setLocation] = useState(NONE);
  const [type, setType] = useState(row?.resource_type_id ?? NONE);
  const [problems, setProblems] = useState<{ name?: string; nothing?: string }>({});
  const write = useWrite<ResourceBody, Resource>({
    resource: SCHEDULING,
    ...(row ? { recordId: row.id, etag: etagOfVersion(row.version) } : {}),
    deferRefresh: true,
    place: (field) =>
      field === 'name' || field === 'location_id' || field === 'resource_type_id' ? field : null,
    send: (body, h) =>
      row
        ? api().PATCH('/v1/scheduling/resources/{id}', {
            params: {
              path: { id: row.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body,
          })
        : api().POST('/v1/scheduling/resources', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: {
              name: body.name ?? '',
              ...(body.location_id ? { location_id: body.location_id } : {}),
              ...(body.resource_type_id ? { resource_type_id: body.resource_type_id } : {}),
            },
          }),
  });
  const typeOptions: SelectOption[] = [
    { id: NONE, label: t('settings.booking.resource.noType', 'No type') },
    ...byName(types).map((r) => ({ id: r.id, label: r.name })),
  ];
  const submit = async () => {
    if (!name.trim()) {
      setProblems({ name: t('settings.booking.resource.nameRequired', 'Enter a name for the resource.') });
      return;
    }
    const typeId = type === NONE ? null : type;
    const body: ResourceBody = row
      ? {
          ...(name.trim() !== row.name ? { name: name.trim() } : {}),
          ...(typeId !== row.resource_type_id ? { resource_type_id: typeId } : {}),
        }
      : {
          name: name.trim(),
          ...(location === NONE ? {} : { location_id: location }),
          ...(typeId ? { resource_type_id: typeId } : {}),
        };
    if (Object.keys(body).length === 0) {
      setProblems({ nothing: t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') });
      return;
    }
    setProblems({});
    if (await write.submit(body)) onSaved();
  };
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problems.nothing ?? null }}
      submitLabel={row ? t('form.save', 'Save changes') : t('settings.booking.resource.add', 'Add resource')}
      pendingLabel={row ? t('form.saving', 'Saving…') : t('settings.booking.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('settings.booking.resource.name', 'Name')}
        description={t('settings.booking.resource.name.help', 'A person, a room or a piece of equipment.')}
        value={name}
        onChange={(v) => {
          setName(v);
          setProblems({});
        }}
        error={problems.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input maxLength={120} />
      </FormField>
      {row ? (
        <p className={QUIET}>
          {t(
            'settings.booking.resource.locationKept',
            'Its Location cannot be changed here. To move it, add a new resource at the other Location.',
          )}
        </p>
      ) : (
        <SelectField
          name="location_id"
          label={t('settings.booking.resource.location', 'Location')}
          description={t(
            'settings.booking.resource.location.help',
            'Leave it on “No fixed Location” for a person who works at more than one.',
          )}
          value={location}
          options={[
            { id: NONE, label: t('settings.booking.resource.anyLocation', 'No fixed Location') },
            ...byName(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
          ]}
          onChange={setLocation}
        />
      )}
      <SelectField
        name="resource_type_id"
        label={t('settings.booking.resource.type', 'Type')}
        value={type}
        options={typeOptions}
        onChange={(v) => {
          setType(v);
          setProblems({});
        }}
      />
    </SheetForm>
  );
}

function ResourceDelete({
  row,
  rows,
  focusAfter,
}: {
  row: Resource;
  rows: readonly Resource[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('booking-resources');
  return (
    <>
      <DeleteButton name={row.name} onPress={() => setOpen(true)} />
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={row.name}
        thing={t('settings.booking.resource.thing', 'resource')}
        resource={SCHEDULING}
        usage={{ key: ['booking-resources', row.id], load: () => calls.usage(row.id) }}
        remove={(h) => calls.remove(row.id, h)}
        move={{
          label: t('settings.booking.resource.moveTo', 'Give its services to'),
          options: byName(rows.filter((r) => r.id !== row.id)).map((r) => ({ id: r.id, label: r.name })),
          send: (to, _extra, h) => calls.move(row.id, to, h),
        }}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

export function ResourcesSection() {
  const query = useAllResources();
  const types = useResourceTypes();
  const locations = useLocationsQuery();
  const rows = useMemo(() => byName(query.data?.rows ?? []), [query.data]);
  const typeName = useMemo(() => new Map((types.data?.rows ?? []).map((r) => [r.id, r.name])), [types.data]);
  const placeName = useMemo(
    () => new Map((locations.data ?? []).map((l) => [l.id, l.name])),
    [locations.data],
  );
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = rows.find((r) => r.id === editingId);
  const addRef = useRef<HTMLButtonElement>(null);
  const add = t('settings.booking.resource.add', 'Add resource');
  const columns = useMemo<ColumnDef<Resource>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (r) => r.name,
        header: t('settings.booking.col.name', 'Name'),
        cell: ({ row }) => (
          <span className="block max-w-[32ch] whitespace-normal wrap-anywhere font-medium text-[var(--color-ink)]">
            {row.original.name}
          </span>
        ),
      },
      {
        id: 'location',
        accessorFn: (r) => (r.location_id ? (placeName.get(r.location_id) ?? '') : ''),
        header: t('settings.booking.col.location', 'Location'),
        cell: ({ row }) =>
          row.original.location_id ? (
            (placeName.get(row.original.location_id) ?? null)
          ) : (
            <span className={QUIET}>{t('settings.booking.resource.anyLocation', 'No fixed Location')}</span>
          ),
      },
      {
        id: 'type',
        accessorFn: (r) => (r.resource_type_id ? (typeName.get(r.resource_type_id) ?? '') : ''),
        header: t('settings.booking.col.type', 'Type'),
        cell: ({ row }) =>
          row.original.resource_type_id ? (
            (typeName.get(row.original.resource_type_id) ?? null)
          ) : (
            <span className={QUIET}>{t('settings.booking.resource.noType', 'No type')}</span>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.booking.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => (
          <div className="flex items-start justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              onPress={() => setEditingId(row.original.id)}
              aria-label={t('settings.booking.edit.named', 'Edit {name}', { name: row.original.name })}
            >
              <Icon icon={Pencil} name="Pencil" className="size-4" />
              {t('settings.booking.edit', 'Edit')}
            </Button>
            <ResourceDelete row={row.original} rows={rows} focusAfter={addRef} />
          </div>
        ),
      },
    ],
    [rows, typeName, placeName],
  );
  return (
    <RecordSection
      title={t('settings.booking.resources.title', 'Resources')}
      description={t(
        'settings.booking.resources.description',
        'Who or what a {booking} is made with: a person, a room, a chair.',
        { booking: lower(entityLabel('booking', 'one')) },
      )}
      action={
        query.status === 'error' ? undefined : (
          <Button ref={addRef} variant="outline" size="sm" onPress={() => setCreating(true)}>
            <Icon icon={Plus} name="Plus" className="size-4" />
            {add}
          </Button>
        )
      }
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Plus}
            iconName="Plus"
            title={t('settings.booking.resources.empty.title', 'No resources yet')}
            description={t(
              'settings.booking.resources.empty.description',
              'Add the people and rooms that {bookings} are made with.',
              { bookings: lower(entityLabel('booking', 'many')) },
            )}
          />
        }
      >
        <DataTable
          aria-label={t('settings.booking.resources.title', 'Resources')}
          columns={columns}
          data={rows}
          getRowId={(r) => r.id}
          {...tableProps(rows)}
        />
      </RecordList>
      <FormSheet open={creating} onClose={() => setCreating(false)} title={add} fields={3}>
        <ResourceForm
          types={types.data?.rows ?? []}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            toast(t('settings.booking.resource.added', 'Resource added'));
          }}
        />
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.booking.resource.edit.title', 'Edit resource')}
        fields={2}
      >
        {editing ? (
          <ResourceForm
            row={editing}
            types={types.data?.rows ?? []}
            onClose={() => setEditingId(null)}
            onSaved={() => {
              setEditingId(null);
              toast(t('settings.booking.resource.saved', 'Resource saved'));
            }}
          />
        ) : null}
      </FormSheet>
    </RecordSection>
  );
}

function TypeForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | undefined>();
  const write = useWrite<{ name: string }, ResourceType>({
    resource: SCHEDULING,
    place: (field) => (field === 'name' ? field : null),
    send: (body, h) =>
      api().POST('/v1/scheduling/resource-types', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });
  const submit = async () => {
    if (!name.trim()) {
      setProblem(t('settings.booking.type.nameRequired', 'Enter a name for the type.'));
      return;
    }
    if (await write.submit({ name: name.trim() })) onSaved();
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('settings.booking.type.add', 'Add type')}
      pendingLabel={t('settings.booking.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => {}}
    >
      <FormField
        name="name"
        label={t('settings.booking.type.name', 'Name')}
        description={t('settings.booking.type.name.help', 'For example Doctor, Hygienist or Treatment room.')}
        value={name}
        onChange={(v) => {
          setName(v);
          setProblem(undefined);
        }}
        error={problem}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input maxLength={120} />
      </FormField>
    </SheetForm>
  );
}

function TypeDelete({
  row,
  rows,
  focusAfter,
}: {
  row: ResourceType;
  rows: readonly ResourceType[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('resource-types');
  return (
    <>
      <DeleteButton name={row.name} onPress={() => setOpen(true)} />
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={row.name}
        thing={t('settings.booking.type.thing', 'resource type')}
        resource={SCHEDULING}
        usage={{ key: ['resource-types', row.id], load: () => calls.usage(row.id) }}
        remove={(h) => calls.remove(row.id, h)}
        move={{
          options: rows.filter((r) => r.id !== row.id).map((r) => ({ id: r.id, label: r.name })),
          send: (to, _extra, h) => calls.move(row.id, to, h),
        }}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

export function ResourceTypesSection() {
  const query = useResourceTypes();
  const rows = useMemo(() => byName(query.data?.rows ?? []), [query.data]);
  const [creating, setCreating] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const add = t('settings.booking.type.add', 'Add type');
  const columns = useMemo<ColumnDef<ResourceType>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (r) => r.name,
        header: t('settings.booking.col.name', 'Name'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.name}</span>,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.booking.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => (
          <div className="flex justify-end">
            <TypeDelete row={row.original} rows={rows} focusAfter={addRef} />
          </div>
        ),
      },
    ],
    [rows],
  );
  return (
    <RecordSection
      title={t('settings.booking.types.title', 'Resource types')}
      description={t(
        'settings.booking.types.description',
        'Kinds of resource, so a service can be limited to one kind. A type cannot be renamed: add a new one and delete the old.',
      )}
      action={
        query.status === 'error' ? undefined : (
          <Button ref={addRef} variant="outline" size="sm" onPress={() => setCreating(true)}>
            <Icon icon={Plus} name="Plus" className="size-4" />
            {add}
          </Button>
        )
      }
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Plus}
            iconName="Plus"
            title={t('settings.booking.types.empty.title', 'No resource types yet')}
            description={t(
              'settings.booking.types.empty.description',
              'Types are optional. Add one when some services need a certain kind of resource.',
            )}
          />
        }
      >
        <DataTable
          aria-label={t('settings.booking.types.title', 'Resource types')}
          columns={columns}
          data={rows}
          getRowId={(r) => r.id}
          {...tableProps(rows)}
        />
      </RecordList>
      <FormSheet open={creating} onClose={() => setCreating(false)} title={add} fields={1}>
        <TypeForm
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            toast(t('settings.booking.type.added', 'Resource type added'));
          }}
        />
      </FormSheet>
    </RecordSection>
  );
}
