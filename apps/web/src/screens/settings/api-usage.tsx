// Settings > Developers > API usage (M12-15). API: GET /v1/service-clients (the clients) and
// GET /v1/service-clients/{id}/usage (per UTC day), both `service_clients.manage`. It answers: what did each partner's
// software call, how often did it fail and why, and is it still using parts of the API that are being retired.
// - The list names each client; "View usage" opens one in the same page (`?client=<id>`: an id and nothing else, so no
//   client name is ever in the address or the title; the Back link works).
// - The window is 7, 30 or 90 days (the API keeps 90). The counts are approximate: written about once a minute, a restart
//   can lose a minute, they are not a bill. The page says so.
// - A deprecation notice appears when the client called a deprecated part: the answers to those calls carry the
//   Deprecation, Sunset and Link headers, which name the date and what replaces it.
// Designed states: loading, empty (no client; no call in the window), error with a retry, not permitted (403), and a disabled
// client (it still answers; its past calls stay readable).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, Users } from 'lucide-react';
import { type Ref, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, unwrap } from '@/api/client';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { formatDateOnly } from '@/lib/format';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { RecordList, RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import {
  type Client,
  DEFAULT_WINDOW,
  deprecatedDays,
  errorsByCode,
  isClientId,
  isWindow,
  orderClients,
  totalsOf,
  type UsageDay,
  WINDOWS,
} from './api-usage-rules';
import { CLIENTS } from './clients-data';
import { ClientForm } from './clients-form';
import { ClientPanel } from './clients-panel';
import { SettingsPage } from './frame';
import { useServiceClients } from './webhooks-data';
import { Fact, Note, QUIET } from './webhooks-parts';
import { errorCodeWord, when } from './webhooks-words';

const LIST_PATH = '/settings/developers/api-usage';

function useClientUsage(id: string, days: number) {
  return useQuery({
    queryKey: ['service-clients', id, 'usage', days],
    retry: false,
    staleTime: 0,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/service-clients/{id}/usage', { params: { path: { id }, query: { days } } }),
      ),
  });
}

const statusBadge = (c: Client) =>
  c.status === 'active' ? (
    <Badge variant="success">{t('settings.apiUsage.status.active', 'Active')}</Badge>
  ) : (
    <Badge variant="secondary">{t('settings.apiUsage.status.disabled', 'Disabled')}</Badge>
  );

function ClientList() {
  const query = useServiceClients();
  const [registering, setRegistering] = useState(false);
  const queryClient = useQueryClient();
  const rows = useMemo(() => orderClients(query.data ?? []), [query.data]);
  const columns = useMemo<ColumnDef<Client>[]>(
    () => [
      {
        id: 'name',
        header: t('settings.apiUsage.col.name', 'Service client'),
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col">
            <Link
              to={`${LIST_PATH}?client=${row.original.id}`}
              data-manage={row.original.id}
              className={`${textLink} w-fit break-words font-medium`}
            >
              {row.original.name ?? t('settings.apiUsage.unnamed', 'Unnamed client')}
            </Link>
            {row.original.purpose ? (
              <span className={`${QUIET} break-words`}>{row.original.purpose}</span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'status',
        header: t('settings.apiUsage.col.status', 'Status'),
        enableSorting: false,
        cell: ({ row }) => statusBadge(row.original),
      },
      {
        id: 'created',
        header: t('settings.apiUsage.col.created', 'Registered'),
        enableSorting: false,
        meta: { hideBelowSm: true },
        cell: ({ row }) => when(row.original.created_at),
      },
    ],
    [],
  );
  const add = (
    <Button onPress={() => setRegistering(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('settings.clients.register', 'Register client')}
    </Button>
  );
  return (
    <SettingsPage
      title={t('settings.apiUsage.title', 'API clients')}
      description={t(
        'settings.apiUsage.description',
        'The partner software that may use your API with its own key, and how it used it: how many calls, which ones failed and why, and whether it still uses parts that are being retired.',
      )}
      {...(query.status === 'success' ? { count: rows.length, actions: add } : {})}
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Users}
            iconName="Users"
            title={t('settings.apiUsage.empty.title', 'No service clients yet')}
            description={t(
              'settings.apiUsage.empty.description',
              'A service client is a partner’s software with its own key. Register one with the partner’s public key. Its calls are counted here.',
            )}
            action={add}
          />
        }
      >
        <DataTable
          aria-label={t('settings.apiUsage.title', 'API clients')}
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
        />
      </RecordList>
      <FormSheet
        open={registering}
        onClose={() => setRegistering(false)}
        title={t('settings.clients.register', 'Register client')}
        description={t(
          'settings.clients.register.description',
          'Register the partner’s software with its public key and give it a role. Needs a second factor verified in the last 10 minutes.',
        )}
        fields={5}
      >
        <ClientForm
          onClose={() => {
            setRegistering(false);
            void queryClient.invalidateQueries({ queryKey: [CLIENTS] });
          }}
          onDone={() => {
            setRegistering(false);
            void queryClient.invalidateQueries({ queryKey: [CLIENTS] });
          }}
        />
      </FormSheet>
    </SettingsPage>
  );
}

function ClientUsage({ id, headingRef }: { id: string; headingRef: Ref<HTMLHeadingElement> }) {
  const [params, setParams] = useSearchParams();
  const asked = Number(params.get('days'));
  const days = isWindow(asked) ? asked : DEFAULT_WINDOW;
  const clients = useServiceClients();
  const usage = useClientUsage(id, days);
  const queryClient = useQueryClient();
  const client = clients.data?.find((c) => c.id === id);
  const rows: UsageDay[] = usage.data?.data ?? [];
  const totals = totalsOf(rows);
  const old = deprecatedDays(rows);
  const codes = errorsByCode(rows);

  const columns = useMemo<ColumnDef<UsageDay>[]>(
    () => [
      {
        id: 'day',
        header: t('settings.apiUsage.col.day', 'Day (UTC)'),
        enableSorting: false,
        cell: ({ row }) => formatDateOnly(row.original.day),
      },
      {
        id: 'requests',
        header: t('settings.apiUsage.col.requests', 'Calls'),
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => num(row.original.requests),
      },
      {
        id: 'errors',
        header: t('settings.apiUsage.col.errors', 'Failed'),
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => num(row.original.errors.reduce((n, e) => n + e.count, 0)),
      },
      {
        id: 'replays',
        header: t('settings.apiUsage.col.replays', 'Repeats'),
        enableSorting: false,
        meta: { align: 'end', hideBelowSm: true },
        cell: ({ row }) => num(row.original.idempotency_replays),
      },
      {
        id: 'deprecated',
        header: t('settings.apiUsage.col.deprecated', 'Retiring parts'),
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => num(row.original.deprecated_calls),
      },
    ],
    [],
  );
  const codeColumns = useMemo<ColumnDef<{ code: string; count: number }>[]>(
    () => [
      {
        id: 'code',
        header: t('settings.apiUsage.col.code', 'Error code'),
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col">
            <code dir="ltr" className="w-fit text-start text-[length:var(--text-sm)]">
              {row.original.code}
            </code>
            {errorCodeWord(row.original.code) ? (
              <span className={QUIET}>{errorCodeWord(row.original.code)}</span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'count',
        header: t('settings.apiUsage.col.count', 'Times'),
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => num(row.original.count),
      },
    ],
    [],
  );

  const name = client?.name ?? t('settings.apiUsage.detail.title', 'Service client');
  return (
    <SettingsPage
      headingRef={headingRef}
      title={name}
      description={t(
        'settings.apiUsage.detail.description',
        'Calls made with this client’s access tokens, per day in UTC.',
      )}
      actions={
        <>
          <div className="w-44">
            <Select
              aria-label={t('settings.apiUsage.window', 'Period')}
              selectedKey={String(days)}
              onSelectionChange={(k) =>
                setParams(
                  (p) => {
                    const next = new URLSearchParams(p);
                    next.set('days', String(k));
                    return next;
                  },
                  { replace: true },
                )
              }
            >
              {WINDOWS.map((w) => (
                <SelectItem key={w} id={String(w)}>
                  {t('settings.apiUsage.window.option', 'Last {days} days', { days: num(w) })}
                </SelectItem>
              ))}
            </Select>
          </div>
          <Button
            variant="outline"
            isPending={usage.isFetching}
            onPress={() => void queryClient.invalidateQueries({ queryKey: ['service-clients', id, 'usage'] })}
          >
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('settings.apiUsage.refresh', 'Read again')}
          </Button>
        </>
      }
    >
      {client ? <ClientPanel client={client} headingRef={headingRef} /> : null}
      {client?.status === 'disabled' ? (
        <Note
          tone="info"
          state="client-disabled"
          title={t('settings.apiUsage.disabled.title', 'This client is disabled')}
        >
          <p>
            {t(
              'settings.apiUsage.disabled.body',
              'It can make no new calls. Its earlier calls stay readable here for 90 days.',
            )}
          </p>
        </Note>
      ) : null}
      {usage.status === 'pending' ? (
        <LoadingState variant="table" rows={5} />
      ) : usage.status === 'error' ? (
        <RecordProblem error={usage.error} onRetry={() => void usage.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyPlace
          icon={Users}
          iconName="Users"
          title={t('settings.apiUsage.none.title', 'No calls in this period')}
          description={t(
            'settings.apiUsage.none.description',
            'Calls appear here a minute or so after they are made. Try a longer period.',
          )}
        />
      ) : (
        <>
          {totals.deprecated > 0 ? (
            <Note
              tone="warning"
              state="deprecated"
              title={t(
                'settings.apiUsage.deprecated.title',
                'This client still uses parts that are being retired',
              )}
            >
              <p>
                {t(
                  'settings.apiUsage.deprecated.body',
                  '{count, plural, one {# call} other {# calls}} on {days, plural, one {# day} other {# days}} used a part of the API that is marked for removal. The last was on {last}.',
                  {
                    count: totals.deprecated,
                    days: old.length,
                    last: formatDateOnly(old[0]?.day ?? ''),
                  },
                )}
              </p>
              <p>
                {t(
                  'settings.apiUsage.deprecated.next',
                  'The answers to those calls carry Deprecation, Sunset and Link headers: the date it stops working, and what replaces it.',
                )}
              </p>
            </Note>
          ) : (
            <p className={QUIET} data-deprecation="none">
              {t(
                'settings.apiUsage.deprecated.none',
                'No calls to parts that are being retired in this period.',
              )}
            </p>
          )}
          <RecordSection
            title={t('settings.apiUsage.totals.title', 'In this period')}
            description={
              usage.dataUpdatedAt
                ? t('settings.apiUsage.asOf', 'Read at {time}.', {
                    time: when(new Date(usage.dataUpdatedAt).toISOString()),
                  })
                : undefined
            }
          >
            <dl className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-6 gap-y-4">
              <Fact term={t('settings.apiUsage.totals.requests', 'Calls')}>{num(totals.requests)}</Fact>
              <Fact term={t('settings.apiUsage.totals.errors', 'Calls that failed')}>
                {num(totals.errors)}
              </Fact>
              <Fact term={t('settings.apiUsage.totals.replays', 'Repeats answered')}>
                {num(totals.replays)}
              </Fact>
              <Fact term={t('settings.apiUsage.totals.deprecated', 'Calls to retiring parts')}>
                {num(totals.deprecated)}
              </Fact>
            </dl>
            <p className={`${QUIET} mt-4`}>
              {t(
                'settings.apiUsage.approx',
                'The counts are approximate and not a bill: a restart can lose up to a minute. A repeat is a call answered again from a stored answer, because it reused an Idempotency-Key.',
              )}
            </p>
          </RecordSection>
          {codes.length > 0 ? (
            <RecordSection
              title={t('settings.apiUsage.codes.title', 'Why calls failed')}
              description={t(
                'settings.apiUsage.codes.description',
                'Error codes in this period, the most frequent first.',
              )}
            >
              <DataTable
                aria-label={t('settings.apiUsage.codes.title', 'Why calls failed')}
                columns={codeColumns}
                data={codes}
                getRowId={(r) => r.code}
                pagination={{
                  pageIndex: 0,
                  pageSize: Math.max(codes.length, 1),
                  total: codes.length,
                  onPageChange: () => {},
                }}
                showPagination={false}
                maxBodyHeight="40svh"
              />
            </RecordSection>
          ) : null}
          <RecordSection
            title={t('settings.apiUsage.days.title', 'Per day')}
            description={t(
              'settings.apiUsage.days.description',
              'Days with at least one call, newest first.',
            )}
          >
            <DataTable
              aria-label={t('settings.apiUsage.days.title', 'Per day')}
              columns={columns}
              data={rows}
              getRowId={(r) => r.day}
              pagination={{
                pageIndex: 0,
                pageSize: Math.max(rows.length, 1),
                total: rows.length,
                onPageChange: () => {},
              }}
              showPagination={false}
              maxBodyHeight="50svh"
            />
          </RecordSection>
        </>
      )}
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get('client');
  const id = isClientId(raw) ? raw : null;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (id) headingRef.current?.focus();
  }, [id]);
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (id) {
      lastOpened.current = id;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-manage="${last}"]`)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [id]);
  return id ? <ClientUsage id={id} headingRef={headingRef} /> : <ClientList />;
}
