// Settings > Workspace > Locations (UI1-05, read only). API: GET /v1/locations (`locations.view`). Locations are
// changed by the platform team today: the API has a list and a read, no write, so this page offers no add or edit
// button and says so, rather than a button that cannot work. Region words come from the browser's Intl, in the
// active language. The list is the same lookup the record screens use (one request, one cache entry).
import { i18n } from '@lingui/core';
import { MapPin } from 'lucide-react';
import { useMemo } from 'react';
import type { ColumnDef } from '@/components/patterns/data-table';
import { DataTable } from '@/components/patterns/data-table';
import { EmptyPlace } from '@/records/display';
import type { LocationInfo } from '@/records/location-lookup';
import { useLocationsQuery } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { SettingsPage } from './frame';

function regionName(code: string): string {
  try {
    return new Intl.DisplayNames([i18n.locale || 'en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code; // an unknown code is shown as it is: it is a code, never personal data
  }
}

export function Component() {
  const query = useLocationsQuery();
  const rows = useMemo(
    () => [...(query.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [query.data],
  );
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
    ],
    [],
  );
  return (
    <SettingsPage
      title={t('settings.locations.title', 'Locations')}
      description={t(
        'settings.locations.description',
        'The places your team works from. A Location sets the time zone, currency and formats its records use.',
      )}
      {...(query.status === 'success' ? { count: rows.length } : {})}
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
        <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.locations.readOnly',
            'Adding and changing Locations is not available here yet. Ask your platform team.',
          )}
        </p>
      </RecordList>
    </SettingsPage>
  );
}
