// "Add person" to a group booking (M2-12). POST /v1/bookings/{id}/attendees with `{contact_id}` through the shared write.
//
// Who can be chosen: there is NO Contact search route (GET /v1/contacts takes only `limit` and a cursor), so this is
// the smallest honest picker: the Contacts the API lists, 25 a page with "Load more", names only, and a filter box
// that narrows the rows ALREADY LOADED in the browser. What is typed is never sent anywhere (not in an address, not in
// a query key) and never kept: it lives in this form's state. Known gap: a real Contact search route is needed; until
// then a person who is not on a loaded page is reached with Load more. People already on the booking are not offered
// (a person who was removed can be added again).
//
// A full session: the API answers 409 `capacity_full` and only then does this ask "Add anyway?" with a reason (1 to
// 300 characters), and sends the same add again with `overbook: {reason}`: a different body, so a new key. Whether the
// caller may overbook is not known in the browser: a 403 says "You are not allowed to overbook." and nothing is added.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ListBox, ListBoxItem, Text } from 'react-aria-components';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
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
import { useCursorList } from '@/records/hooks';
import { RecordProblem } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { isCapacityFull } from './attendee-rules';
import { refusalText, useAddAttendee } from './attendee-writes';
import { REASON_MAX } from './cancel-booking-dialog';
import { useFocusFirst } from './focus-first';
import { bookingWord } from './words';

type Contact = components['schemas']['Contact'];
type Add = ReturnType<typeof useAddAttendee>;

/** Contacts to a page: the size of one list page here (the Contacts screen uses the server's default). */
const PAGE_SIZE = 25;

const someone = () => t('calendar.attendee.hidden', "Person you can't see");

/**
 * The second line of a row, from the same list answer, so two people with one name can be told apart: the last four
 * digits of the primary phone (never the whole number) and the date of birth in the Location's format. Only what the API
 * sent: an omitted field is not shown, and nothing is written when neither came.
 */
function detailOf(c: Contact, place: Place): string {
  const points = c.contact_points ?? [];
  const phone = (
    points.find((p) => p.kind === 'phone' && p.primary) ?? points.find((p) => p.kind === 'phone')
  )?.display;
  const last4 = phone ? phone.replace(/\D/g, '').slice(-4) : '';
  const born = c.date_of_birth ? formatDateOnly(c.date_of_birth, place) : '';
  return [last4 ? `•••• ${last4}` : '', born].filter(Boolean).join(' · ');
}

/** What a row is called: the name, else its second line; null when the API sent neither (the row is then not selectable). */
const titleOf = (c: Contact, place: Place): string | null => c.name || detailOf(c, place) || null;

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
  const list = useCursorList<Contact>({
    key: ['contacts', 'picker'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts', { params: { query: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) } } }),
  });
  const [filter, setFilter] = useState('');
  const [overbook, setOverbook] = useState<Chosen | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const alertRef = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const failuresAtOpen = useRef(write.failures);
  const word = lower(bookingWord());

  // the people on offer: the loaded rows, minus those already on the booking, narrowed by the filter (in the browser)
  const shown = useMemo(() => {
    const needle = filter.trim().toLocaleLowerCase();
    return list.rows.filter(
      (c) =>
        !taken.has(c.id) && (needle === '' || (titleOf(c, place) ?? '').toLocaleLowerCase().includes(needle)),
    );
  }, [list.rows, taken, filter, place]);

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

  const loaded = list.rows.length;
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
          label={t('calendar.add.filter', 'Filter by name')}
          description={t('calendar.add.filterHelp', 'Narrows the people loaded below.')}
          value={filter}
          onChange={setFilter}
        >
          <Input autoComplete="off" />
        </Field>
        {list.isPending ? (
          <div role="status" aria-busy="true" className="flex flex-col gap-2">
            <span className="sr-only">{t('states.loading', 'Loading')}</span>
            {['a', 'b', 'c'].map((k) => (
              <Skeleton key={k} className="h-8 w-full" />
            ))}
          </div>
        ) : list.isError && loaded === 0 ? (
          <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
        ) : (
          <>
            {shown.length === 0 ? (
              <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                {loaded === 0
                  ? t('calendar.add.none', 'There is nobody to add yet.')
                  : filter.trim() !== ''
                    ? list.hasNextPage
                      ? t(
                          'calendar.add.noMatchMore',
                          'Nobody loaded matches that name. Load more to look further.',
                        )
                      : t('calendar.add.noMatch', 'Nobody loaded matches that name.')
                    : t('calendar.add.allOn', 'Everyone loaded is already on this {booking}.', {
                        booking: word,
                      })}
              </p>
            ) : (
              <ListBox
                aria-label={t('calendar.add.list', 'People to add')}
                selectionMode="none"
                items={shown}
                onAction={(key) => {
                  const picked = shown.find((c) => c.id === key);
                  const title = picked ? titleOf(picked, place) : null;
                  if (picked && title && !write.pending) void send({ id: picked.id, name: title });
                }}
                className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[color:var(--color-line)] p-1 outline-none"
              >
                {(c) => {
                  const title = titleOf(c, place);
                  // a second line only when there is a name to put it under
                  const second = c.name ? detailOf(c, place) : '';
                  return (
                    <ListBoxItem
                      id={c.id}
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
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
                {filter.trim() !== ''
                  ? t('calendar.add.matching', '{shown} of {count} loaded match', {
                      shown: num(shown.length),
                      count: num(loaded),
                    })
                  : t('calendar.add.loaded', '{count} people loaded', { count: num(loaded) })}
              </p>
              {list.hasNextPage ? (
                <Button
                  size="sm"
                  variant="outline"
                  isPending={list.isFetchingNextPage}
                  onPress={() => void list.fetchNextPage()}
                >
                  {t('records.loadMore', 'Load more')}
                </Button>
              ) : null}
            </div>
            {list.isError ? (
              <FormErrorSummary
                message={t('calendar.add.loadFailed', 'More people could not be loaded. Try again.')}
              />
            ) : null}
          </>
        )}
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
