// Settings > Workspace > Locations (UI1-05; add, edit and delete since M15-DEL-UI, PADR-107). API: GET /v1/locations
// (`locations.view`), POST /v1/locations, GET and PATCH /v1/locations/{id} (name and time zone, `If-Match` from the read's
// ETag) and the shared Delete dialog (`locations.manage`). Region words come from the browser's Intl, in the active
// language. The list is the same lookup the record screens use (one request, one cache entry).
// - Add: the country is one the workspace already has (the client holds no country list, and a Location needs a country
//   pack); the time zone starts as that country's first Location's.
// - Delete: nothing uses it, it is erased; records use it, they move to another Location first. Access rights never move by
//   themselves: the dialog offers "give the same staff access" (off by default) and warns that the moved records become
//   visible to the other Location's staff. Future bookings, live automations, Unite and WhatsApp block. The only Location
//   cannot be deleted, and the dialog says so before anything is sent.
// - The buttons show for everyone (the client has no permissions source): a refusal is shown in words.
import { i18n } from '@lingui/core';
import { useQuery } from '@tanstack/react-query';
import { MapPin, Pencil, Plus, Trash2 } from 'lucide-react';
import { lazy, type RefObject, Suspense, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { ColumnDef } from '@/components/patterns/data-table';
import { DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { DeleteDialog } from '@/records/delete-dialog';
import { EmptyPlace } from '@/records/display';
import { SelectField } from '@/records/form-fields';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import type { LocationInfo } from '@/records/location-lookup';
import { useLocationsQuery } from '@/records/lookups';
import { readRecord } from '@/records/read';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';

const TimeZonePicker = lazy(() =>
  import('@/components/patterns/time-zone-picker').then((m) => ({ default: m.TimeZonePicker })),
);

const RESOURCE = 'locations';
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

function regionName(code: string): string {
  try {
    return new Intl.DisplayNames([i18n.locale || 'en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code; // an unknown code is shown as it is: it is a code, never personal data
  }
}

const planLimit = (e: { code: string }) =>
  e.code === 'plan_limit_reached'
    ? t(
        'settings.locations.planLimit',
        'Your plan has no room for another Location. Open Usage and plan to see the limit.',
      )
    : null;

function ZoneField({
  value,
  onChange,
  countryCode,
  error,
}: {
  value: string;
  onChange: (zone: string) => void;
  countryCode: string;
  error: string | undefined;
}) {
  return (
    <Suspense fallback={<Skeleton className="h-[var(--row-height)] w-full" />}>
      <TimeZonePicker
        name="time_zone"
        label={t('settings.locations.form.zone', 'Time zone')}
        description={t(
          'settings.locations.form.zone.help',
          'Times of this Location’s records show in this zone. Search a city or a country.',
        )}
        value={value}
        countryCode={countryCode}
        onChange={onChange}
        error={error}
        isRequired
      />
    </Suspense>
  );
}

/**
 * Add a Location (no `row`) or edit one (`row` and the ETag of its read). An add takes a country the workspace already has;
 * an edit changes the name and the time zone only, and sends what changed.
 */
function LocationForm({
  rows,
  row,
  etag = null,
  onClose,
}: {
  rows: readonly LocationInfo[];
  row?: LocationInfo;
  etag?: string | null;
  onClose: () => void;
}) {
  const countries = useMemo(() => [...new Set(rows.map((r) => r.country_code))], [rows]);
  const zoneOf = (code: string) => rows.find((r) => r.country_code === code)?.time_zone ?? '';
  const [name, setName] = useState(row?.name ?? '');
  const [country, setCountry] = useState(row?.country_code ?? countries[0] ?? '');
  const [zone, setZone] = useState(row?.time_zone ?? zoneOf(countries[0] ?? ''));
  const [missing, setMissing] = useState<{ name?: string; zone?: string; nothing?: boolean }>({});
  const write = useWrite<{ name?: string; country_code?: string; time_zone?: string }, unknown>({
    resource: RESOURCE,
    ...(row ? { recordId: row.id, etag, deferRefresh: true } : {}),
    place: (field) => (['name', 'time_zone', 'country_code'].includes(field) ? field : null),
    messageFor: planLimit,
    send: (body, h) =>
      row
        ? api().PATCH('/v1/locations/{id}', {
            params: {
              path: { id: row.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body,
          })
        : api().POST('/v1/locations', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: { name: body.name ?? '', country_code: country, time_zone: body.time_zone ?? '' },
          }),
  });
  const submit = async () => {
    const problems = {
      ...(name.trim()
        ? {}
        : { name: t('settings.locations.form.nameRequired', 'Enter a name for the Location.') }),
      ...(zone ? {} : { zone: t('settings.locations.form.zoneRequired', 'Pick a time zone from the list.') }),
    };
    setMissing(problems);
    if (Object.keys(problems).length > 0) return;
    const body = row
      ? {
          ...(name.trim() !== row.name ? { name: name.trim() } : {}),
          ...(zone !== row.time_zone ? { time_zone: zone } : {}),
        }
      : { name: name.trim(), time_zone: zone };
    if (Object.keys(body).length === 0) {
      setMissing({ nothing: true });
      return;
    }
    if (!(await write.submit(body))) return;
    onClose();
    toast(
      row ? t('settings.locations.saved', 'Location saved') : t('settings.locations.added', 'Location added'),
    );
  };
  const clear = () => setMissing((m) => ({ ...m, nothing: false }));
  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (missing.nothing
            ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.')
            : null),
      }}
      submitLabel={row ? t('form.save', 'Save changes') : t('settings.locations.form.add', 'Add Location')}
      pendingLabel={row ? t('form.saving', 'Saving…') : t('settings.locations.form.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.reload()}
    >
      <FormField
        name="name"
        label={t('settings.locations.form.name', 'Name')}
        value={name}
        onChange={(v) => {
          setName(v);
          clear();
        }}
        error={missing.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      {!row && countries.length > 1 ? (
        <SelectField
          name="country_code"
          label={t('settings.locations.form.country', 'Country')}
          description={t(
            'settings.locations.form.country.help',
            'It sets the currency and formats, and cannot be changed later.',
          )}
          value={country}
          options={countries.map((c) => ({ id: c, label: regionName(c) }))}
          onChange={(c) => {
            setCountry(c);
            setZone(zoneOf(c));
          }}
        />
      ) : (
        <p className={QUIET}>
          {t('settings.locations.form.countryKept', 'Country: {country}. It cannot be changed.', {
            country: regionName(country),
          })}
        </p>
      )}
      <ZoneField
        value={zone}
        countryCode={country}
        error={missing.zone}
        onChange={(z) => {
          setZone(z);
          setMissing((m) => ({ ...m, zone: undefined, nothing: false }));
        }}
      />
      {row ? (
        <p className={QUIET}>
          {t(
            'settings.locations.form.zoneChange',
            'A new time zone changes how times show from now on. {bookings} already made keep their real time.',
            { bookings: entityLabel('booking', 'many') },
          )}
        </p>
      ) : null}
    </SheetForm>
  );
}

/** The edit needs the Location's ETag for `If-Match`: it reads the one Location when the sheet opens. */
function EditForm({
  rows,
  row,
  onClose,
}: {
  rows: readonly LocationInfo[];
  row: LocationInfo;
  onClose: () => void;
}) {
  const read = useQuery({
    queryKey: [RESOURCE, row.id],
    queryFn: () =>
      readRecord(RESOURCE, row.id, (id) => api().GET('/v1/locations/{id}', { params: { path: { id } } })),
  });
  if (read.status === 'pending') {
    return (
      <div className="flex flex-col gap-3 p-6" role="status">
        <span className="sr-only">{t('settings.locations.form.reading', 'Reading this Location…')}</span>
        <Skeleton className="h-[var(--row-height)] w-full" />
        <Skeleton className="h-[var(--row-height)] w-full" />
      </div>
    );
  }
  return <LocationForm rows={rows} row={row} etag={read.data?.etag ?? null} onClose={onClose} />;
}

function RowActions({
  row,
  rows,
  onEdit,
  focusAfter,
}: {
  row: LocationInfo;
  rows: readonly LocationInfo[];
  onEdit: () => void;
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [deleting, setDeleting] = useState(false);
  return (
    <div className="flex items-start justify-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        onPress={onEdit}
        aria-label={t('settings.locations.edit.named', 'Edit {name}', { name: row.name })}
      >
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('settings.locations.edit', 'Edit')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setDeleting(true)}
        aria-label={t('settings.locations.delete.named', 'Delete {name}', { name: row.name })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.locations.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        name={row.name}
        thing={t('settings.locations.thing', 'Location')}
        resource={RESOURCE}
        location
        refused={rows.length <= 1 ? 'last_location' : null}
        usage={{
          key: [RESOURCE, row.id],
          load: () => api().GET('/v1/locations/{id}/usage', { params: { path: { id: row.id } } }),
        }}
        remove={(h) =>
          api().DELETE('/v1/locations/{id}', {
            params: { path: { id: row.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
          })
        }
        move={{
          label: t('settings.locations.delete.to', 'Move them to'),
          options: rows.filter((r) => r.id !== row.id).map((r) => ({ id: r.id, label: r.name })),
          send: (to, extra, h) =>
            api().POST('/v1/locations/{id}/move-and-delete', {
              params: { path: { id: row.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
              body: { replacement_location_id: to, grant_same_access: extra.grantSameAccess },
            }),
        }}
        fallbackFocus={() => focusAfter.current}
      />
    </div>
  );
}

export function Component() {
  const query = useLocationsQuery();
  const rows = useMemo(
    () => [...(query.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [query.data],
  );
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = rows.find((r) => r.id === editingId);
  // a deleted row takes its Delete button with it: focus goes to the Add button
  const addRef = useRef<HTMLButtonElement>(null);
  const columns = useMemo<ColumnDef<LocationInfo>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (l) => l.name,
        header: t('settings.locations.col.name', 'Name'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.name}</span>,
      },
      {
        id: 'country',
        accessorFn: (l) => regionName(l.country_code),
        header: t('settings.locations.col.country', 'Country'),
        cell: ({ row }) => regionName(row.original.country_code),
      },
      {
        id: 'zone',
        accessorFn: (l) => l.time_zone,
        header: t('settings.locations.col.zone', 'Time zone'),
        cell: ({ row }) => row.original.time_zone,
      },
      {
        id: 'currency',
        accessorFn: (l) => l.currency ?? '',
        header: t('settings.locations.col.currency', 'Currency'),
        cell: ({ row }) => row.original.currency ?? null,
      },
      {
        id: 'format',
        accessorFn: (l) => l.format_locale ?? '',
        header: t('settings.locations.col.format', 'Date and number format'),
        cell: ({ row }) => row.original.format_locale ?? null,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.locations.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => (
          <RowActions
            row={row.original}
            rows={rows}
            onEdit={() => setEditingId(row.original.id)}
            focusAfter={addRef}
          />
        ),
      },
    ],
    [rows],
  );
  const add = t('settings.locations.add', 'Add Location');
  return (
    <SettingsPage
      title={t('settings.locations.title', 'Locations')}
      description={t(
        'settings.locations.description',
        'The places your team works from. A Location sets the time zone, currency and formats its records use.',
      )}
      {...(query.status === 'success' ? { count: rows.length } : {})}
      // a new Location takes its country from an existing one: no way to add while the list is not read
      actions={
        query.status === 'success' && rows.length > 0 ? (
          <Button ref={addRef} onPress={() => setCreating(true)}>
            <Icon icon={Plus} name="Plus" className="size-4" />
            {add}
          </Button>
        ) : undefined
      }
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={MapPin}
            iconName="MapPin"
            title={t('settings.locations.empty.title', 'No Locations yet')}
            description={t(
              'settings.locations.empty.description',
              'Locations are set up by your platform team.',
            )}
          />
        }
      >
        <DataTable
          aria-label={t('settings.locations.title', 'Locations')}
          columns={columns}
          data={rows}
          getRowId={(l) => l.id}
          pagination={{
            pageIndex: 0,
            pageSize: Math.max(rows.length, 1),
            total: rows.length,
            onPageChange: () => {},
          }}
          showPagination={false}
          maxBodyHeight="65svh"
        />
        <p className={`${QUIET} mt-3`}>
          {t(
            'settings.locations.deleteHelp',
            'Deleting a Location that records use moves them to another Location first. Its history keeps the old name.',
          )}
        </p>
      </RecordList>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={add}
        description={t(
          'settings.locations.create.description',
          'A new place your team works from. Give staff access to it under Team.',
        )}
        fields={3}
      >
        <LocationForm rows={rows} onClose={() => setCreating(false)} />
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.locations.edit.title', 'Edit Location')}
        description={t('settings.locations.edit.description', 'Change the name or the time zone.')}
        fields={2}
      >
        {editing ? <EditForm rows={rows} row={editing} onClose={() => setEditingId(null)} /> : null}
      </FormSheet>
    </SettingsPage>
  );
}
