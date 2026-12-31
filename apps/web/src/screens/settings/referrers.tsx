// Settings > Lead settings > Referrers (UI1-05). API: GET /v1/referrers (a page of ids), PATCH /v1/referrers/{id}
// (retire or reactivate, with If-Match). A Referrer is a Contact or a Company that sends you Leads; a retired one
// gets no new credit. The list API carries ids only (no names), and a screen never reads one record per row, so each
// row says what it is and links to the record. NOT built: "Add referrer" needs a way to pick a Contact or Company
// (no search yet), so a Contact or Company is made a Referrer through the API for now.
// Delete (PADR-107) removes the Referrer, never the person or business behind it: its Leads move to another active
// Referrer first. The list carries no names, so the picker names each one by its type and the start of its id.
import { Trash2, UserCheck } from 'lucide-react';
import { type RefObject, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { DeleteDialog } from '@/records/delete-dialog';
import { EmptyPlace } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { LoadMoreFooter, RowLink } from '@/records/load-more-table';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { etagOfVersion } from './choice-rules';
import { SettingsPage } from './frame';
import { settingDeletion } from './setting-delete';

type Referrer = components['schemas']['Referrer'];
type Written = { id: string; version: number };

/** Active ones first, then retired; the API's own order inside each group. */
export function activeReferrersFirst(rows: Referrer[]): Referrer[] {
  return [...rows.filter((r) => r.status === 'active'), ...rows.filter((r) => r.status !== 'active')];
}

function Toggle({ row }: { row: Referrer }) {
  const retiring = row.status === 'active';
  const write = useWrite<{ status: 'active' | 'retired' }, Written>({
    resource: 'referrers',
    recordId: row.id,
    etag: etagOfVersion(row.version),
    place: () => null,
    send: (body, h) =>
      api().PATCH('/v1/referrers/{id}', {
        params: {
          path: { id: row.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
  const name = row.contact_id ? entityLabel('contact', 'one') : entityLabel('company', 'one');
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        isPending={write.pending}
        onPress={() => void write.submit({ status: retiring ? 'retired' : 'active' })}
        aria-label={
          retiring
            ? t('settings.referrers.retire.named', 'Retire this {kind} as a referrer', { kind: lower(name) })
            : t('settings.referrers.reactivate.named', 'Reactivate this {kind} as a referrer', {
                kind: lower(name),
              })
        }
      >
        {retiring
          ? t('settings.referrers.retire', 'Retire')
          : t('settings.referrers.reactivate', 'Reactivate')}
      </Button>
      {write.message ? (
        <p role="alert" className="max-w-64 text-end text-[length:var(--text-xs)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
    </div>
  );
}

/** A Referrer in the picker: its type and the start of its id (the list has no names, and reads none). */
const referrerName = (r: Referrer): string =>
  t('settings.referrers.pickName', '{kind} · {id}', {
    kind: r.contact_id ? entityLabel('contact', 'one') : entityLabel('company', 'one'),
    id: r.id.slice(0, 8),
  });

function DeleteReferrer({
  row,
  rows,
  focusAfter,
}: {
  row: Referrer;
  rows: readonly Referrer[];
  focusAfter: RefObject<HTMLHeadingElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('referrers');
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setOpen(true)}
        aria-label={t('settings.referrers.delete.named', 'Delete referrer {name}', {
          name: referrerName(row),
        })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.referrers.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={referrerName(row)}
        thing={t('settings.referrers.thing', 'referrer')}
        resource="referrers"
        usage={{ key: ['referrers', row.id], load: () => calls.usage(row.id) }}
        remove={(h) => calls.remove(row.id, h)}
        move={{
          options: rows
            .filter((r) => r.id !== row.id && r.status === 'active')
            .map((r) => ({ id: r.id, label: referrerName(r) })),
          send: (to, _extra, h) => calls.move(row.id, to, h),
        }}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

export function Component() {
  const list = useCursorList({
    key: ['referrers', 'list'],
    fetcher: (cursor) => api().GET('/v1/referrers', { params: { query: cursor ? { cursor } : {} } }),
  });
  const rows = useMemo(() => activeReferrersFirst(list.rows), [list.rows]);
  // a deleted row takes its Delete button with it: focus goes to the page heading
  const headingRef = useRef<HTMLHeadingElement>(null);
  const columns = useMemo<ColumnDef<Referrer>[]>(
    () => [
      {
        id: 'referrer',
        accessorFn: (r) => (r.contact_id ? 'contact' : 'company'),
        header: t('settings.referrers.col.referrer', 'Referrer'),
        enableSorting: false,
        cell: ({ row }) =>
          row.original.contact_id ? (
            <RowLink to={recordPath('contact', row.original.contact_id)}>
              {t('settings.referrers.open', 'Open {kind}', { kind: lower(entityLabel('contact', 'one')) })}
            </RowLink>
          ) : row.original.company_id ? (
            <RowLink to={recordPath('company', row.original.company_id)}>
              {t('settings.referrers.open', 'Open {kind}', { kind: lower(entityLabel('company', 'one')) })}
            </RowLink>
          ) : null,
      },
      {
        id: 'type',
        accessorFn: (r) => (r.contact_id ? 'contact' : 'company'),
        header: t('settings.referrers.col.type', 'Type'),
        cell: ({ row }) =>
          row.original.contact_id ? entityLabel('contact', 'one') : entityLabel('company', 'one'),
      },
      {
        id: 'status',
        accessorFn: (r) => r.status,
        header: t('settings.referrers.col.status', 'Status'),
        cell: ({ row }) =>
          row.original.status === 'active' ? (
            <Badge variant="outline">{t('settings.referrers.active', 'Active')}</Badge>
          ) : (
            <Badge variant="secondary">{t('settings.referrers.retired', 'Retired')}</Badge>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.referrers.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => (
          <div className="flex items-start justify-end gap-1">
            <Toggle row={row.original} />
            <DeleteReferrer row={row.original} rows={rows} focusAfter={headingRef} />
          </div>
        ),
      },
    ],
    [rows],
  );
  const lead = lower(entityLabel('inquiry', 'one'));
  return (
    <SettingsPage
      title={t('settings.referrers.title', 'Referrers')}
      description={t(
        'settings.referrers.description',
        '{contacts} and {companies} that send you a {lead}. A retired referrer gets no new credit.',
        {
          contacts: entityLabel('contact', 'many'),
          companies: lower(entityLabel('company', 'many')),
          lead,
        },
      )}
      {...(list.status === 'success' && !list.hasNextPage ? { count: rows.length } : {})}
      headingRef={headingRef}
    >
      <RecordList
        query={list}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={UserCheck}
            iconName="UserCheck"
            title={t('settings.referrers.empty.title', 'No referrers yet')}
            description={t(
              'settings.referrers.empty.description',
              'A {contact} or a {company} that refers {lead}s appears here once it is made a referrer.',
              {
                contact: lower(entityLabel('contact', 'one')),
                company: lower(entityLabel('company', 'one')),
                lead,
              },
            )}
          />
        }
      >
        <div className="flex flex-col">
          <DataTable
            aria-label={t('settings.referrers.title', 'Referrers')}
            columns={columns}
            data={rows}
            getRowId={(r) => r.id}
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
          <LoadMoreFooter list={list} />
          <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'settings.referrers.addNote',
              'Adding a referrer is not available here yet: it needs a way to pick a {contact} or {company}.',
              {
                contact: lower(entityLabel('contact', 'one')),
                company: lower(entityLabel('company', 'one')),
              },
            )}
          </p>
        </div>
      </RecordList>
    </SettingsPage>
  );
}
