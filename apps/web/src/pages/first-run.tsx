// The first-run checklist on the Today screen (M11-16): four steps that get a new workspace working. It is for
// administrators only: it needs the members read, and a refusal there (403) leaves the card out. Each step is done from
// a read the app already makes (Locations, members, WhatsApp connections); a failed Locations read shows an error with
// a retry on that step. "Send a first message" has no cheap read, so it counts as done once the person has opened the
// Inbox from here. Adding a Location is a small form on the card (POST /v1/locations, one Idempotency-Key per submit);
// its button is not offered while the workspace is suspended or in maintenance, because the server would refuse the
// change. The client has no permissions source, so the button shows for every administrator and a refusal is worded.
// "Hide" is remembered in memory only: no browser storage, and it is forgotten on sign-out and tenant switch.
import { useQuery } from '@tanstack/react-query';
import { Check, Circle } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { registerClearable } from '@/api/clear';
import { api, unwrap } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import { useStanding } from '@/api/standing';
import { FormField } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { ErrorState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { SheetForm } from '@/records/form-sheet';
import type { LocationInfo } from '@/records/location-lookup';
import { useLocationsQuery } from '@/records/lookups';
import { num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { useConnections } from '@/screens/settings/whatsapp-data';
import { checklistView, doneCount, type Reads, STEPS, type StepId, stepsDone } from './first-run-rules';

// the picker (a combobox, ~11 kB gzip) loads when the Location form opens, not with Today
const TimeZonePicker = lazy(() =>
  import('@/components/patterns/time-zone-picker').then((m) => ({ default: m.TimeZonePicker })),
);

// in memory only, like every other client state: gone on reload, sign-out and tenant switch
const local = { dismissed: false, inboxOpened: false };
const listeners = new Set<() => void>();
let snapshot = { ...local };
const change = (patch: Partial<typeof local>) => {
  Object.assign(local, patch);
  snapshot = { ...local };
  for (const l of listeners) l();
};
registerClearable(() => change({ dismissed: false, inboxOpened: false }));
const useLocal = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
    () => snapshot,
  );

const PATHS = { staff: '/team/people', whatsapp: '/integrations/whatsapp', message: '/inbox' };
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const LINK =
  'inline-flex h-8 items-center justify-center rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

/** active staff, counted up to two: the signed-in administrator is the first. A refusal means "not an administrator". */
function useStaffProbe() {
  return useQuery({
    queryKey: ['members', 'first-run'],
    retry: false,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/members', { params: { query: { limit: 2, status: 'active' } } })))
        .data.length,
  });
}

// The country comes from the workspace's existing Location (the client holds no country list); the form asks only for
// a name and a time zone, which starts as the existing Location's.
function LocationForm({ like, onClose }: { like: LocationInfo; onClose: (added: boolean) => void }) {
  const [name, setName] = useState('');
  const [zone, setZone] = useState(like.time_zone);
  const [missing, setMissing] = useState<{ name?: string; zone?: string }>({});
  const write = useWrite<{ name: string; country_code: string; time_zone: string }, unknown>({
    resource: 'locations',
    place: (field) => (['name', 'time_zone'].includes(field) ? field : null),
    send: (body, h) =>
      api().POST('/v1/locations', { params: { header: { 'Idempotency-Key': h.idempotencyKey } }, body }),
    messageFor: (e) =>
      e.code === 'plan_limit_reached'
        ? t(
            'firstRun.location.planLimit',
            'Your plan has no room for another Location. Open Usage and plan to see the limit.',
          )
        : null,
  });
  const submit = async () => {
    const problems = {
      ...(name.trim() ? {} : { name: t('firstRun.location.nameRequired', 'Enter a name for the Location.') }),
      ...(zone ? {} : { zone: t('firstRun.location.zoneRequired', 'Pick a time zone from the list.') }),
    };
    setMissing(problems);
    if (Object.keys(problems).length > 0) return;
    const made = await write.submit({
      name: name.trim(),
      country_code: like.country_code,
      time_zone: zone,
    });
    if (!made) return;
    onClose(true);
    toast(t('firstRun.location.added', 'Location added.'));
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('firstRun.location.submit', 'Add Location')}
      pendingLabel={t('firstRun.location.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={() => onClose(false)}
      onReload={() => undefined}
    >
      <FormField
        name="name"
        label={t('firstRun.location.name', 'Name')}
        value={name}
        onChange={setName}
        error={missing.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <Suspense fallback={<Skeleton className="h-[var(--row-height)] w-full" />}>
        <TimeZonePicker
          name="time_zone"
          label={t('firstRun.location.zone', 'Time zone')}
          description={t(
            'firstRun.location.zone.help',
            'Starts as your first Location’s. Search a city or a country to change it.',
          )}
          value={zone}
          countryCode={like.country_code}
          onChange={(z) => {
            setZone(z);
            setMissing((m) => ({ ...m, zone: undefined }));
          }}
          error={missing.zone}
          isRequired
        />
      </Suspense>
    </SheetForm>
  );
}

const TITLES: Record<StepId, () => string> = {
  location: () => t('firstRun.step.location', 'Add a Location'),
  staff: () => t('firstRun.step.staff', 'Invite your team'),
  whatsapp: () => t('firstRun.step.whatsapp', 'Connect WhatsApp'),
  message: () => t('firstRun.step.message', 'Send a first message'),
};
const HELP: Record<StepId, () => string> = {
  location: () =>
    t('firstRun.help.location', 'Every workspace starts with one. Add another place your team works from.'),
  staff: () => t('firstRun.help.staff', 'Staff get their own sign-in and see what their role allows.'),
  whatsapp: () =>
    t('firstRun.help.whatsapp', 'Link your WhatsApp number so conversations arrive in the Inbox.'),
  message: () =>
    t(
      'firstRun.help.message',
      'Open the Inbox and reply to a conversation. This step counts as done once you open the Inbox from here.',
    ),
};
const GO: Record<'staff' | 'whatsapp' | 'message', () => string> = {
  staff: () => t('firstRun.go.staff', 'Open Team'),
  whatsapp: () => t('firstRun.go.whatsapp', 'Open WhatsApp'),
  message: () => t('firstRun.go.message', 'Open Inbox'),
};

export function FirstRunChecklist() {
  const staff = useStaffProbe();
  const locations = useLocationsQuery();
  const connections = useConnections({ quiet: true });
  const { dismissed, inboxOpened } = useLocal();
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // where focus goes after the next render: the Add button after Cancel, the card's heading (or Today's, if the card
  // is gone) after a Location is added or the card is hidden
  const focusNext = useRef<'add' | 'heading' | null>(null);
  const canChange = useStanding() === null;
  const first = locations.data?.[0];

  const reads: Reads = {
    locations: locations.data?.length ?? null,
    members: staff.data ?? null,
    connections: connections.data?.filter((c) => c.status !== 'removed').length ?? null,
    inboxOpened,
  };
  // a refused members read is "not an administrator" (403); any other failure also leaves the card out rather than guess
  const view = checklistView({
    pending: staff.isPending || locations.isPending || connections.isPending,
    admin: staff.isSuccess,
    dismissed,
    reads,
  });
  useEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    const target =
      want === 'add' && addRef.current
        ? addRef.current
        : (headingRef.current ?? document.getElementById('today-title'));
    if (!target && view === 'loading') return;
    focusNext.current = null;
    target?.focus();
  });
  if (view === 'hidden') return null;
  if (view === 'loading')
    return (
      <div
        aria-busy="true"
        data-state="loading"
        className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
      >
        <span className="sr-only">{t('firstRun.loading', 'Loading the setup steps')}</span>
        <Skeleton className="h-5 w-40" />
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );

  const done = stepsDone(reads);
  return (
    <RecordSection
      data-checklist="first-run"
      title={t('firstRun.title', 'Set up your workspace')}
      headingRef={headingRef}
      description={t('firstRun.progress', '{done} of {total} done', {
        done: num(doneCount(reads)),
        total: num(STEPS.length),
      })}
      action={
        <Button
          variant="ghost"
          size="sm"
          onPress={() => {
            focusNext.current = 'heading';
            change({ dismissed: true });
          }}
        >
          {t('firstRun.hide', 'Hide')}
        </Button>
      }
    >
      <ol className="flex flex-col gap-4">
        {STEPS.map((id) => (
          <li key={id} data-step={id} data-done={done[id]} className="flex items-start gap-3">
            <Icon
              icon={done[id] ? Check : Circle}
              name={done[id] ? 'Check' : 'Circle'}
              className={`mt-0.5 size-4 shrink-0 ${done[id] ? 'text-[var(--color-success)]' : 'text-[var(--color-muted)]'}`}
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-[var(--color-ink)]">
                {TITLES[id]()}{' '}
                <span className={`${QUIET} font-normal`}>
                  {done[id] ? t('firstRun.done', '(done)') : t('firstRun.todo', '(to do)')}
                </span>
              </p>
              <p className={QUIET}>{HELP[id]()}</p>
              {id === 'location' && locations.isError ? (
                <ErrorState
                  className="mt-2"
                  title={t('firstRun.location.readFailed', 'The Locations could not be read')}
                  description={
                    locations.error instanceof ApiError
                      ? problemMessage(locations.error)
                      : t('firstRun.location.readOffline', 'Check your connection and try again.')
                  }
                  onRetry={() => void locations.refetch()}
                />
              ) : null}
              {!done[id] && id === 'location' && canChange && first ? (
                adding ? (
                  <div className="mt-2 overflow-hidden rounded-[var(--radius-control)] border border-[var(--color-line)] [&_.sticky]:static">
                    <LocationForm
                      like={first}
                      onClose={(added) => {
                        focusNext.current = added ? 'heading' : 'add';
                        setAdding(false);
                      }}
                    />
                  </div>
                ) : (
                  <Button
                    ref={addRef}
                    size="sm"
                    variant="outline"
                    className="mt-2"
                    onPress={() => setAdding(true)}
                  >
                    {t('firstRun.location.open', 'Add a Location')}
                  </Button>
                )
              ) : null}
              {!done[id] && id !== 'location' ? (
                <Link
                  to={PATHS[id]}
                  className={`${LINK} mt-2`}
                  onClick={id === 'message' ? () => change({ inboxOpened: true }) : undefined}
                >
                  {GO[id]()}
                </Link>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </RecordSection>
  );
}
