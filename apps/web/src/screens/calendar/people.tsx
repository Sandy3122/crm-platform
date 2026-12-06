// The People section of the booking sheet (M2-10 read, M2-12 write): who is on the booking, and what can be done with
// each person, by their status. A booked person is offered Confirm, Mark attended, Mark no-show and Remove; a
// confirmed one the last three; a person marked attended, marked no-show or removed none. Each is a button on the row,
// never a menu. Confirm runs at once. Remove asks who cancelled (patient or clinic, M6-04a; it is undone by adding the
// person again). Mark attended and Mark no-show ask first (M3-13, DESIGN_SYSTEM.md "Confirming an action"): attended
// moves the funnel and neither can be undone here, so the shared confirm dialog names the person and the action, and
// its safe button has the focus.
//
// After a press the booking is read again (attendees, and the calendar's block with its "n of capacity"), a screen
// reader hears the result in the sheet's own live region, and focus goes to the person's next action, or to their row
// when nothing is left to do. A refusal is a banner above the list and takes focus (while a confirm dialog is open it
// is shown in the dialog instead); the last person cannot be removed and the banner then offers "Cancel the booking
// instead".
//
// Names: at most ten people are named (the Contact read is one per person); the rest are counted and have no buttons.
// The list keeps the order the API gives, except past ten, where removed people go last so the ones to act on are named.
import { useQueryClient } from '@tanstack/react-query';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import type { Place } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { useContactNameQuery } from '@/records/contact-name';
import { lower, num, t } from '@/records/t';
import { AddPersonDialog } from './add-person-dialog';
import {
  type AttendeeAction,
  actionDone,
  actionLabel,
  actionsFor,
  isLastAttendee,
  RESULT_STATUS,
} from './attendee-rules';
import { type CancelCode, refusalText, useAttendeeAction } from './attendee-writes';
import type { BookingDetail } from './data';
import { cancelledByWord, WhoCancelled, whoRequired } from './who-cancelled';
import { attendeeStatusWord, bookingWord } from './words';

/** How many people are named; the rest are counted. */
export const MAX_NAMED = 10;

type Attendee = BookingDetail['attendees'][number];

const hidden = () => t('calendar.attendee.hidden', "Person you can't see");

function Row({
  attendee,
  editable,
  sole,
  pending,
  rowRef,
  onAct,
}: {
  attendee: Attendee;
  editable: boolean;
  /** the only person not removed: no Remove (the API refuses the last one) */
  sole: boolean;
  pending: boolean;
  rowRef: (el: HTMLLIElement | null) => void;
  onAct: (attendee: Attendee, action: AttendeeAction, name: string) => void;
}) {
  const contactId = attendee.contact_id;
  const read = useContactNameQuery(contactId);
  const name = contactId && read.data ? read.data : undefined;
  const removed = attendee.status === 'cancelled';
  const muted = removed ? 'text-[color:var(--color-muted)]' : '';
  let who: ReactNode;
  if (!contactId) {
    who = <span className="text-[color:var(--color-muted)]">{hidden()}</span>;
  } else if (read.isPending) {
    who = <Skeleton className="inline-block h-4 w-32 align-middle" />;
  } else if (name) {
    who = (
      <Link
        to={recordPath('contact', contactId)}
        className={`rounded-[var(--radius-control)] underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)] ${removed ? 'text-[color:var(--color-muted)]' : 'text-[color:var(--color-accent)]'}`}
      >
        {name}
      </Link>
    );
  } else {
    who = <span className="text-[color:var(--color-muted)]">{hidden()}</span>;
  }
  const actions = editable ? actionsFor(attendee.status, sole) : [];
  const called = name ?? hidden();
  const cancelledBy = removed ? cancelledByWord(attendee.cancel_reason_code) : null;
  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      data-attendee-id={attendee.id}
      className="flex flex-col gap-1.5 py-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className={`min-w-0 break-words ${muted}`}>{who}</span>
        <span className="flex items-center gap-2 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
          {attendee.overbooked ? (
            <Badge variant="outline">{t('calendar.people.overCapacity', 'Over capacity')}</Badge>
          ) : null}
          {attendeeStatusWord(attendee.status, !editable)}
        </span>
      </div>
      {cancelledBy ? (
        <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">{cancelledBy}</p>
      ) : null}
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-2.5">
          {actions.map((action) => (
            <Button
              key={action}
              size="sm"
              // marking attended is what moves the funnel and cannot be undone here: it is the row's main button
              variant={action === 'attended' ? 'default' : 'outline'}
              isPending={pending}
              aria-label={t('calendar.people.actionFor', '{action}, {name}', {
                action: actionLabel(action),
                name: called,
              })}
              className="min-w-6 data-[pending]:opacity-60"
              onPress={() => onAct(attendee, action, called)}
            >
              {actionLabel(action)}
            </Button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

export function People({
  bookingId,
  attendees,
  capacity,
  editable,
  place,
  announce,
  onCancelBooking,
}: {
  bookingId: string;
  attendees: Attendee[];
  capacity: number;
  /** the booking is booked (not cancelled): the actions are offered */
  editable: boolean;
  /** the Location's formats, for the dates of birth in the picker */
  place: Place;
  announce: (text: string) => void;
  /** opens the cancel form (it lives in the sheet, which also has a "Cancel booking" button) */
  onCancelBooking: () => void;
}) {
  const { write, refusal } = useAttendeeAction(bookingId);
  const queryClient = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  /** the person and action waiting for a yes (Mark attended, Mark no-show) */
  const [ask, setAsk] = useState<{ attendee: Attendee; action: AttendeeAction; name: string } | null>(null);
  /** Remove: who cancelled (a required choice), and the message when it is missing */
  const [who, setWho] = useState<CancelCode | null>(null);
  const [whoError, setWhoError] = useState<string | null>(null);
  const [whoChecks, setWhoChecks] = useState(0);
  const [bannerFocus, setBannerFocus] = useState(false);
  const asking = useRef(false);
  asking.current = ask !== null;
  const lastAsked = useRef<string | null>(null);
  /** the person who was just acted on, and the status they will have: focus goes to their row once the list shows it */
  const [focus, setFocus] = useState<{ id: string; status: string } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const bannerRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const resetRef = useRef(write.reset);
  resetRef.current = write.reset;
  const word = bookingWord();

  const ordered = useMemo(
    () =>
      attendees.length > MAX_NAMED
        ? [
            ...attendees.filter((a) => a.status !== 'cancelled'),
            ...attendees.filter((a) => a.status === 'cancelled'),
          ]
        : attendees,
    [attendees],
  );
  const named = showAll ? ordered : ordered.slice(0, MAX_NAMED);
  const more = ordered.length - named.length;
  // everyone not removed is "on" the booking: a removed person can be added again
  const active = attendees.filter((a) => a.status !== 'cancelled').length;
  const taken = useMemo(
    () =>
      new Set(
        attendees.filter((a) => a.status !== 'cancelled' && a.contact_id).map((a) => a.contact_id as string),
      ),
    [attendees],
  );
  // a read-only booking has no use for an old refusal
  const message = editable && !ask ? refusalText(write, refusal) : null;
  const lastPerson = isLastAttendee(refusal.current) && !!message;

  useEffect(() => {
    if (write.failures > 0 && !asking.current) bannerRef.current?.focus();
  }, [write.failures]);

  // the dialog has closed on a refusal: the banner takes focus once the dialog's own focus return is done. The
  // setTimeout is on purpose: the dialog returns focus to its opener in its own cleanup after this effect, so focusing
  // the banner at once would be undone; one task later it wins.
  useEffect(() => {
    if (!bannerFocus || ask) return;
    const id = window.setTimeout(() => {
      bannerRef.current?.focus();
      setBannerFocus(false);
    }, 0);
    return () => window.clearTimeout(id);
  }, [bannerFocus, ask]);

  // "the last person" no longer holds once someone else is on the booking: the banner goes away
  useEffect(() => {
    if (active > 1 && isLastAttendee(refusal.current)) resetRef.current();
  }, [active, refusal]);

  // once the list shows the new status: the person's next action, or their row
  useEffect(() => {
    if (!focus) return;
    const row = rows.current.get(focus.id);
    const now = attendees.find((a) => a.id === focus.id);
    if (now?.status !== focus.status) return;
    // a row moved past the named ten (a removed person goes last) is not on the page: Add person, never the page itself
    (row?.querySelector<HTMLElement>('button') ?? row ?? addRef.current)?.focus();
    setFocus(null);
  }, [focus, attendees]);

  // "Show all": focus goes to the first person who was not on the page before
  const firstExtra = ordered[MAX_NAMED]?.id;
  useEffect(() => {
    if (showAll && firstExtra) rows.current.get(firstExtra)?.focus();
  }, [showAll, firstExtra]);

  const act = async (attendee: Attendee, action: AttendeeAction, name: string, reasonCode?: CancelCode) => {
    const done = await write.submit({ id: bookingId, attendeeId: attendee.id, action, reasonCode });
    if (!done) {
      // the person's state moved on elsewhere (someone else marked or removed them): read the booking again, so the buttons are the real ones
      if (
        refusal.current?.fieldErrors.some((f) => f.code === 'not_allowed_now' || f.code === 'last_attendee')
      ) {
        void queryClient.invalidateQueries({ queryKey: ['bookings'] });
      }
      return false;
    }
    announce(actionDone(action, name, word));
    setFocus({ id: attendee.id, status: RESULT_STATUS[action] });
    return true;
  };

  /** Mark attended, Mark no-show and Remove ask first; Confirm runs at once. */
  const press = (attendee: Attendee, action: AttendeeAction, name: string) => {
    if (action === 'attended' || action === 'no_show' || action === 'cancel') {
      lastAsked.current = attendee.id;
      write.reset();
      setWho(null);
      setWhoError(null);
      setAsk({ attendee, action, name });
      return;
    }
    void act(attendee, action, name);
  };

  if (attendees.length === 0 && !(editable && capacity > 1)) return null;
  return (
    <section aria-labelledby="calendar-people" className="mt-6 flex flex-col gap-1">
      <div className="flex items-center justify-between gap-3">
        <h3 id="calendar-people" className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
          {t('calendar.sheet.people', 'People')}
        </h3>
        {editable && capacity > 1 ? (
          <Button ref={addRef} size="sm" variant="outline" onPress={() => setAddOpen(true)}>
            <Icon icon={UserPlus} name="UserPlus" className="size-4" />
            {t('calendar.people.add', 'Add person')}
          </Button>
        ) : null}
      </div>
      <FormErrorSummary
        ref={bannerRef}
        message={message}
        action={
          lastPerson ? (
            <Button size="sm" variant="outline" onPress={onCancelBooking}>
              {t('calendar.people.cancelInstead', 'Cancel the {booking} instead', {
                booking: lower(word),
              })}
            </Button>
          ) : undefined
        }
      />
      <ul
        aria-busy={write.pending}
        className="flex flex-col divide-y divide-[var(--color-line)] text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
      >
        {named.map((a) => (
          <Row
            key={a.id}
            attendee={a}
            editable={editable}
            sole={active === 1}
            pending={write.pending}
            rowRef={(el) => {
              if (el) rows.current.set(a.id, el);
              else rows.current.delete(a.id);
            }}
            onAct={press}
          />
        ))}
      </ul>
      {more > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('calendar.sheet.more', 'and {count} more', { count: num(more) })}
          </p>
          <Button size="sm" variant="outline" onPress={() => setShowAll(true)}>
            {t('calendar.people.showAll', 'Show all {count}', { count: num(ordered.length) })}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={ask !== null}
        onClose={() => {
          write.reset();
          setAsk(null);
        }}
        title={
          ask?.action === 'cancel'
            ? t('calendar.people.confirmRemove.title', 'Remove {name}?', { name: ask.name })
            : ask?.action === 'no_show'
              ? t('calendar.people.confirmNoShow.title', 'Mark {name} as no-show?', { name: ask.name })
              : t('calendar.people.confirmAttended.title', 'Mark {name} as attended?', {
                  name: ask?.name ?? '',
                })
        }
        description={
          ask?.action === 'cancel'
            ? t(
                'calendar.people.confirmRemove.description',
                'They are taken off the {booking}. You can add them again.',
                {
                  booking: lower(word),
                },
              )
            : ask?.action === 'no_show'
              ? t('calendar.people.confirmNoShow.description', 'This cannot be undone here.')
              : t(
                  'calendar.people.confirmAttended.description',
                  'If the person has an open {lead}, it moves to the next stage. This cannot be undone here.',
                  { lead: lower(entityLabel('inquiry', 'one')) },
                )
        }
        confirmLabel={ask ? actionLabel(ask.action) : ''}
        pendingLabel={t('calendar.people.saving', 'Saving…')}
        cancelLabel={t('calendar.people.notNow', 'Not now')}
        write={{ ...write, message: refusalText(write, refusal) }}
        fallbackFocus={() =>
          (lastAsked.current ? (rows.current.get(lastAsked.current) ?? null) : null) ?? addRef.current
        }
        checks={whoChecks}
        onConfirm={() => {
          if (!ask) return;
          if (ask.action === 'cancel' && !who) {
            setWhoError(whoRequired());
            setWhoChecks((n) => n + 1);
            return;
          }
          void act(
            ask.attendee,
            ask.action,
            ask.name,
            ask.action === 'cancel' ? (who ?? undefined) : undefined,
          ).then((done) => {
            if (done) setAsk(null);
            else if (isLastAttendee(refusal.current)) {
              // the last person: the dialog gives way to the banner, which offers "Cancel the booking instead"
              setAsk(null);
              setBannerFocus(true);
            }
          });
        }}
      >
        {ask?.action === 'cancel' ? (
          <WhoCancelled
            value={who}
            error={whoError}
            onChange={(code) => {
              setWho(code);
              setWhoError(null);
            }}
          />
        ) : null}
      </ConfirmDialog>
      <AddPersonDialog
        open={addOpen}
        bookingId={bookingId}
        taken={taken}
        place={place}
        fallbackFocus={() => addRef.current}
        onClose={() => setAddOpen(false)}
        onAdded={(name) => {
          setAddOpen(false);
          write.reset(); // an old "last person" refusal is over: there are two now
          announce(t('calendar.people.added', '{name} added', { name }));
        }}
      />
    </section>
  );
}
