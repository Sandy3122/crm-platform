// Settings > Customisation > Words (UI1-09). Read only: the words this workspace uses for each record type. A tenant
// can have its own words (nav/label-overrides.ts, set once after sign-in), but there is no stored tenant setting to
// save them in yet (the tenant-config API arrives with M9), so this page SHOWS the words in use and says changing
// them is not available. It never offers a box that cannot save. The words come from the same helper every screen
// uses (`entityLabel`), so what is shown here is exactly what the lists and menus show.
import { useMemo } from 'react';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { ENTITY_DEFAULTS, type EntityKey } from '@/nav/entities';
import { entityLabel, msg } from '@/nav/labels';
import { t } from '@/records/t';
import { SettingsPage } from './frame';

const KEYS: EntityKey[] = ['contact', 'company', 'inquiry', 'deal', 'task'];

interface Row {
  key: EntityKey;
  standardOne: string;
  one: string;
  many: string;
}

export function Component() {
  const rows = useMemo<Row[]>(
    () =>
      KEYS.map((key) => ({
        key,
        standardOne: msg(ENTITY_DEFAULTS[key].one),
        one: entityLabel(key, 'one'),
        many: entityLabel(key, 'many'),
      })),
    [],
  );
  const columns = useMemo<ColumnDef<Row>[]>(
    () => [
      {
        id: 'standard',
        accessorFn: (r) => r.standardOne,
        header: t('settings.words.col.standard', 'Standard word'),
        cell: ({ row }) => row.original.standardOne,
      },
      {
        id: 'one',
        accessorFn: (r) => r.one,
        header: t('settings.words.col.one', 'Shown as (one)'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.one}</span>,
      },
      {
        id: 'many',
        accessorFn: (r) => r.many,
        header: t('settings.words.col.many', 'Shown as (many)'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.many}</span>,
      },
      {
        id: 'changed',
        header: t('settings.words.col.state', 'Your own word'),
        enableSorting: false,
        cell: ({ row }) =>
          row.original.one !== row.original.standardOne ? (
            <Badge variant="outline">{t('settings.words.own', 'In use')}</Badge>
          ) : (
            <span className="text-[var(--color-muted)]">{t('settings.words.none', 'Not set')}</span>
          ),
      },
    ],
    [],
  );
  return (
    <SettingsPage
      title={t('settings.words.title', 'Words')}
      description={t(
        'settings.words.description',
        'The words this workspace uses for its records, on every list, menu and form.',
      )}
      count={rows.length}
    >
      <DataTable
        aria-label={t('settings.words.title', 'Words')}
        columns={columns}
        data={rows}
        getRowId={(r) => r.key}
        pagination={{ pageIndex: 0, pageSize: rows.length, total: rows.length, onPageChange: () => {} }}
        showPagination={false}
        maxBodyHeight="65svh"
        density="compact"
      />
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'settings.words.note',
          'Choosing your own words is not available yet. Until then every workspace shows the standard words.',
        )}
      </p>
    </SettingsPage>
  );
}
