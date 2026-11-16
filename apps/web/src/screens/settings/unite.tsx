// Settings > Integrations > Unite (M3-12). API: /v1/integrations/unite/connections... (`integrations.view` to read,
// `integrations.manage` to change; the buttons show for everyone and a refusal is said in words, like the other
// Settings pages, because the client has no permissions source).
//
// The list shows each connection with its health in words, the time of its last success in its Location's region
// format, and the Locations it is bound to with their Unite clinic IDs. "Manage" opens the connection in the same page
// (`?connection=<id>`: an id and nothing else, so no name is ever in the address or the title; the Back button works).
// The App ID and key are write-only: see unite-forms.tsx. The detail view is unite-detail.tsx.
//
// Designed states: loading (skeleton), empty ("No Unite connection yet"), 403 (not permitted), error with a retry,
// and a banner on a connection that is not healthy.
import { Plug, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { SettingsPage } from './frame';
import { type Connection, useConnection, useConnections } from './unite-data';
import { ConnectionView, LIST_PATH, useFocusHeading } from './unite-detail';
import { CreateConnectionForm } from './unite-forms';
import { EnvironmentBadge, HealthBadge, HealthBanner, IdText, useWhen } from './unite-parts';
import { healthKind, isConnectionId } from './unite-rules';
import { syncLine } from './unite-schedule';
import { bookingsWord } from './unite-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

function ConnectionCard({ connection }: { connection: Connection }) {
  const detail = useConnection(connection.id);
  const lookup = useLocations();
  const when = useWhen(detail.data);
  const kind = healthKind(connection);
  const success = when(connection.last_success_at);
  return (
    <li
      data-health={kind}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Plug} name="Plug" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{connection.name}</h2>
            <EnvironmentBadge environment={connection.environment} />
          </div>
        </div>
        <HealthBadge kind={kind} />
      </div>
      <p className={QUIET}>
        {success
          ? t('unite.card.lastSuccess', 'Last success: {when}', { when: success })
          : t('unite.status.never', 'No successful read yet')}
      </p>
      <p data-sync-line className={QUIET}>
        {syncLine(
          connection,
          (detail.data?.locations ?? []).flatMap((b) => {
            const place = lookup.byId.get(b.location_id);
            return place ? [{ name: place.name, zone: place.time_zone }] : [];
          }),
        )}
      </p>
      <div className="flex flex-col gap-1">
        <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {t('unite.locations.title', 'Locations')}
        </p>
        {detail.status === 'pending' ? (
          <p className={QUIET}>{t('states.loading', 'Loading')}</p>
        ) : detail.status === 'error' ? (
          <p className={QUIET}>{t('unite.card.locationsFailed', 'The Locations could not be read.')}</p>
        ) : detail.data.locations.length === 0 ? (
          <p className={QUIET}>{t('unite.card.noLocations', 'No Location connected yet.')}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {detail.data.locations.map((b) => (
              <li key={b.id} className="flex flex-wrap items-baseline gap-x-2 text-[length:var(--text-sm)]">
                <span className="font-medium text-[var(--color-ink)]">
                  {lookup.nameOf(b.location_id) ?? t('unite.location.unknown', 'A Location')}
                </span>
                <span className={QUIET}>
                  {t('unite.location.clinic', 'Unite clinic ID')} <IdText>{b.external_clinic_id}</IdText>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <Link
          to={`${LIST_PATH}?connection=${connection.id}`}
          data-manage={connection.id}
          aria-label={t('unite.card.manageNamed', 'Manage {name}', { name: connection.name })}
          className="inline-flex h-8 items-center justify-center rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {t('unite.card.manage', 'Manage')}
        </Link>
      </div>
    </li>
  );
}

function ConnectionList() {
  const list = useConnections();
  const [creating, setCreating] = useState(false);
  const add = (
    <Button onPress={() => setCreating(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('unite.add', 'Add connection')}
    </Button>
  );
  const failing = list.rows.filter((c) => healthKind(c) === 'failing');
  const failingTitle =
    failing.length === 1
      ? t('unite.banner.failing.one', 'Unite refused the saved sign-in details for {name}', {
          name: failing[0]?.name ?? '',
        })
      : t('unite.banner.failing.many', 'Unite refused the saved sign-in details for {count} connections', {
          count: failing.length,
        });
  return (
    <SettingsPage
      title={t('unite.title', 'Unite')}
      description={t(
        'unite.description',
        'Connect Unite EMR so the {bookings} of a Location are made and read there. The App ID and key stay on the server and are never shown again.',
        { bookings: bookingsWord() },
      )}
      {...(list.status === 'success' && !list.hasNextPage ? { count: list.rows.length } : {})}
      actions={add}
    >
      {failing.length > 0 ? <HealthBanner kind="failing" title={failingTitle} /> : null}
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Plug}
            iconName="Plug"
            title={t('unite.empty.title', 'No Unite connection yet')}
            description={t(
              'unite.empty.description',
              'Add a connection with your Unite App ID and key, then connect the Locations that book in Unite.',
            )}
            action={add}
          />
        }
      >
        <ul
          aria-label={t('unite.title', 'Unite')}
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-3"
        >
          {list.rows.map((c) => (
            <ConnectionCard key={c.id} connection={c} />
          ))}
        </ul>
        <LoadMoreFooter list={list} />
      </RecordList>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={t('unite.create.title', 'Add a Unite connection')}
        description={t(
          'unite.create.description',
          'The App ID and key are sent once and kept on the server. They are never shown again.',
        )}
        fields={4}
      >
        <CreateConnectionForm onClose={() => setCreating(false)} />
      </FormSheet>
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get('connection');
  const id = isConnectionId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the Manage link of the connection that was open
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
  return id ? <ConnectionView id={id} headingRef={headingRef} /> : <ConnectionList />;
}
