// Settings > Developers > Webhooks (M12-15). API: /v1/webhook-endpoints (`webhooks.manage`). A webhook sends a short
// message (ids and codes only) to a clinic's own software when records change; each belongs to one service client,
// whose access decides what it gets.
//
// The list shows every webhook with its state in words and an icon. "Manage" opens one in the same page
// (`?endpoint=<id>`: an id and nothing else, so no name or address is ever in the address or the title; the Back link
// works). Add and edit open in a side sheet; the signing key of a new webhook is shown there, once, and goes with the sheet.
//
// Designed states: loading (skeleton), empty, error with a retry, not permitted (403: no buttons), plan cap reached (the
// note and a disabled Add, or the server's 403 `plan_limit_reached` in the sheet), failing, paused, turned off and client
// disabled (a note on the webhook and a badge in the list), and a sandbox (a line saying messages carry made-up records).
import { useQueryClient } from '@tanstack/react-query';
import { Plus, Webhook } from 'lucide-react';
import { type Ref, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ApiError } from '@/api/errors';
import { useSandbox } from '@/api/standing';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { RecordList } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';
import { useUsage } from './usage-data';
import { useEndpoints, useServiceClients } from './webhooks-data';
import { EndpointView, LIST_PATH } from './webhooks-detail';
import { WebhookForm } from './webhooks-form';
import { Note, QUIET, StateBadge } from './webhooks-parts';
import { capOf, capReached, type Endpoint, isEndpointId, shownState } from './webhooks-rules';

function useFocusHeading(active: boolean) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (active) ref.current?.focus();
  }, [active]);
  return ref;
}

function WebhookList({ headingRef }: { headingRef: Ref<HTMLHeadingElement> }) {
  const query = useEndpoints();
  const usage = useUsage();
  const clients = useServiceClients();
  const sandbox = useSandbox();
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [keyShown, setKeyShown] = useState(false);
  const rows = query.data ?? [];
  const cap = usage.data ? capOf(usage.data.limits) : null;
  const full = capReached(cap);
  // adding needs the right to read service clients, to choose one: without it the button says why instead of failing later
  const noRight = clients.error instanceof ApiError && clients.error.status === 403;
  const names = useMemo(() => new Map((clients.data ?? []).map((c) => [c.id, c.name])), [clients.data]);

  const columns = useMemo<ColumnDef<Endpoint>[]>(
    () => [
      {
        id: 'name',
        header: t('settings.webhooks.col.name', 'Name'),
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col">
            <Link
              to={`${LIST_PATH}?endpoint=${row.original.id}`}
              data-manage={row.original.id}
              className={`${textLink} w-fit break-words font-medium`}
            >
              {row.original.name}
            </Link>
            <span dir="ltr" className={`${QUIET} w-fit break-all`}>
              {row.original.url}
            </span>
          </div>
        ),
      },
      {
        id: 'client',
        header: t('settings.webhooks.col.client', 'Service client'),
        enableSorting: false,
        meta: { hideBelowSm: true },
        cell: ({ row }) =>
          names.get(row.original.service_client_id) ??
          (clients.status === 'pending' ? '' : t('settings.webhooks.col.clientUnknown', 'Not shown to you')),
      },
      {
        id: 'sends',
        header: t('settings.webhooks.col.sends', 'Records'),
        enableSorting: false,
        meta: { align: 'end', hideBelowSm: true },
        cell: ({ row }) => num(row.original.subscriptions.length),
      },
      {
        id: 'state',
        header: t('settings.webhooks.col.state', 'State'),
        enableSorting: false,
        cell: ({ row }) => <StateBadge shown={shownState(row.original)} />,
      },
    ],
    [names, clients.status],
  );

  const addLabel = t('settings.webhooks.add', 'Add webhook');
  const add = (
    <Button onPress={() => setAdding(true)} isDisabled={full || noRight}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {addLabel}
    </Button>
  );

  return (
    <SettingsPage
      headingRef={headingRef}
      title={t('settings.webhooks.title', 'Webhooks')}
      description={t(
        'settings.webhooks.description',
        'Send a short message to your own software when records change. Each webhook belongs to one service client, and that client’s access decides what it receives.',
      )}
      {...(query.status === 'success' ? { count: rows.length, actions: add } : {})}
    >
      {sandbox ? (
        <p className={QUIET} data-sandbox-note>
          {t(
            'settings.webhooks.sandbox',
            'This is a sandbox: messages carry made-up records only. Point them at a test receiver.',
          )}
        </p>
      ) : null}
      {noRight && query.status === 'success' ? (
        <p className={QUIET} data-hint="no-client-right">
          {t(
            'settings.webhooks.noClientRight',
            'You cannot add a webhook: it needs the right to manage service clients, and you do not have it. Ask an administrator.',
          )}
        </p>
      ) : null}
      {cap && query.status === 'success' ? (
        full ? (
          <Note
            tone="warning"
            state="cap-reached"
            title={t('settings.webhooks.cap.title', 'Your plan’s number of webhooks is used up')}
          >
            <p>
              {t(
                'settings.webhooks.cap.body',
                'You use {current} of {max}. Delete one you no longer use, or ask your platform operator for a higher limit.',
                { current: num(cap.current), max: num(cap.max) },
              )}
            </p>
          </Note>
        ) : (
          <p className={QUIET} data-cap>
            {t('settings.webhooks.cap.count', 'You use {current} of {max} webhooks on your plan.', {
              current: num(cap.current),
              max: num(cap.max),
            })}
          </p>
        )
      ) : null}
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Webhook}
            iconName="Webhook"
            title={t('settings.webhooks.empty.title', 'No webhooks yet')}
            description={t(
              'settings.webhooks.empty.description',
              'Add a webhook to have your own software told when a record is made, changed, merged or erased.',
            )}
            action={add}
          />
        }
      >
        <DataTable
          aria-label={t('settings.webhooks.title', 'Webhooks')}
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
        open={adding}
        onClose={() => setAdding(false)}
        title={addLabel}
        description={t(
          'settings.webhooks.add.description',
          'Choose the service client, the address of your receiver and what to send.',
        )}
        fields={4}
        escapeDisabled={keyShown}
      >
        <WebhookForm
          onClose={() => {
            setAdding(false);
            void queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] });
          }}
          onSaved={() => setAdding(false)}
          onKeyShown={setKeyShown}
        />
      </FormSheet>
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get('endpoint');
  const id = isEndpointId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the link of the webhook that was open
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (id) {
      lastOpened.current = id;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    // the link of the webhook that was open; when it is gone (deleted), the page heading
    const frame = requestAnimationFrame(() =>
      (document.querySelector<HTMLElement>(`[data-manage="${last}"]`) ?? headingRef.current)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [id, headingRef]);
  return id ? (
    <EndpointView key={id} id={id} headingRef={headingRef} />
  ) : (
    <WebhookList headingRef={headingRef} />
  );
}
