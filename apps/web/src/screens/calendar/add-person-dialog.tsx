// "Add person" to a group booking (M2-12). POST /v1/bookings/{id}/attendees with `{contact_id}` through the shared write.
//
// Who can be chosen: whoever POST /v1/search finds (M3-01), by name (2+ characters, when the text has a letter) or by
// phone (6+ digits, when it does not). Typing is debounced and a newer text cancels the older request (contact-search.ts).
// What is typed goes in the request body only: never in an address, a query key, a title, storage or a log, and it is
// not kept past this form. The API answers an id and a name per person (no phone, no date of birth), 50 a page with a
// cursor behind "Show more" and no total. People already on the booking are not offered (a person who was removed can
// be added again).
//
// A full session: the API answers 409 `capacity_full` and only then does this ask "Add anyway?" with a reason (1 to
// 300 characters), and sends the same add again with `overbook: {reason}`: a different body, so a new key. Whether the
// caller may overbook is not known in the browser: a 403 says "You are not allowed to overbook." and nothing is added.
import { i18n } from '@lingui/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ListBox, ListBoxItem, Text } from 'react-aria-components';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { formatDateOnly, type Place } from '@/lib/format';
import { useFallbackFocus } from '@/records/focus';
import { RecordProblem } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { isCapacityFull } from './attendee-rules';
import { refusalText, useAddAttendee } from './attendee-writes';
import { REASON_MAX } from './cancel-booking-dialog';
import { type Found, useContactSearch } from './contact-search';
import { useFocusFirst } from './focus-first';
import { classify, MIN_NAME, MIN_PHONE_DIGITS } from './search-term';
import { bookingWord } from './words';

type Add = ReturnType<typeof useAddAttendee>;

/** The API's longest name search (SearchRequest.name); a phone is shorter, and 40 characters hold any number. */
const SEARCH_MAX = 200;

const someone = () => t('calendar.attendee.hidden', "Person you can't see");

/**
 * The second line of a row, so two people with one name can be told apart: the last four digits of the primary phone
 * (never the whole number) and the date of birth in the Location's format. Only what the API sent: a null is not shown,
 * and nothing is written when neither came.
 */
function detailOf(r: Found, place: Place): string {
  const last4 = r.phone_last4
    ? t('calendar.add.phoneEnds', 'ending {digits}', { digits: r.phone_last4 })
    : '';
  const born = r.date_of_birth ? formatDateOnly(r.date_of_birth, place) : '';
  return [last4, born].filter(Boolean).join(' · ');
}

/** What a row is called: the name, else its second line; null when the API sent neither (the row is then not selectable). */
const titleOf = (r: Found, place: Place): string | null => r.name || detailOf(r, place) || null;

/** "{n} found so far, more to show", in the plural form the language needs (a catalogue may give each form). */
function foundMore(n: number): string {
  const form = new Intl.PluralRules(i18n.locale || undefined).select(n);
  const count = num(n);
  return form === 'one'
    ? t('calendar.add.foundMore.one', '{count} person found so far, more to show', { count })
    : t(`calendar.add.foundMore.${form}`, '{count} people found so far, more to show', { count });
}

interface Chosen {
  id: string;
  name: string;
}

function AddForm({
  bookingId,
  taken,
  place,
  write,
  refusal,
  onClose,
  onAdded,
}: {
  bookingId: string;
  /** Contact ids already on the booking (not removed) */
  taken: ReadonlySet<string>;
  place: Place;
  write: Add['write'];
  refusal: Add['refusal'];
  onClose: () => void;
  onAdded: (name: string) => void;
}) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  const [overbook, setOverbook] = useState<Chosen | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const alertRef = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const failuresAtOpen = useRef(write.failures);
  const word = lower(bookingWord());

  // what is typed: classified, and searched for once it is a term the API takes (debounced, stale answers dropped)
  const typed = useMemo(() => classify(filter), [filter]);
  const search = useContactSearch(typed);
  const found = search.state;
  const shown = useMemo(
    () =>
      found.phase === 'ready' && typed.kind === 'term' ? found.rows.filter((r) => !taken.has(r.id)) : [],
    [found, typed, taken],
  );

  useFocusFirst(root, overbook ? 'textarea' : 'input');
  const full = overbook !== null;
  const message = refusalText(write, refusal, full);

  // a refusal that is shown, or a check of the reason that failed: the field to fix, else the message
  useEffect(() => {
    if (write.failures === failuresAtOpen.current && checks === 0) return;
    (root.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? alertRef.current)?.focus();
  }, [write.failures, checks]);

  const send = async (who: Chosen, why?: string) => {
    const written = await write.submit({ id: bookingId, contactId: who.id, ...(why ? { reason: why } : {}) });
    if (written) {
      onAdded(who.name);
      return;
    }
    // the list was out of date (the person is already on it): read the booking again, so it shows who is there
    if (refusal.current?.fieldErrors.some((f) => f.code === 'duplicate')) {
      void queryClient.invalidateQueries({ queryKey: ['bookings'] });
    }
    // full: ask whether to add anyway, now that the API has said so (never before)
    if (!why && isCapacityFull(refusal.current)) {
      write.reset();
      setOverbook(who);
    }
  };

  const submitOverbook = async () => {
    const trimmed = reason.trim();
    if (!overbook) return;
    if (trimmed.length === 0) {
      setReasonError(t('calendar.overbook.reasonRequired', 'Give a reason.'));
      setChecks((n) => n + 1);
      return;
    }
    setReasonError(null);
    await send(overbook, trimmed);
  };

  if (overbook) {
    return (
      <div ref={root}>
        <form
          noValidate
          aria-busy={write.pending}
          onSubmit={(e) => {
            e.preventDefault();
            void submitOverbook();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('calendar.overbook.title', 'Over capacity')}</DialogTitle>
            <DialogDescription>
              {t('calendar.overbook.description', 'This {booking} is full. Add {name} anyway?', {
                booking: word,
                name: overbook.name,
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 px-6 pt-4">
            <FormErrorSummary ref={alertRef} message={message} />
            <Field
              label={t('calendar.overbook.reason', 'Reason for going over capacity')}
              value={reason}
              isInvalid={!!reasonError}
              errorMessage={reasonError ?? ''}
              onChange={(v) => {
                setReason(v);
                setReasonError(null);
              }}
            >
              <Textarea maxLength={REASON_MAX} />
            </Field>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onPress={() => {
                write.reset();
                setOverbook(null);
              }}
              isDisabled={write.pending}
            >
              {t('calendar.overbook.back', 'Back')}
            </Button>
            <Button type="submit" isPending={write.pending}>
              {({ isPending }) =>
                isPending ? (
                  <>
                    <Spinner decorative size="sm" tone="current" />
                    {t('calendar.overbook.adding', 'Adding…')}
                  </>
                ) : (
                  t('calendar.overbook.submit', 'Add anyway')
                )
              }
            </Button>
          </DialogFooter>
        </form>
      </div>
    );
  }

  const ready = found.phase === 'ready' && typed.kind === 'term' ? found : null;
  const stale = ready?.stale === true;
  const hasNext = ready !== null && ready.next !== null && !stale;
  // one polite line says where the search is; it stays on the page in every state (empty on an error)
  let status = '';
  if (typed.kind === 'empty') status = t('calendar.add.prompt', 'Type a name or a phone number to search.');
  else if (typed.kind === 'short')
    status =
      typed.of === 'name'
        ? t('calendar.add.shortName', 'Type at least {count} characters of the name.', {
            count: num(MIN_NAME),
          })
        : t('calendar.add.shortPhone', 'Type at least {count} digits of the phone number.', {
            count: num(MIN_PHONE_DIGITS),
          });
  else if (found.phase === 'error') status = '';
  else if (!ready || stale) status = t('calendar.add.searching', 'Searching…');
  else if (shown.length > 0)
    status = hasNext
      ? foundMore(shown.length)
      : t('calendar.add.found', '{count} found', { count: num(shown.length) });
  else if (hasNext)
    status = t(
      'calendar.add.allOnMore',
      'Everyone found so far is already on this {booking}. Show more to keep looking.',
      { booking: word },
    );
  else
    status =
      ready.rows.length === 0
        ? t('calendar.add.noMatch', 'No matches.')
        : t('calendar.add.allOn', 'Everyone found is already on this {booking}.', { booking: word });
  const moreFailed = ready !== null && ready.more === 'error';
  const failed = found.phase === 'error' && typed.kind === 'term';
  return (
    <div ref={root} aria-busy={write.pending}>
      <DialogHeader>
        <DialogTitle>{t('calendar.add.title', 'Add person')}</DialogTitle>
        <DialogDescription>
          {t('calendar.add.description', 'Choose who to add to this {booking}.', { booking: word })}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-4">
        <FormErrorSummary ref={alertRef} message={message} />
        <Field
          label={t('calendar.add.search', 'Search by name or phone')}
          description={t(
            'calendar.add.searchHelp',
            'A name needs {names} characters, a phone number {digits} digits.',
            { names: num(MIN_NAME), digits: num(MIN_PHONE_DIGITS) },
          )}
          value={filter}
          onChange={setFilter}
        >
          <Input
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            enterKeyHint="search"
            spellCheck={false}
            maxLength={SEARCH_MAX}
          />
        </Field>
        {failed ? (
          <RecordProblem error={found.phase === 'error' ? found.error : null} onRetry={search.retry} />
        ) : null}
        {found.phase === 'loading' && typed.kind === 'term' ? (
          <div aria-hidden="true" className="flex flex-col gap-2">
            {['a', 'b', 'c'].map((k) => (
              <Skeleton key={k} className="h-8 w-full" />
            ))}
          </div>
        ) : null}
        {shown.length > 0 ? (
          // older rows stay while the newer text is being searched: dimmed, and not offered until the answer comes
          <div inert={stale} className={stale ? 'opacity-60' : undefined}>
            <ListBox
              aria-label={t('calendar.add.list', 'People to add')}
              selectionMode="none"
              items={shown}
              onAction={(key) => {
                const picked = shown.find((r) => r.id === key);
                const title = picked ? titleOf(picked, place) : null;
                if (picked && title && !write.pending) void send({ id: picked.id, name: title });
              }}
              className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[color:var(--color-line)] p-1 outline-none"
            >
              {(r: Found) => {
                const title = titleOf(r, place);
                // a second line only when there is a name to put it under
                const second = r.name ? detailOf(r, place) : '';
                return (
                  <ListBoxItem
                    id={r.id}
                    textValue={[title ?? someone(), second].filter(Boolean).join(' ')}
                    isDisabled={title === null}
                    className="flex min-h-8 cursor-default flex-col justify-center rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none data-[disabled]:text-[color:var(--color-muted)] data-[hovered]:bg-[var(--color-canvas)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]"
                  >
                    <Text slot="label">{title ?? someone()}</Text>
                    {second ? (
                      <Text
                        slot="description"
                        className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                      >
                        {second}
                      </Text>
                    ) : null}
                  </ListBoxItem>
                );
              }}
            </ListBox>
          </div>
        ) : null}
        <div
          className={`flex flex-wrap items-center justify-between gap-2${status || hasNext ? '' : ' sr-only'}`}
        >
          <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {status}
          </p>
          {hasNext ? (
            <Button size="sm" variant="outline" isPending={ready?.more === 'loading'} onPress={search.more}>
              {t('calendar.add.showMore', 'Show more')}
            </Button>
          ) : null}
        </div>
        {moreFailed ? (
          <FormErrorSummary
            message={t('calendar.add.moreFailed', 'More people could not be loaded. Try again.')}
          />
        ) : null}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={write.pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function AddPersonDialog({
  open,
  bookingId,
  taken,
  place,
  onClose,
  onAdded,
  fallbackFocus,
}: {
  open: boolean;
  bookingId: string;
  taken: ReadonlySet<string>;
  place: Place;
  onClose: () => void;
  /** the person is on the booking (and the booking was read again) */
  onAdded: (name: string) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  // the write outlives the form, so Escape cannot lose a running add
  const { write, refusal } = useAddAttendee(bookingId);
  const reset = useRef(write.reset);
  reset.current = write.reset;
  useEffect(() => {
    if (open) reset.current();
  }, [open]);
  useFallbackFocus(open, fallbackFocus);
  return (
    <DialogContent
      isOpen={open}
      isDismissable={false}
      isKeyboardDismissDisabled={write.pending}
      onOpenChange={(next) => !next && !write.pending && onClose()}
    >
      <AddForm
        bookingId={bookingId}
        taken={taken}
        place={place}
        write={write}
        refusal={refusal}
        onClose={onClose}
        onAdded={onAdded}
      />
    </DialogContent>
  );
}
