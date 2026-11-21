// "Book appointment" from a Lead (M2-11, part B): a lazy chunk in a side sheet on the Lead page. One sheet, four
// steps: service, resource, date, a free time. Then three calls, each with its own Idempotency-Key (book-flow.ts):
// POST /v1/bookings, GET /v1/bookings/{id} (to find the Lead's person on it), POST /v1/inquiries/{id}/attendee-links.
//
// - A booking that was made is NEVER cancelled by this form. If the link fails the sheet stays open with
//   "Booked, but not linked to this lead yet" and a Retry that repeats only the link (never the booking: once a
//   booking exists, nothing in this file can send the create again). The booking is also kept in memory by Lead id
//   (book-pending.ts), so closing the sheet and opening it again lands on the same notice, never on a fresh form.
// - After an outcome nobody knows (no answer, a 5xx) the choices are read-only and the same create can be pressed again
//   (same body, same Idempotency-Key): a changed body would get a new key and could book twice.
// - A taken or full slot offers an overbook: a reason, then the same create again with `overbook` (a changed body,
//   so a new key). The API decides who may; a 403 says so in words.
// - A Location kept in another system (Unite for the first customer) answers 422 to the availability call as soon as the sheet opens: the same words as the
//   refused create show at once, and nothing can be sent.
// - No slot hold: a hold occupies the slot and the booking's own create would answer slot_conflict.
import { useQueryClient } from '@tanstack/react-query';
import { CalendarDays, TriangleAlert } from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, unwrap } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { type Place, safeZone, zonedInputToInstant, zoneLabel } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { FieldErrorText, NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { chooseLocation, getChosenLocation } from '@/records/location-choice';
import { useLocationsQuery } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { isLocalDate, localDateOf, sameZone } from '../calendar/calendar-math';
import { type Booking, type BookingDetail, useFreeStarts, useResources, useServices } from '../calendar/data';
import { clockTextOf, dateText } from '../calendar/time-text';
import {
  attendeeFor,
  type BookWords,
  bookingBody,
  bookRefusal,
  externalCreateWord,
  isUnknownCreate,
  linkBody,
  linkOutcome,
  notLinkedWord,
  offersOverbook,
  REASON_MAX,
  type Refusal,
  reasonProblem,
  slotGone,
} from './book-flow';
import { clearPending, getPending, type PendingBooking, setPending } from './book-pending';
import { appointmentWord, bookedWord, bookTitle, calendarPath } from './book-words';
import type { Lead } from './shared';

type S = components['schemas'];

interface BookFormCommon {
  onClose: () => void;
  /**
   * True while the booking and its link are being sent. The sheet cannot be closed by the person (Cancel, Escape) while
   * it is true: a booking that is made with its link still running must be able to show "not linked yet".
   */
  working: { current: boolean };
}

/** `lead` (the default, M2-11): book, then link the Lead to the booking. */
interface BookFormForLead extends BookFormCommon {
  mode?: 'lead';
  /** The Lead the appointment is linked to. */
  lead: Pick<Lead, 'id' | 'contact_id' | 'location_id'>;
}

/**
 * `contact` (M4-09, PADR-078: quick booking from a Conversation): book for the Contact and stop; there is no Lead, so no
 * attendee-link step and no pending booking. The Contact is its own prop: nothing is stored or linked under a Lead id.
 */
interface BookFormForContact extends BookFormCommon {
  mode: 'contact';
  contact: { id: string; location_id: string };
}

export type BookFormProps = BookFormForLead | BookFormForContact;

/** After the booking: the Lead is not linked yet (a Retry is offered), or the booking stands and cannot be linked. */
type Phase = { kind: 'form' } | { kind: 'unlinked' } | { kind: 'stands'; message: string };

const words = (): BookWords => ({
  booking: entityLabel('booking', 'one'),
  bookings: entityLabel('booking', 'many'),
  contact: entityLabel('contact', 'one'),
  lead: entityLabel('inquiry', 'one'),
});

const refusalOf = (r: { response: Response; error?: unknown }): Refusal | null => {
  if (r.response.ok) return null;
  const body = r.error as { code?: string; errors?: { code?: string }[] } | undefined;
  const fields = (body?.errors ?? []).flatMap((e) => (typeof e?.code === 'string' ? [e.code] : []));
  return { status: r.response.status, code: body?.code ?? '', fields };
};

/**
 * The booking exists and something after it did not finish. It looks like the page's warning Banner
 * (components/patterns/states.tsx: warning border, a 10% tint over the surface, ink text, a warning icon). That Banner is
 * not exported, and exporting it from the entry chunk costs 0.14 kB of the first load, so the look is repeated here, in a
 * box that takes focus (a notice that appears after a press must be found by keyboard and screen reader). Focus
 * announces it, so it is a status, not an alert.
 */
function Notice({ ref, children }: { ref: Ref<HTMLDivElement>; children: ReactNode }) {
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      <div
        role="status"
        data-state="booked-not-linked"
        className="flex items-start gap-3 rounded-[var(--radius-control)] border border-[var(--color-warning)] bg-[color-mix(in_srgb,var(--color-warning)_10%,var(--color-surface))] px-4 py-2.5 text-sm text-[var(--color-ink)]"
      >
        <Icon
          icon={TriangleAlert}
          name="TriangleAlert"
          className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
        />
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}

export default function BookForm(props: BookFormProps) {
  const { onClose, working } = props;
  const mode = props.mode ?? 'lead';
  const lead: Pick<Lead, 'id' | 'contact_id' | 'location_id'> =
    props.mode === 'contact'
      ? { id: props.contact.id, contact_id: props.contact.id, location_id: props.contact.location_id }
      : props.lead;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const locationsQ = useLocationsQuery();
  // a Lead always has a Location in the API; the remembered one is the guard if it ever has none
  const locationId = lead.location_id || getChosenLocation() || null;
  const location = locationsQ.data?.find((l) => l.id === locationId);
  const zone = safeZone(location?.time_zone);
  const place: Place = { timeZone: zone, formatLocale: location?.format_locale ?? null };

  // times are the Location's: said in words when the person's own zone is another (DESIGN_SYSTEM.md §7)
  const viewerZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zoneNote =
    location && !sameZone(zone, viewerZone)
      ? t('calendar.zone', 'Times are on {zone} ({id}).', { zone: zoneLabel(zone), id: zone })
      : null;

  const services = useServices();
  const resources = useResources(locationId);
  const serviceRows = services.data?.rows ?? [];
  const resourceRows = resources.data?.rows ?? [];

  const [pickedService, setPickedService] = useState(NONE);
  const [pickedResource, setPickedResource] = useState(NONE);
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  const [overbooking, setOverbooking] = useState(false);
  const [reason, setReason] = useState('');
  const [slotError, setSlotError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  // a booking made earlier from this Lead whose link is not done: the sheet opens on it, never on a fresh form
  const [phase, setPhase] = useState<Phase>(() =>
    mode === 'lead' && getPending(lead.id) ? { kind: 'unlinked' } : { kind: 'form' },
  );
  // the outcome of the last create is unknown: the choices stay as they were and pressing Book sends the same create
  const [maybeBooked, setMaybeBooked] = useState(false);
  const [detailNote, setDetailNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // the booking, once it exists: from here on only the link can be sent
  const booked = useRef<PendingBooking | null>(mode === 'lead' ? getPending(lead.id) : null);
  const lastCreate = useRef<Refusal | null>(null);
  const lastLink = useRef<Refusal | null>(null);
  const sentOverbook = useRef(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  const freeId = useId();

  // a first service and resource are chosen for the person (each field shows it and can be changed): the free times
  // load at once, and a Location kept in Unite is known the moment the sheet opens
  const serviceId = pickedService !== NONE ? pickedService : (serviceRows[0]?.id ?? NONE);
  const resourceId = pickedResource !== NONE ? pickedResource : (resourceRows[0]?.id ?? NONE);
  const today = localDateOf(new Date().toISOString(), zone);
  const date = pickedDate ?? today;
  const dateValid = isLocalDate(date);

  const free = useFreeStarts({
    enabled: !!location && serviceId !== NONE && resourceId !== NONE,
    locationId: location ? locationId : null,
    serviceId: serviceId === NONE ? null : serviceId,
    resourceIds: resourceId === NONE ? [] : [resourceId],
    date: dateValid ? date : null,
    zone,
  });
  const external = free.error instanceof ApiError && free.error.code === 'field_owned_by_external_system';
  const externalMessage = external ? externalCreateWord(words()) : null;
  const starts = free.data?.starts ?? [];

  const create = useWrite<S['BookingCreate'], Booking>({
    resource: 'bookings',
    precondition: 'none',
    also: [['scheduling', 'availability']],
    place: () => null,
    messageFor: (error) => bookRefusal(error, words(), sentOverbook.current),
    send: async (body, h) => {
      const result = await api().POST('/v1/bookings', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      });
      lastCreate.current = refusalOf(result);
      return result;
    },
  });
  const link = useWrite<{ booking_attendee_id: string; method: 'exact' }, S['InquiryAttendeeLink']>({
    resource: 'inquiries',
    recordId: lead.id,
    precondition: 'none',
    also: [['contacts']],
    // a 410 or a merge of the Lead would turn the page into "erased" and take this sheet away: read again on close
    deferRefresh: true,
    place: () => null,
    send: async (body, h) => {
      const result = await api().POST('/v1/inquiries/{id}/attendee-links', {
        params: { path: { id: lead.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      });
      lastLink.current = refusalOf(result);
      return result;
    },
  });

  // a banner that appears without a press (Unite on open) or a phase after the booking takes focus
  const externalSeen = useRef(false);
  useEffect(() => {
    if (external && !externalSeen.current) setChecks((n) => n + 1);
    externalSeen.current = external;
  }, [external]);
  useEffect(() => {
    if (phase.kind !== 'form') noticeRef.current?.focus();
  }, [phase.kind]);
  useEffect(() => {
    if (link.failures > 0) noticeRef.current?.focus();
  }, [link.failures]);

  const changed = () => {
    // another service, resource, day or time: the last refusal and an overbook offer belong to the old choice
    create.reset();
    setSlotError(null);
    setOverbooking(false);
    setReason('');
  };

  /** The Calendar opens on the Location and the day of the booking; the day travels in the navigation state, never in the address. */
  const openCalendar = () => {
    if (locationId) chooseLocation(locationId);
    onClose();
    void navigate(calendarPath(), { state: { date: booked.current?.date ?? date } });
  };

  const linkStep = async (): Promise<void> => {
    const b = booked.current;
    if (!b) return;
    setDetailNote(null);
    let attendeeId = b.attendeeId;
    if (!attendeeId) {
      try {
        // the 201 answers the booking without the people on it: they are read for the Lead's own
        const detail: BookingDetail = await queryClient.fetchQuery({
          queryKey: ['bookings', b.id],
          staleTime: 0,
          queryFn: async () =>
            unwrap(await api().GET('/v1/bookings/{id}', { params: { path: { id: b.id } } })),
        });
        attendeeId = attendeeFor(detail.attendees, lead.contact_id);
      } catch (error) {
        setDetailNote(
          error instanceof ApiError
            ? problemMessage(error)
            : t(
                'form.offline',
                'We could not reach the server. Check your connection and press the button again.',
              ),
        );
        setPhase({ kind: 'unlinked' });
        return;
      }
      if (!attendeeId) {
        setDetailNote(
          t(
            'leads.book.notListed',
            'This person is not listed on the {appointment} yet. Try again in a moment.',
            {
              appointment: lower(appointmentWord()),
            },
          ),
        );
        setPhase({ kind: 'unlinked' });
        return;
      }
      b.attendeeId = attendeeId;
    }
    lastLink.current = null;
    const linked = await link.submit(linkBody(attendeeId));
    if (linked) {
      clearPending(lead.id);
      onClose();
      // the toast is the announcement (its region is aria-live) and keeps "Open in calendar" for a while
      toast(bookedWord(), {
        duration: 12_000,
        action: { label: t('leads.book.openCalendar', 'Open in calendar'), onClick: openCalendar },
      });
      return;
    }
    const refused = lastLink.current as Refusal | null;
    const outcome = refused ? linkOutcome(refused, words()) : ({ kind: 'retry' } as const);
    if (outcome.kind === 'stands') {
      // the booking stands: read the Lead again, offer the calendar, offer nothing that repeats a call
      clearPending(lead.id);
      void queryClient.invalidateQueries({ queryKey: ['inquiries'] });
      setPhase({ kind: 'stands', message: outcome.message });
    } else setPhase({ kind: 'unlinked' });
  };

  const run = async (): Promise<void> => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      if (phase.kind === 'stands') {
        openCalendar();
        return;
      }
      if (booked.current) {
        await linkStep();
        return;
      }
      const problems: Record<string, string[]> = {};
      if (serviceId === NONE) problems.service_id = [t('leads.book.pickService', 'Pick a service.')];
      if (resourceId === NONE) problems.resource_id = [t('leads.book.pickResource', 'Pick a resource.')];
      if (!dateValid) problems.date = [t('leads.book.pickDate', 'Enter a date.')];
      // A time that happens twice when the clocks go back is not handled (it takes the first); the UAE and India have no
      // clock changes. A time that does not exist when they go forward is refused below.
      const startsAt = slot && dateValid ? zonedInputToInstant(`${date}T${slot}`, zone) : null;
      let slotProblem: string | null = null;
      if (!slot || !startsAt) {
        slotProblem = slot
          ? t(
              'leads.book.noSuchTime',
              'That time does not exist on that day, because the clocks change. Pick another time.',
            )
          : t('leads.book.pickSlot', 'Pick a free time.');
      }
      if (overbooking) {
        const problem = reasonProblem(reason);
        if (problem === 'required')
          problems.overbook_reason = [t('leads.book.reasonRequired', 'Say why this is being overbooked.')];
        if (problem === 'tooLong')
          problems.overbook_reason = [
            t('leads.book.reasonTooLong', 'Use {max} characters or fewer.', { max: num(REASON_MAX) }),
          ];
      }
      setSlotError(slotProblem);
      if (Object.keys(problems).length > 0 || slotProblem || !startsAt || !locationId) {
        create.errors.applyProblem({ errors: problems }, 400);
        setChecks((n) => n + 1);
        return;
      }
      lastCreate.current = null;
      sentOverbook.current = overbooking;
      const body = bookingBody({
        locationId,
        serviceId,
        resourceId,
        contactId: lead.contact_id,
        startsAt,
        ...(overbooking ? { overbookReason: reason.trim() } : {}),
      });
      const made = await create.submit(body);
      if (!made) {
        // set by `send` while the call ran (TypeScript only sees the null assigned above)
        const refusal = lastCreate.current as Refusal | null;
        if (refusal && offersOverbook(refusal) && !overbooking) setOverbooking(true);
        setMaybeBooked(isUnknownCreate(refusal));
        if (refusal && slotGone(refusal)) {
          // the time is not free any more: the list is read again and the person picks another
          setSlot(null);
          void queryClient.invalidateQueries({ queryKey: ['scheduling', 'availability'] });
        }
        return;
      }
      const serviceName = serviceRows.find((s) => s.id === serviceId)?.name ?? '';
      setMaybeBooked(false);
      booked.current = {
        id: made.id,
        attendeeId: null,
        date,
        summary: [
          serviceName,
          dateText(date, place, { weekday: 'long', year: true }),
          clockTextOf(slot ?? '', place),
        ].filter(Boolean),
      };
      if (mode === 'contact') {
        // a booking for a Contact stands on its own: nothing to link, nothing kept in memory
        onClose();
        toast(bookedWord(), {
          duration: 12_000,
          action: { label: t('leads.book.openCalendar', 'Open in calendar'), onClick: openCalendar },
        });
        return;
      }
      setPending(lead.id, booked.current);
      await linkStep();
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const serviceOptions: SelectOption[] = serviceRows.map((s) => ({ id: s.id, label: s.name }));
  const resourceOptions: SelectOption[] = resourceRows.map((r) => ({ id: r.id, label: r.name }));
  const lead1 = words().lead;
  const loadFailed =
    services.isError || resources.isError
      ? t('leads.book.loadFailed', 'Services or resources could not be loaded. Try again later.')
      : !locationId
        ? t(
            'leads.book.noLocation',
            'This {lead} has no Location. Choose a Location in the Calendar first, then book from here.',
            { lead: lower(lead1) },
          )
        : null;

  const afterBooking = phase.kind !== 'form';
  // erased or merged Contact, a Location in another system, nothing to book with: only Close is offered
  const locked = !afterBooking && (create.locked || external || !!loadFailed);
  // the fields cannot be changed while locked, nor after an outcome nobody knows
  const readOnly = locked || maybeBooked;
  const sheetWrite = {
    errors: create.errors,
    message: afterBooking
      ? null
      : maybeBooked
        ? t('leads.book.maybe', 'It may have been booked. Press Book again, or check the calendar first.')
        : (create.message ?? externalMessage ?? loadFailed),
    conflict: false,
    pending: create.pending || link.pending || busy,
    reloading: false,
    reloaded: false,
    locked,
    failures: create.failures + checks,
  };

  return (
    <SheetForm
      write={sheetWrite}
      submitLabel={
        phase.kind === 'unlinked'
          ? t('leads.book.retry', 'Retry linking')
          : phase.kind === 'stands'
            ? t('leads.book.openCalendar', 'Open in calendar')
            : overbooking
              ? t('leads.book.overbook', 'Overbook {appointment}', {
                  appointment: lower(appointmentWord()),
                })
              : bookTitle()
      }
      pendingLabel={
        phase.kind === 'unlinked' ? t('leads.book.linking', 'Linking…') : t('leads.book.saving', 'Saving…')
      }
      cancelLabel={afterBooking ? t('form.close', 'Close') : undefined}
      onSubmit={() => void run()}
      onCancel={() => {
        if (!working.current) onClose();
      }}
      onReload={() => undefined}
      action={
        maybeBooked && !afterBooking ? (
          <Button size="sm" variant="outline" onPress={openCalendar}>
            <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
            {t('leads.book.openCalendar', 'Open in calendar')}
          </Button>
        ) : undefined
      }
    >
      {afterBooking ? (
        <>
          <Notice ref={noticeRef}>
            <p>
              {phase.kind === 'stands'
                ? phase.message
                : [notLinkedWord(lead1), detailNote ?? link.message].filter(Boolean).join(' ')}
            </p>
            {phase.kind === 'unlinked' ? (
              <Button size="sm" variant="outline" className="mt-2" onPress={openCalendar}>
                <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
                {t('leads.book.openCalendar', 'Open in calendar')}
              </Button>
            ) : null}
          </Notice>
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {/* each part on its own, so a right-to-left date beside a left-to-right time does not scramble */}
            {[...(booked.current?.summary ?? []), zoneNote].filter(Boolean).map((part, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed short list that never reorders
              <span key={i}>
                {i > 0 ? ' · ' : ''}
                <bdi>{part}</bdi>
              </span>
            ))}
          </p>
        </>
      ) : (
        <>
          <SelectField
            name="service_id"
            label={t('leads.book.service', 'Service')}
            value={serviceId}
            options={serviceOptions}
            placeholder={
              services.isPending
                ? t('states.loading', 'Loading')
                : t('leads.book.service.placeholder', 'Pick a service')
            }
            isDisabled={readOnly || services.isPending || serviceRows.length === 0}
            onChange={(value) => {
              setPickedService(value);
              setSlot(null);
              changed();
            }}
          />
          <SelectField
            name="resource_id"
            label={t('leads.book.resource', 'Resource')}
            value={resourceId}
            options={resourceOptions}
            placeholder={
              resources.isPending
                ? t('states.loading', 'Loading')
                : t('leads.book.resource.placeholder', 'Pick a resource')
            }
            isDisabled={readOnly || resources.isPending || resourceRows.length === 0}
            onChange={(value) => {
              setPickedResource(value);
              setSlot(null);
              changed();
            }}
          />
          <FormField
            name="date"
            type="date"
            label={t('leads.book.date', 'Date')}
            value={date}
            // the day in words, in the Location's format, so 11/03/2030 cannot be read as the 3rd of November
            description={dateValid ? dateText(date, place, { weekday: 'long', year: true }) : undefined}
            isDisabled={readOnly}
            validationBehavior="aria"
            onChange={(value) => {
              setPickedDate(value);
              setSlot(null);
              changed();
            }}
          >
            <Input />
          </FormField>
          {external ? null : (
            <section aria-labelledby={freeId} className="flex flex-col gap-2">
              <h3
                id={freeId}
                className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
              >
                {t('leads.book.free', 'Free times')}
              </h3>
              {free.isPending && free.fetchStatus !== 'idle' ? (
                <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                  {t('leads.book.freeLoading', 'Loading free times…')}
                </p>
              ) : free.isError && !external ? (
                <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                  {t(
                    'leads.book.freeFailed',
                    'Free times could not be loaded. Pick the service and the date again.',
                  )}
                </p>
              ) : starts.length === 0 ? (
                <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                  {t('leads.book.freeNone', 'No free times on this day. Try another date or resource.')}
                </p>
              ) : (
                <div
                  data-invalid={slotError ? 'true' : undefined}
                  tabIndex={slotError ? -1 : undefined}
                  className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto p-0.5 outline-none"
                >
                  {starts.map((hhmm) => (
                    <Button
                      key={hhmm}
                      size="sm"
                      variant={hhmm === slot ? 'default' : 'outline'}
                      aria-pressed={hhmm === slot}
                      isDisabled={readOnly}
                      onPress={() => {
                        setSlot(hhmm);
                        changed();
                      }}
                    >
                      <span className="tabular-nums">{clockTextOf(hhmm, place)}</span>
                    </Button>
                  ))}
                </div>
              )}
              {free.data?.truncated ? (
                <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                  {t(
                    'leads.book.freeTruncated',
                    'More free times exist. Pick another day or resource to see them.',
                  )}
                </p>
              ) : null}
              {zoneNote ? (
                <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">{zoneNote}</p>
              ) : null}
              {slotError ? <FieldErrorText>{slotError}</FieldErrorText> : null}
            </section>
          )}
          {overbooking ? (
            <FormField
              name="overbook_reason"
              label={t('leads.book.reason', 'Reason for overbooking')}
              description={t(
                'leads.book.reasonHelp',
                'Only people allowed to overbook can do this. {count}/{max}.',
                { count: num([...reason].length), max: num(REASON_MAX) },
              )}
              value={reason}
              isDisabled={readOnly}
              validationBehavior="aria"
              onChange={setReason}
            >
              <Textarea />
            </FormField>
          ) : null}
        </>
      )}
    </SheetForm>
  );
}
