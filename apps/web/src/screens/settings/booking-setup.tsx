// Settings > Workspace > Booking setup (M15-DEL-UI3, PADR-107 phase 3). What customers can book (services), who or what
// they are booked with (resources) and the kinds of resource (types). API: GET/POST /v1/scheduling/services, PATCH
// /v1/scheduling/services/{id} (`If-Match` from the row's version); the resources and types are in booking-resources.tsx.
// Everything needs `scheduling.manage`; the client has no permissions source, so a refusal is said in words (a 403 list
// shows the not-permitted state).
// Delete is the shared dialog. A service with a booking still to come cannot go (rebook or cancel first, so the customer is
// told); its past and cancelled bookings move to the service picked and keep the old name; a Unite link blocks.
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
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { QUIET, SCHEDULING, type Service, useServices, wholeNumber } from './booking-data';
import { ResourcesSection, ResourceTypesSection } from './booking-resources';
import { etagOfVersion } from './choice-rules';
import { SettingsPage } from './frame';
import { settingDeletion } from './setting-delete';

/** the server's limits (src/modules/scheduling/routes.ts) */
const LIMITS = {
  duration_minutes: [5, 720],
  buffer_before_min: [0, 240],
  buffer_after_min: [0, 240],
  group_capacity: [1, 500],
} as const;
type NumberField = keyof typeof LIMITS;
const NUMBER_FIELDS = Object.keys(LIMITS) as NumberField[];

interface ServiceBody {
  name?: string;
  duration_minutes?: number;
  buffer_before_min?: number;
  buffer_after_min?: number;
  group_capacity?: number;
}

const minutes = (n: number) => t('settings.booking.minutes', '{count} min', { count: num(n) });

function ServiceForm({ row, onClose, onSaved }: { row?: Service; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(row?.name ?? '');
  const [values, setValues] = useState<Record<NumberField, string>>({
    duration_minutes: String(row?.duration_minutes ?? 30),
    buffer_before_min: String(row?.buffer_before_min ?? 0),
    buffer_after_min: String(row?.buffer_after_min ?? 0),
    group_capacity: String(row?.group_capacity ?? 1),
  });
  const [problems, setProblems] = useState<Partial<Record<'name' | NumberField | 'nothing', string>>>({});
  const write = useWrite<ServiceBody, Service>({
    resource: SCHEDULING,
    ...(row ? { recordId: row.id, etag: etagOfVersion(row.version) } : {}),
    deferRefresh: true,
    place: (field) => (field === 'name' || (NUMBER_FIELDS as string[]).includes(field) ? field : null),
    send: (body, h) =>
      row
        ? api().PATCH('/v1/scheduling/services/{id}', {
            params: {
              path: { id: row.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body,
          })
        : api().POST('/v1/scheduling/services', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: {
              name: body.name ?? '',
              duration_minutes: body.duration_minutes ?? 30,
              ...(body.buffer_before_min === undefined ? {} : { buffer_before_min: body.buffer_before_min }),
              ...(body.buffer_after_min === undefined ? {} : { buffer_after_min: body.buffer_after_min }),
              ...(body.group_capacity === undefined ? {} : { group_capacity: body.group_capacity }),
            },
          }),
  });
  const rangeText = (field: NumberField) => {
    const [min, max] = LIMITS[field];
    return t('settings.booking.service.range', 'Enter a whole number from {min} to {max}.', {
      min: num(min),
      max: num(max),
    });
  };
  const submit = async () => {
    const found: typeof problems = {};
    if (!name.trim())
      found.name = t('settings.booking.service.nameRequired', 'Enter a name for the service.');
    const parsed: Partial<Record<NumberField, number>> = {};
    for (const field of NUMBER_FIELDS) {
      const n = wholeNumber(values[field], LIMITS[field][0], LIMITS[field][1]);
      if (n === null) found[field] = rangeText(field);
      else parsed[field] = n;
    }
    if (Object.keys(found).length > 0) {
      setProblems(found);
      return;
    }
    const body: ServiceBody = row
      ? {
          ...(name.trim() !== row.name ? { name: name.trim() } : {}),
          ...Object.fromEntries(NUMBER_FIELDS.filter((f) => parsed[f] !== row[f]).map((f) => [f, parsed[f]])),
        }
      : { name: name.trim(), ...parsed };
    if (Object.keys(body).length === 0) {
      setProblems({ nothing: t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') });
      return;
    }
    setProblems({});
    if (await write.submit(body)) onSaved();
  };
  const numberField = (field: NumberField, label: string, help?: string) => (
    <FormField
      name={field}
      label={label}
      {...(help ? { description: help } : {})}
      value={values[field]}
      onChange={(v) => {
        setValues((s) => ({ ...s, [field]: v }));
        setProblems((p) => ({ ...p, [field]: undefined, nothing: undefined }));
      }}
      error={problems[field]}
      isRequired
      validationBehavior="aria"
    >
      <Input dir="ltr" inputMode="numeric" autoComplete="off" className="max-w-32" />
    </FormField>
  );
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problems.nothing ?? null }}
      submitLabel={row ? t('form.save', 'Save changes') : t('settings.booking.service.add', 'Add service')}
      pendingLabel={row ? t('form.saving', 'Saving…') : t('settings.booking.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('settings.booking.service.name', 'Name')}
        value={name}
        onChange={(v) => {
          setName(v);
          setProblems((p) => ({ ...p, name: undefined, nothing: undefined }));
        }}
        error={problems.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input maxLength={120} />
      </FormField>
      {numberField('duration_minutes', t('settings.booking.service.duration', 'Length in minutes'))}
      {numberField(
        'buffer_before_min',
        t('settings.booking.service.before', 'Free minutes before'),
        t(
          'settings.booking.service.before.help',
          'Kept free before each {booking}, for example to get a room ready.',
          { booking: lower(entityLabel('booking', 'one')) },
        ),
      )}
      {numberField('buffer_after_min', t('settings.booking.service.after', 'Free minutes after'))}
      {numberField(
        'group_capacity',
        t('settings.booking.service.capacity', 'People per {booking}', {
          booking: lower(entityLabel('booking', 'one')),
        }),
        t(
          'settings.booking.service.capacity.help',
          '1 for a one-to-one {booking}; more for a group or a class.',
          { booking: lower(entityLabel('booking', 'one')) },
        ),
      )}
      {row ? (
        <p className={QUIET}>
          {t(
            'settings.booking.service.editNote',
            '{Bookings} already made keep their times. The new length applies to new {bookings}.',
            { Bookings: entityLabel('booking', 'many'), bookings: lower(entityLabel('booking', 'many')) },
          )}
        </p>
      ) : null}
    </SheetForm>
  );
}

function ServiceDelete({
  row,
  rows,
  focusAfter,
}: {
  row: Service;
  rows: readonly Service[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('booking-services');
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setOpen(true)}
        aria-label={t('settings.booking.delete.named', 'Delete {name}', { name: row.name })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.booking.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={row.name}
        thing={t('settings.booking.service.thing', 'service')}
        resource={SCHEDULING}
        usage={{ key: ['booking-services', row.id], load: () => calls.usage(row.id) }}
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

function ServicesSection() {
  const query = useServices();
  const rows = useMemo(
    () => [...(query.data?.rows ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [query.data],
  );
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = rows.find((r) => r.id === editingId);
  const addRef = useRef<HTMLButtonElement>(null);
  const add = t('settings.booking.service.add', 'Add service');
  const columns = useMemo<ColumnDef<Service>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (s) => s.name,
        header: t('settings.booking.col.name', 'Name'),
        cell: ({ row }) => (
          <span className="block max-w-[32ch] whitespace-normal wrap-anywhere font-medium text-[var(--color-ink)]">
            {row.original.name}
          </span>
        ),
      },
      {
        id: 'length',
        accessorFn: (s) => s.duration_minutes,
        header: t('settings.booking.col.length', 'Length'),
        meta: { align: 'end' },
        cell: ({ row }) => <span className="tabular-nums">{minutes(row.original.duration_minutes)}</span>,
      },
      {
        id: 'free',
        enableSorting: false,
        header: t('settings.booking.col.free', 'Free time'),
        cell: ({ row }) => {
          const { buffer_before_min: before, buffer_after_min: after } = row.original;
          if (before === 0 && after === 0)
            return <span className={QUIET}>{t('settings.booking.none', 'None')}</span>;
          const parts = [
            ...(before > 0 ? [t('settings.booking.before', '{time} before', { time: minutes(before) })] : []),
            ...(after > 0 ? [t('settings.booking.after', '{time} after', { time: minutes(after) })] : []),
          ];
          return (
            <span className="flex flex-col tabular-nums">
              {parts.map((p) => (
                <span key={p}>{p}</span>
              ))}
            </span>
          );
        },
      },
      {
        id: 'capacity',
        accessorFn: (s) => s.group_capacity,
        header: t('settings.booking.col.capacity', 'Group size'),
        meta: { align: 'end' },
        cell: ({ row }) => <span className="tabular-nums">{num(row.original.group_capacity)}</span>,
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
            <ServiceDelete row={row.original} rows={rows} focusAfter={addRef} />
          </div>
        ),
      },
    ],
    [rows],
  );
  return (
    <RecordSection
      title={t('settings.booking.services.title', 'Services')}
      description={t(
        'settings.booking.services.description',
        'What customers can book, and how long each takes.',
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
            title={t('settings.booking.services.empty.title', 'No services yet')}
            description={t(
              'settings.booking.services.empty.description',
              'Add what customers can book, for example a first visit or a check-up.',
            )}
          />
        }
      >
        <DataTable
          aria-label={t('settings.booking.services.title', 'Services')}
          columns={columns}
          data={rows}
          getRowId={(s) => s.id}
          pagination={{
            pageIndex: 0,
            pageSize: Math.max(rows.length, 1),
            total: rows.length,
            onPageChange: () => {},
          }}
          showPagination={false}
          maxBodyHeight="50svh"
          density="compact"
        />
      </RecordList>
      <FormSheet open={creating} onClose={() => setCreating(false)} title={add} fields={5}>
        <ServiceForm
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            toast(t('settings.booking.service.added', 'Service added'));
          }}
        />
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.booking.service.edit.title', 'Edit service')}
        fields={5}
      >
        {editing ? (
          <ServiceForm
            row={editing}
            onClose={() => setEditingId(null)}
            onSaved={() => {
              setEditingId(null);
              toast(t('settings.booking.service.saved', 'Service saved'));
            }}
          />
        ) : null}
      </FormSheet>
    </RecordSection>
  );
}

export function Component() {
  return (
    <SettingsPage
      title={t('settings.booking.title', '{booking} setup', { booking: entityLabel('booking', 'one') })}
      description={t(
        'settings.booking.description',
        'What customers can book, who or what they are booked with, and the kinds of resource you use.',
      )}
    >
      <div className="flex flex-col gap-6">
        <ServicesSection />
        <ResourcesSection />
        <ResourceTypesSection />
        <p className={QUIET}>
          {t(
            'settings.booking.deleteHelp',
            'Deleting something that past {bookings} use moves them to another one you pick. History keeps the old name.',
            { bookings: lower(entityLabel('booking', 'many')) },
          )}
        </p>
      </div>
    </SettingsPage>
  );
}
