// One Unite connection (M3-12): its health and last success, Pause and Resume, Replace credentials, the Locations it is
// bound to (connect and disconnect), the visit types seen in Unite and the service each maps to, and the doctors.
// Opened from the list by `?connection=<id>` (an id and nothing else, so no name is ever in the address).
//
// Disconnect asks first and says what happens: the Location goes back to Scheduling, and it is refused while bookings
// from Unite are still ahead. (It is on the confirm list of DESIGN_SYSTEM.md since M3-13.) Everything else runs at once: Pause and Resume are reversible, a mapping is one
// choice that can be changed back.
import { ArrowLeft, KeyRound, MapPin, Pause, Play, Plus, Stethoscope, Unplug } from 'lucide-react';
import { type Ref, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { NONE } from '@/records/form-fields';
import { FormSheet } from '@/records/form-sheet';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList, RecordProblem } from '@/records/record-states';
import { t } from '@/records/t';
import { useServices } from '../calendar/data';
import { SettingsPage } from './frame';
import {
  type Binding,
  type ConnectionDetail,
  mapVisitType,
  pauseConnection,
  resumeConnection,
  unbindLocation,
  useConnection,
  useDoctors,
  useUniteWrite,
  useVisitTypes,
  type VisitType,
} from './unite-data';
import { BindLocationForm, ReplaceCredentialsForm } from './unite-forms';
import { environmentWord, Fact, HealthBadge, HealthBanner, IdText, useWhen } from './unite-parts';
import { freeLocations, healthActions, healthKind, mappableServices } from './unite-rules';
import { bookingsWord } from './unite-words';

export const LIST_PATH = '/settings/integrations/unite';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const ROW =
  'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 last:border-b-0';

export function BackToList({ ref }: { ref?: Ref<HTMLAnchorElement> }) {
  return (
    <Link
      ref={ref}
      to={LIST_PATH}
      className="inline-flex w-fit items-center gap-1.5 rounded-[var(--radius-control)] text-[length:var(--text-sm)] text-[var(--color-muted)] outline-none hover:text-[var(--color-ink)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4" />
      {t('unite.back', 'All connections')}
    </Link>
  );
}

/* ---- Pause and Resume ---- */

function StateButtons({ connection }: { connection: ConnectionDetail }) {
  const kind = healthKind(connection);
  const show = healthActions(kind);
  const pause = useUniteWrite({ op: 'pause', id: connection.id, call: pauseConnection(connection.id) });
  const resume = useUniteWrite({ op: 'resume', id: connection.id, call: resumeConnection(connection.id) });
  const message = pause.message ?? resume.message;
  return (
    <>
      {show.resume ? (
        <Button
          variant="outline"
          isPending={resume.pending}
          onPress={() =>
            void resume.submit({}).then((done) => {
              if (done) toast(t('unite.resume.done', 'Connection resumed'));
            })
          }
        >
          <Icon icon={Play} name="Play" className="size-4" />
          {t('unite.resume', 'Resume')}
        </Button>
      ) : null}
      {show.pause ? (
        <Button
          variant="outline"
          isPending={pause.pending}
          onPress={() =>
            void pause.submit({}).then((done) => {
              if (done) toast(t('unite.pause.done', 'Connection paused'));
            })
          }
        >
          <Icon icon={Pause} name="Pause" className="size-4" />
          {t('unite.pause', 'Pause')}
        </Button>
      ) : null}
      {message ? (
        <p role="alert" className="basis-full text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {message}
        </p>
      ) : null}
    </>
  );
}

/* ---- Locations ---- */

function BoundLocation({
  connection,
  binding,
  name,
}: {
  connection: ConnectionDetail;
  binding: Binding;
  name: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const write = useUniteWrite({ op: 'unbind', id: connection.id, call: unbindLocation(connection.id) });
  return (
    <li className={ROW}>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="min-w-0 break-words font-medium text-[var(--color-ink)]">{name}</span>
        <span className={QUIET}>
          {t('unite.location.clinic', 'Unite clinic ID')} <IdText>{binding.external_clinic_id}</IdText>
        </span>
      </div>
      <Button variant="ghost" size="sm" onPress={() => setConfirming(true)}>
        <Icon icon={Unplug} name="Unplug" className="size-4" />
        {t('unite.disconnect.button', 'Disconnect {name}', { name })}
      </Button>
      <ConfirmDialog
        open={confirming}
        onClose={() => {
          write.reset();
          setConfirming(false);
        }}
        title={t('unite.disconnect.title', 'Disconnect {name} from Unite?', { name })}
        description={t(
          'unite.disconnect.description',
          'The Location goes back to Scheduling: its {bookings} are made and changed here again, and nothing more is read from Unite. This is refused while {bookings} from Unite are still ahead.',
          { bookings: bookingsWord() },
        )}
        confirmLabel={t('unite.disconnect.confirm', 'Disconnect Location')}
        pendingLabel={t('unite.disconnect.pending', 'Disconnecting…')}
        destructive
        write={write}
        onConfirm={() =>
          void write.submit({ location_id: binding.location_id }).then((done) => {
            if (done) {
              setConfirming(false);
              toast(t('unite.disconnect.done', 'Location disconnected'));
            }
          })
        }
      />
    </li>
  );
}

function LocationsSection({ connection }: { connection: ConnectionDetail }) {
  const lookup = useLocations();
  const [binding, setBinding] = useState(false);
  const all = [...lookup.byId.values()];
  const free = freeLocations(
    all,
    connection.locations.map((b) => b.location_id),
  );
  const unknown = t('unite.location.unknown', 'A Location');
  return (
    <RecordSection
      title={t('unite.locations.title', 'Locations')}
      description={t(
        'unite.locations.description',
        'A connected Location has its {bookings} made and read in Unite.',
        { bookings: bookingsWord() },
      )}
      action={
        <Button
          variant="outline"
          size="sm"
          isDisabled={lookup.isLoading || free.length === 0}
          onPress={() => setBinding(true)}
        >
          <Icon icon={Plus} name="Plus" className="size-4" />
          {t('unite.bind.button', 'Connect a Location')}
        </Button>
      }
    >
      {connection.locations.length === 0 ? (
        <EmptyPlace
          icon={MapPin}
          iconName="MapPin"
          title={t('unite.locations.empty.title', 'No Location connected yet')}
          description={t(
            'unite.locations.empty.description',
            'Connect a Location and enter its Unite clinic ID. Until then this connection reads and writes nothing.',
          )}
        />
      ) : (
        <ul aria-label={t('unite.locations.title', 'Locations')}>
          {connection.locations.map((b) => (
            <BoundLocation
              key={b.id}
              connection={connection}
              binding={b}
              name={lookup.nameOf(b.location_id) ?? unknown}
            />
          ))}
        </ul>
      )}
      <FormSheet
        open={binding}
        onClose={() => setBinding(false)}
        title={t('unite.bind.title', 'Connect a Location')}
        description={t('unite.bind.description', 'Pick the Location and enter its clinic ID in Unite.')}
        fields={2}
      >
        <BindLocationForm connection={connection} locations={free} onClose={() => setBinding(false)} />
      </FormSheet>
    </RecordSection>
  );
}

/* ---- Visit types ---- */

function VisitTypeRow({
  connection,
  visit,
  services,
  servicesReady,
}: {
  connection: ConnectionDetail;
  visit: VisitType;
  services: { id: string; name: string }[];
  servicesReady: boolean;
}) {
  const write = useUniteWrite({
    op: 'map',
    id: connection.id,
    call: mapVisitType(connection.id, visit.id),
  });
  return (
    <li className={ROW}>
      <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
        <span dir="auto" className="min-w-0 break-words font-medium text-[var(--color-ink)]">
          {visit.raw_value}
        </span>
        {visit.service_id === null ? (
          <span className={QUIET}>
            {t('unite.visit.unmapped', 'Not mapped yet. Uses the connection’s default service.')}
          </span>
        ) : null}
      </div>
      <div className="flex w-full flex-col gap-1 sm:w-64">
        <Select
          aria-label={t('unite.visit.mapFor', 'Service for {visit}', { visit: visit.raw_value })}
          selectedKey={visit.service_id ?? NONE}
          isDisabled={!servicesReady || write.pending}
          onSelectionChange={(key) => {
            if (key === null) return;
            const service_id = String(key) === NONE ? null : String(key);
            if (service_id === visit.service_id) return;
            void write.submit({ service_id }).then((done) => {
              if (done) toast(t('unite.visit.saved', 'Mapping saved'));
            });
          }}
        >
          <SelectItem id={NONE}>{t('unite.visit.none', 'Not mapped (default service)')}</SelectItem>
          {services.map((s) => (
            <SelectItem key={s.id} id={s.id}>
              {s.name}
            </SelectItem>
          ))}
        </Select>
        {write.message ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {write.message}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function VisitTypesSection({ connection }: { connection: ConnectionDetail }) {
  const list = useVisitTypes(connection.id);
  const services = useServices();
  const options = mappableServices(services.data?.rows ?? [], connection.fallback_service_id);
  return (
    <RecordSection
      title={t('unite.visit.title', 'Visit types')}
      description={t(
        'unite.visit.description',
        'The visit types seen in Unite, and the service each one books in this CRM. A visit type that is not mapped uses the connection’s default service.',
      )}
    >
      {services.status === 'error' ? (
        <p role="status" className={`mb-3 ${QUIET}`}>
          {t('unite.visit.noServices', 'The services could not be read, so a mapping cannot be changed now.')}
        </p>
      ) : null}
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        rows={3}
        empty={
          <p className={QUIET}>
            {t('unite.visit.empty', 'Visit types appear here after the first sync with Unite.')}
          </p>
        }
      >
        <ul aria-label={t('unite.visit.title', 'Visit types')}>
          {list.rows.map((v) => (
            <VisitTypeRow
              key={v.id}
              connection={connection}
              visit={v}
              services={options}
              servicesReady={services.status === 'success'}
            />
          ))}
        </ul>
        <LoadMoreFooter list={list} showCount={false} />
      </RecordList>
    </RecordSection>
  );
}

/* ---- Doctors ---- */

function DoctorsSection({ connection }: { connection: ConnectionDetail }) {
  const list = useDoctors(connection.id);
  return (
    <RecordSection
      title={t('unite.doctors.title', 'Doctors')}
      description={t(
        'unite.doctors.description',
        'The doctors seen in Unite. Each one becomes a bookable resource here. This list is read only.',
      )}
    >
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        rows={3}
        empty={
          <EmptyPlace
            icon={Stethoscope}
            iconName="Stethoscope"
            title={t('unite.doctors.empty.title', 'No doctors yet')}
            description={t(
              'unite.doctors.empty.description',
              'Doctors appear here after the first sync with Unite.',
            )}
          />
        }
      >
        <ul aria-label={t('unite.doctors.title', 'Doctors')}>
          {list.rows.map((d) => (
            <li key={d.id} className={ROW}>
              <span dir="auto" className="min-w-0 break-words font-medium text-[var(--color-ink)]">
                {d.external_name}
              </span>
              <span className={QUIET}>
                {t('unite.doctors.id', 'Unite doctor ID')} <IdText>{d.doctor_id}</IdText>
              </span>
            </li>
          ))}
        </ul>
        <LoadMoreFooter list={list} showCount={false} />
      </RecordList>
    </RecordSection>
  );
}

/* ---- the page ---- */

export function ConnectionView({ id, headingRef }: { id: string; headingRef: Ref<HTMLHeadingElement> }) {
  const query = useConnection(id);
  const when = useWhen(query.data);
  const [replacing, setReplacing] = useState(false);
  const back = <BackToList />;
  if (query.status !== 'success') {
    return (
      <SettingsPage
        headingRef={headingRef}
        title={t('unite.detail.title', 'Unite connection')}
        description={t('unite.detail.description', 'Health, Locations and visit types of one connection.')}
      >
        {back}
        {query.status === 'pending' ? (
          <LoadingState variant="record" />
        ) : (
          <RecordProblem error={query.error} onRetry={() => void query.refetch()} />
        )}
      </SettingsPage>
    );
  }
  const c = query.data;
  const kind = healthKind(c);
  const replaceButton = (
    <Button variant={kind === 'failing' ? 'default' : 'outline'} onPress={() => setReplacing(true)}>
      <Icon icon={KeyRound} name="KeyRound" className="size-4" />
      {t('unite.credentials.button', 'Replace credentials')}
    </Button>
  );
  const success = when(c.last_success_at);
  const failure = when(c.last_failure_at);
  return (
    <SettingsPage
      headingRef={headingRef}
      title={c.name}
      description={t('unite.detail.summary', '{environment} connection to Unite.', {
        environment: environmentWord(c.environment),
      })}
      actions={
        <>
          {/* when Unite refused the sign-in, replacing the credentials is the way out: it is the main button */}
          {kind === 'failing' ? replaceButton : null}
          <StateButtons connection={c} />
          {kind === 'failing' ? null : replaceButton}
        </>
      }
    >
      {back}
      <HealthBanner kind={kind} />
      <RecordSection title={t('unite.status.title', 'Status')}>
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-x-6 gap-y-4">
          <Fact label={t('unite.status.health', 'Health')}>
            <HealthBadge kind={kind} />
          </Fact>
          <Fact label={t('unite.status.environment', 'Environment')}>{environmentWord(c.environment)}</Fact>
          <Fact label={t('unite.status.lastSuccess', 'Last success')}>
            {success ?? t('unite.status.never', 'No successful read yet')}
          </Fact>
          {failure ? <Fact label={t('unite.status.lastFailure', 'Last failure')}>{failure}</Fact> : null}
        </dl>
      </RecordSection>
      <LocationsSection connection={c} />
      <VisitTypesSection connection={c} />
      <DoctorsSection connection={c} />
      <FormSheet
        open={replacing}
        onClose={() => setReplacing(false)}
        title={t('unite.credentials.title', 'Replace credentials')}
        description={t('unite.credentials.description', 'Enter the new App ID and key for this connection.')}
        fields={2}
      >
        <ReplaceCredentialsForm connection={c} onClose={() => setReplacing(false)} />
      </FormSheet>
    </SettingsPage>
  );
}

/** Focus goes to the heading when a connection opens, so a keyboard or screen-reader user lands on it. */
export function useFocusHeading(active: boolean) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (active) ref.current?.focus();
  }, [active]);
  return ref;
}
