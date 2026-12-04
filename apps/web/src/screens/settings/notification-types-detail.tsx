// One standard message (M6-18): its wording and timing, the checks before it can be switched on, the start time, the
// backfill, the first two weeks of sends, and how to stop it again.
//
// The order of the page is the order of a careful switch-on, so nobody can reach "Switch on" without having read
// what it would mean:
//   1. What it is and where it stands.
//   2. The template, the timing and the Locations (`workflows.manage`).
//   3. Confirm the old sender is off - who said so and when (`workflows.publish`). Exactly one sender per message.
//   4. What switching it on would mean: how many messages fall due in the next 7 days, how many people, and the
//      visits within a day of the start time - the ones most likely to double up with the old sender.
//   5. Switch on from a start time, in the Location's own time zone.
//   6. The backfill: the visits that already exist. It runs once.
//   7. The first two weeks: sends per day, and how many patients staff said got it twice.
//   8. Stop it: switching off stops every waiting message at once and gives the call list of the messages that then
//      never went out.
//
// Nothing on this page carries a patient's name, number or message text: counts, ids and times only (PADR-043, 059).
import { ArrowLeft } from 'lucide-react';
import { type Ref, useState } from 'react';
import { Link } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { formatDateTime, instantToZonedInput, zonedInputToInstant, zoneLabel } from '@/lib/format';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { SelectField } from '@/records/form-fields';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { useMembers } from '../conversation/data';
import { SettingsPage } from './frame';
import {
  armBackfill,
  confirmOldSenderOff,
  LIST_PATH,
  type NotificationType,
  setType,
  switchOff,
  switchOn,
  type TypeCode,
  useBackfillPreview,
  useImpact,
  useNotificationTypes,
  useNotificationWrite,
  useRollbackList,
  useSendReport,
} from './notification-types-data';
import {
  blockers,
  boundsWords,
  stateTone,
  stateWord,
  timingWords,
  typeName,
  typePurpose,
} from './notification-types-words';
import { Fact, IdText } from './unite-parts';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const ROW =
  'flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-[var(--color-line)] py-2 last:border-b-0';

function BackToList() {
  return (
    <Link
      to={LIST_PATH}
      className="inline-flex w-fit items-center gap-1.5 rounded-[var(--radius-control)] text-[length:var(--text-sm)] text-[var(--color-muted)] outline-none hover:text-[var(--color-ink)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4" />
      {t('notifications.back', 'All standard messages')}
    </Link>
  );
}

/* ---- 2. the wording, the timing and the Locations ---- */

/** Minutes before the visit, as a number and a unit: 30 minutes, 3 hours, 1 day. */
function splitMinutes(minutes: number): { size: number; unit: 'minutes' | 'hours' | 'days' } {
  const abs = Math.abs(minutes);
  if (abs > 0 && abs % (24 * 60) === 0) return { size: abs / (24 * 60), unit: 'days' };
  if (abs > 0 && abs % 60 === 0) return { size: abs / 60, unit: 'hours' };
  return { size: abs, unit: 'minutes' };
}
const toMinutes = (size: number, unit: string): number =>
  size * (unit === 'days' ? 24 * 60 : unit === 'hours' ? 60 : 1);

function WordingSection({ type }: { type: NotificationType }) {
  const locations = useLocations();
  const [template, setTemplate] = useState(type.template_name ?? '');
  const [language, setLanguage] = useState(type.template_language ?? '');
  const start = splitMinutes(type.offset_minutes);
  const [size, setSize] = useState(String(start.size));
  const [unit, setUnit] = useState<string>(start.unit);
  const [places, setPlaces] = useState<string[]>(type.location_ids);
  const write = useNotificationWrite({ call: setType(type.code) });
  const anchored = type.anchored;
  const minutes = -toMinutes(Number(size) || 0, unit);
  const outOfBounds = anchored && (minutes < type.offset_bounds.min || minutes > type.offset_bounds.max);
  return (
    <RecordSection
      title={t('notifications.wording.title', 'The template, the timing and the Locations')}
      description={t(
        'notifications.wording.description',
        'The only three things this message lets you set. A message that is already on picks a change up on its next send.',
      )}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          name="template_name"
          label={t('notifications.field.template', 'Template name')}
          description={t(
            'notifications.field.templateHelp',
            'The approved template on your WhatsApp number. Copy it from Settings > Integrations > WhatsApp. It must be approved and classified as a message about a visit.',
          )}
          value={template}
          onChange={setTemplate}
          validationBehavior="aria"
        >
          <Input />
        </FormField>
        <FormField
          name="template_language"
          label={t('notifications.field.language', 'Template language')}
          description={t(
            'notifications.field.languageHelp',
            'As the provider writes it, for example en or ar.',
          )}
          value={language}
          onChange={setLanguage}
          validationBehavior="aria"
        >
          <Input />
        </FormField>
      </div>
      {anchored ? (
        <div className="flex flex-col gap-2">
          <p className={QUIET}>{boundsWords(type.offset_bounds)}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField
              name="offset_size"
              label={t('notifications.field.howLongBefore', 'How long before the visit')}
              value={size}
              onChange={setSize}
              inputMode="numeric"
              validationBehavior="aria"
              {...(outOfBounds
                ? { error: t('notifications.field.outOfBounds', 'That is outside the range above.') }
                : {})}
            >
              <Input />
            </FormField>
            <SelectField
              name="offset_unit"
              label={t('notifications.field.unit', 'Minutes, hours or days')}
              value={unit}
              options={[
                { id: 'minutes', label: t('notifications.unit.minutes', 'Minutes') },
                { id: 'hours', label: t('notifications.unit.hours', 'Hours') },
                { id: 'days', label: t('notifications.unit.days', 'Days') },
              ]}
              onChange={setUnit}
            />
          </div>
          <p className={QUIET}>{timingWords({ anchored: true, offset_minutes: minutes })}</p>
        </div>
      ) : (
        <p className={QUIET}>{boundsWords(type.offset_bounds)}</p>
      )}
      <fieldset className="flex flex-col gap-2">
        <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('notifications.field.locations', 'Which Locations send it')}
        </legend>
        <p className={QUIET}>
          {places.length === 0
            ? t('notifications.field.everyLocation', 'Every Location. Tick one or more to narrow it.')
            : t('notifications.field.someLocations', 'Only the Locations ticked below.')}
        </p>
        {[...locations.byId.values()].map((place) => (
          <Checkbox
            key={place.id}
            isSelected={places.includes(place.id)}
            onChange={(on) =>
              setPlaces((cur) => (on ? [...cur, place.id] : cur.filter((id) => id !== place.id)))
            }
          >
            {place.name}
          </Checkbox>
        ))}
      </fieldset>
      {write.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
      <div>
        <Button
          isPending={write.pending}
          isDisabled={outOfBounds}
          onPress={() =>
            void write
              .submit({
                ...(template ? { template_name: template } : {}),
                ...(language ? { template_language: language } : {}),
                ...(anchored ? { offset_minutes: minutes } : {}),
                location_ids: places,
              })
              .then((done) => {
                if (done) toast(t('notifications.wording.saved', 'Saved'));
              })
          }
        >
          {t('notifications.wording.save', 'Save')}
        </Button>
      </div>
    </RecordSection>
  );
}

/* ---- 3. the old sender ---- */

function OldSenderSection({ type }: { type: NotificationType }) {
  const members = useMembers();
  const place = useLocations().placeFor(null);
  const write = useNotificationWrite({ call: confirmOldSenderOff(type.code) });
  const who = type.old_sender_off_by
    ? members.members.find((m) => m.id === type.old_sender_off_by)?.email
    : undefined;
  return (
    <RecordSection
      title={t('notifications.oldSender.title', 'Is anything else already sending this?')}
      description={t(
        'notifications.oldSender.description',
        'Exactly one sender per message. Until you confirm that the clinic system or the front desk has stopped sending it, this message cannot be switched on - that is what stops a patient getting it twice.',
      )}
    >
      {type.old_sender_off_at ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {who
            ? t('notifications.oldSender.confirmedBy', 'Confirmed by {who} on {when}.', {
                who,
                when: formatDateTime(type.old_sender_off_at, place),
              })
            : t('notifications.oldSender.confirmedAt', 'Confirmed on {when} by a member of your team.', {
                when: formatDateTime(type.old_sender_off_at, place),
              })}
        </p>
      ) : (
        <>
          {write.message ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {write.message}
            </p>
          ) : null}
          <div>
            <Button
              isPending={write.pending}
              onPress={() =>
                void write.submit({}).then((done) => {
                  if (done) toast(t('notifications.oldSender.done', 'Confirmed'));
                })
              }
            >
              {t('notifications.oldSender.confirm', 'Confirm the old sender is off')}
            </Button>
          </div>
        </>
      )}
    </RecordSection>
  );
}

/* ---- 4 and 5. what it would mean, and switching on ---- */

function SwitchOnSection({ type }: { type: NotificationType }) {
  const locations = useLocations();
  const zone = locations.zoneFor(type.location_ids[0] ?? null);
  const place = locations.placeFor(type.location_ids[0] ?? null);
  const [local, setLocal] = useState(() => instantToZonedInput(new Date().toISOString(), zone));
  const startAt = zonedInputToInstant(local, zone);
  const impact = useImpact(type.code, startAt ?? undefined);
  const write = useNotificationWrite({ call: switchOn(type.code) });
  const missing = blockers(type);
  return (
    <RecordSection
      title={t('notifications.switchOn.title', 'What switching it on would mean')}
      description={t(
        'notifications.switchOn.description',
        'Nothing is ever sent for a visit before the start time you choose, not even for a visit booked after you switch it on.',
      )}
    >
      <FormField
        name="start_at"
        label={t('notifications.switchOn.startAt', 'Start sending from')}
        description={t('notifications.switchOn.startAtHelp', 'In the time of {zone}.', {
          zone: zoneLabel(zone),
        })}
        value={local}
        onChange={setLocal}
        validationBehavior="aria"
      >
        <Input type="datetime-local" />
      </FormField>
      {impact.status === 'pending' ? (
        <LoadingState variant="list" rows={3} />
      ) : impact.status === 'error' ? (
        <RecordProblem error={impact.error} onRetry={() => void impact.refetch()} />
      ) : (
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-4">
          <Fact label={t('notifications.impact.dueBookings', 'Messages due in the first 7 days')}>
            {num(impact.data.due_bookings)}
          </Fact>
          <Fact label={t('notifications.impact.dueRecipients', 'People they would reach')}>
            {num(impact.data.due_recipients)}
          </Fact>
          <Fact label={t('notifications.impact.nearStart', 'Visits within a day of the start time')}>
            {num(impact.data.bookings_near_start)}
          </Fact>
        </dl>
      )}
      {impact.status === 'success' && impact.data.bookings_near_start > 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
          {t(
            'notifications.impact.warning',
            'These are the visits most likely to get the message twice, because the old sender may already have sent it. Consider a start time after them.',
          )}
        </p>
      ) : null}
      {missing.length > 0 ? (
        <ul className="flex list-disc flex-col gap-1 ps-5 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {missing.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      ) : null}
      {write.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
      <div>
        <Button
          isPending={write.pending}
          isDisabled={missing.length > 0 || startAt === null}
          onPress={() =>
            void write.submit({ start_at: startAt ?? '' }).then((done) => {
              if (done) {
                toast(
                  t('notifications.switchOn.done', 'Switched on from {when}', {
                    when: formatDateTime(startAt ?? '', place),
                  }),
                );
              }
            })
          }
        >
          {t('notifications.switchOn.action', 'Switch on from this time')}
        </Button>
      </div>
    </RecordSection>
  );
}

/* ---- 6. the backfill ---- */

function BackfillSection({ type }: { type: NotificationType }) {
  const preview = useBackfillPreview(type.code);
  const place = useLocations().placeFor(null);
  const write = useNotificationWrite({ call: armBackfill(type.code) });
  return (
    <RecordSection
      title={t('notifications.backfill.title', 'The visits already in the diary')}
      description={t(
        'notifications.backfill.description',
        'Switching on only covers visits booked from now on. This covers the future visits that are already booked. It runs once.',
      )}
    >
      {type.backfill_armed_at ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('notifications.backfill.done', 'Run on {when} for {count} visits.', {
            when: formatDateTime(type.backfill_armed_at, place),
            count: num(type.backfill_armed_runs ?? 0),
          })}
        </p>
      ) : preview.status === 'pending' ? (
        <LoadingState variant="list" rows={2} />
      ) : preview.status === 'error' ? (
        <RecordProblem error={preview.error} onRetry={() => void preview.refetch()} />
      ) : preview.data.bookings === 0 ? (
        <p className={QUIET}>
          {t(
            'notifications.backfill.nothing',
            'There is nothing to cover: either this message is about something that has already happened, or no future visit is waiting for it.',
          )}
        </p>
      ) : (
        <>
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t(
              'notifications.backfill.preview',
              'It would cover {bookings} visits and reach {people} people.',
              {
                bookings: num(preview.data.bookings),
                people: num(preview.data.recipients),
              },
            )}
          </p>
          {write.message ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {write.message}
            </p>
          ) : null}
          <div>
            <Button
              variant="outline"
              isPending={write.pending}
              onPress={() =>
                void write.submit({}).then((done) => {
                  if (done) toast(t('notifications.backfill.armed', 'The visits already booked are covered'));
                })
              }
            >
              {t('notifications.backfill.arm', 'Cover these visits too')}
            </Button>
          </div>
        </>
      )}
    </RecordSection>
  );
}

/* ---- 7. the first two weeks ---- */

function ReportSection({ type }: { type: NotificationType }) {
  const report = useSendReport(type.code);
  const flags = type.duplicate_flags ?? 0;
  return (
    <RecordSection
      title={t('notifications.report.title', 'The first two weeks')}
      description={t(
        'notifications.report.description',
        'How many of these messages went out each day, counted from what the patient actually received. Watch it after switching on: a day with far more sends than visits is the sign of a message going out twice.',
      )}
    >
      <p className={flags > 0 ? 'text-[length:var(--text-sm)] text-[var(--color-warning)]' : QUIET}>
        {flags === 0
          ? t('notifications.report.noFlags', 'Nobody has reported getting this message twice.')
          : t('notifications.report.flags', 'Staff reported {count} patients who got this message twice.', {
              count: num(flags),
            })}
      </p>
      <p className={QUIET}>
        {t(
          'notifications.report.howToFlag',
          'Staff report it from the patient’s thread in the Inbox, on the message itself.',
        )}
      </p>
      {report.status === 'pending' ? (
        <LoadingState variant="list" rows={4} />
      ) : report.status === 'error' ? (
        <RecordProblem error={report.error} onRetry={() => void report.refetch()} />
      ) : report.data.length === 0 ? (
        <p className={QUIET}>
          {t('notifications.report.none', 'Nothing has been sent in the last 14 days.')}
        </p>
      ) : (
        <ul className="flex flex-col">
          {report.data.map((day) => (
            <li key={day.day} className={ROW}>
              <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]" dir="ltr">
                {day.day}
              </span>
              <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t('notifications.report.sends', '{count} sent', { count: num(day.sends) })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </RecordSection>
  );
}

/* ---- 8. stopping it, and the call list ---- */

function StopSection({ type }: { type: NotificationType }) {
  const [asking, setAsking] = useState(false);
  const locations = useLocations();
  const place = locations.placeFor(null);
  const write = useNotificationWrite({ call: switchOff(type.code) });
  const list = useRollbackList(type.code, !type.enabled && type.switched_off_at !== null);
  return (
    <RecordSection
      title={t('notifications.stop.title', 'Stopping it again')}
      description={t(
        'notifications.stop.description',
        'Switching off stops every message of this kind at once, including the ones already waiting to go out. It can be switched on again later.',
      )}
      action={
        type.enabled ? (
          <Button variant="outline" onPress={() => setAsking(true)}>
            {t('notifications.stop.action', 'Switch off')}
          </Button>
        ) : null
      }
    >
      {type.switched_off_at ? (
        <>
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('notifications.stop.offSince', 'Switched off on {when}.', {
              when: formatDateTime(type.switched_off_at, place),
            })}
          </p>
          <p className={QUIET}>
            {t(
              'notifications.stop.callList',
              'These visits had a message fall due while it was off, so nobody was told. Call them, or send a message by hand.',
            )}
          </p>
          {list.status === 'pending' ? (
            <LoadingState variant="list" rows={3} />
          ) : list.status === 'error' ? (
            <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.length === 0 ? (
            <p className={QUIET}>{t('notifications.stop.nothingMissed', 'No message was missed.')}</p>
          ) : (
            <ul className="flex flex-col">
              {list.data.map((row) => (
                <li key={row.booking_id} className={ROW}>
                  <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                    {t('notifications.stop.visitAt', 'Visit on {when}', {
                      when: formatDateTime(row.starts_at, locations.placeFor(row.location_id)),
                    })}
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {locations.nameOf(row.location_id) ?? ''}
                    <IdText>{row.booking_id}</IdText>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title={t('notifications.stop.confirmTitle', 'Switch this message off?')}
        description={t(
          'notifications.stop.confirmDescription',
          'Every message of this kind that is waiting to go out stops now. Afterwards this page lists the visits whose message never went out, so staff can call them.',
        )}
        confirmLabel={t('notifications.stop.confirm', 'Switch off')}
        pendingLabel={t('notifications.stop.pending', 'Switching off')}
        destructive
        write={write}
        onConfirm={() =>
          void write.submit({}).then((done) => {
            if (done) {
              setAsking(false);
              toast(t('notifications.stop.done', 'Switched off'));
            }
          })
        }
      />
    </RecordSection>
  );
}

/* ---- the page ---- */

export function NotificationTypeView({
  code,
  headingRef,
}: {
  code: TypeCode;
  headingRef: Ref<HTMLHeadingElement>;
}) {
  const list = useNotificationTypes();
  const place = useLocations().placeFor(null);
  if (list.status === 'pending') {
    return (
      <SettingsPage
        title={t('notifications.title', 'Standard messages')}
        description={t('notifications.loading', 'Reading this message.')}
      >
        <BackToList />
        <LoadingState variant="record" />
      </SettingsPage>
    );
  }
  if (list.status === 'error') {
    return (
      <SettingsPage
        title={t('notifications.title', 'Standard messages')}
        description={t('notifications.loading', 'Reading this message.')}
      >
        <BackToList />
        <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
      </SettingsPage>
    );
  }
  const type = list.data.find((x) => x.code === code);
  if (!type) {
    return (
      <SettingsPage
        title={t('notifications.title', 'Standard messages')}
        description={t('notifications.loading', 'Reading this message.')}
      >
        <BackToList />
        <RecordProblem error={{ status: 404 }} />
      </SettingsPage>
    );
  }
  return (
    <SettingsPage
      title={typeName(type.code)}
      description={typePurpose(type.code)}
      headingRef={headingRef}
      actions={<Badge variant={stateTone(type)}>{stateWord(type)}</Badge>}
    >
      <BackToList />
      <RecordSection title={t('notifications.facts.title', 'Where it stands')}>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-4">
          <Fact label={t('notifications.facts.state', 'State')}>
            <Badge variant={stateTone(type)}>{stateWord(type)}</Badge>
          </Fact>
          <Fact label={t('notifications.facts.timing', 'When it goes out')}>{timingWords(type)}</Fact>
          <Fact label={t('notifications.facts.template', 'Template')}>
            {type.template_name
              ? `${type.template_name} (${type.template_language ?? ''})`
              : t('notifications.facts.noTemplate', 'Not set yet')}
          </Fact>
          <Fact label={t('notifications.facts.startAt', 'Sending from')}>
            {type.start_at
              ? formatDateTime(type.start_at, place)
              : t('notifications.facts.noStart', 'Not set yet')}
          </Fact>
          <Fact label={t('notifications.facts.locations', 'Locations')}>
            {type.location_ids.length === 0
              ? t('notifications.facts.everyLocation', 'Every Location')
              : t('notifications.facts.someLocations', '{count} chosen', { count: type.location_ids.length })}
          </Fact>
        </dl>
      </RecordSection>
      <WordingSection type={type} />
      <OldSenderSection type={type} />
      {type.enabled ? null : <SwitchOnSection type={type} />}
      {type.enabled ? <BackfillSection type={type} /> : null}
      <ReportSection type={type} />
      <StopSection type={type} />
    </SettingsPage>
  );
}
