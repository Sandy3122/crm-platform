// "Pick the patient" for a held thread (M4-09): a dialog over the thread, a lazy chunk. The search is the Calendar's own
// (calendar/contact-search.ts): typed text travels in a POST body only, never in an address, a query key or storage, and
// nothing is searched, and no candidate shown, until something is typed. The API never lists candidates for a thread.
// The pick is sent as `{contact_id}` (resolve-hold: no If-Match, the hold resolves once). 409 and 400 are said in words and
// the dialog stays open.
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { ListBox, ListBoxItem, Text } from 'react-aria-components';
import { api } from '@/api/client';
import { apiErrorFrom } from '@/api/errors';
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
import { toast } from '@/components/ui/toast';
import type { Place } from '@/lib/format';
import { detailOf, type Found, someone, titleOf } from '@/records/found-text';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { createKeyKeeper, isUnknownOutcome } from '@/records/write-rules';
import { useContactSearch } from '../calendar/contact-search';
import { useFocusFirst } from '../calendar/focus-first';
import { classify, MIN_NAME, MIN_PHONE_DIGITS } from '../calendar/search-term';
import { Patient, Patients, patientsWord, patientWord, refusalWords } from './words';

const SEARCH_MAX = 200;

export default function PickPatientDialog({
  id,
  place,
  onPicked,
  onClose,
}: {
  id: string;
  place: Place;
  /** told with the chosen person's name once the hold is resolved, so the heading has it before any list is read again */
  onPicked: (name: string | null) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const keys = useRef(createKeyKeeper());
  const root = useRef<HTMLDivElement>(null);

  const typed = useMemo(() => classify(filter), [filter]);
  const search = useContactSearch(typed);
  const found = search.state;
  const ready = found.phase === 'ready' && typed.kind === 'term' ? found : null;
  const stale = ready?.stale === true;
  const shown = ready?.rows ?? [];
  useFocusFirst(root, 'input');

  let status: string;
  if (typed.kind === 'empty') status = t('inbox.pick.prompt', 'Type a name or a phone number to search.');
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
  else if (shown.length > 0) status = t('calendar.add.found', '{count} found', { count: num(shown.length) });
  else status = t('calendar.add.noMatch', 'No matches.');

  const submit = async () => {
    if (!picked || lock.current) return;
    lock.current = true;
    setPending(true);
    setMessage(null);
    try {
      const body = { contact_id: picked };
      const result = await api().POST('/v1/conversations/{id}/resolve-hold', {
        params: { path: { id }, header: { 'Idempotency-Key': keys.current.begin(body) } },
        body,
      });
      if (result.response.ok) {
        keys.current.settle('known');
        await queryClient.invalidateQueries({ queryKey: ['conversations'] });
        onPicked(shown.find((r) => r.id === picked)?.name ?? null);
        toast(t('inbox.pick.done', '{patient} chosen', { patient: Patient() }));
        onClose();
        return;
      }
      const error = await apiErrorFrom(result.response, result.error);
      keys.current.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
      setMessage(refusalWords(error));
      // the thread may have a patient already (409): read it again so the screen agrees with the server
      if (error.status === 409) void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    } catch (error) {
      keys.current.settle('unknown');
      setMessage(refusalWords(error));
    } finally {
      lock.current = false;
      setPending(false);
    }
  };

  return (
    <DialogContent
      isOpen
      isDismissable={false}
      isKeyboardDismissDisabled={pending}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <div ref={root}>
        <DialogHeader>
          <DialogTitle>{t('inbox.pick.title', 'Pick the {patient}', { patient: patientWord() })}</DialogTitle>
          <DialogDescription>
            {t('inbox.pick.description', 'Search for the {patient} this number belongs to.', {
              patient: patientWord(),
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 px-6 pt-4">
          <FormErrorSummary message={message} />
          <Field
            label={t('inbox.pick.search', 'Search {patients}', { patients: patientsWord() })}
            value={filter}
            onChange={(v) => {
              setFilter(v);
              setPicked(null);
              setMessage(null);
            }}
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
          {found.phase === 'error' && typed.kind === 'term' ? (
            <RecordProblem error={found.error} onRetry={search.retry} />
          ) : null}
          {found.phase === 'loading' && typed.kind === 'term' ? (
            <div aria-hidden="true" className="flex flex-col gap-2">
              {['a', 'b', 'c'].map((k) => (
                <Skeleton key={k} className="h-8 w-full" />
              ))}
            </div>
          ) : null}
          {shown.length > 0 ? (
            <div inert={stale} className={stale ? 'opacity-60' : undefined}>
              <ListBox
                aria-label={t('inbox.pick.list', '{patients} found', { patients: Patients() })}
                selectionMode="single"
                disallowEmptySelection={false}
                selectedKeys={picked ? [picked] : []}
                onSelectionChange={(keys) => {
                  const next = [...keys][0];
                  setPicked(next === undefined ? null : String(next));
                  setMessage(null);
                }}
                items={shown}
                className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[color:var(--color-line)] p-1 outline-none"
              >
                {(r: Found) => {
                  const title = titleOf(r, place);
                  const second = r.name ? detailOf(r, place) : '';
                  return (
                    <ListBoxItem
                      id={r.id}
                      textValue={[title ?? someone(), second].filter(Boolean).join(' ')}
                      isDisabled={title === null}
                      className="flex min-h-8 cursor-default flex-col justify-center rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none data-[disabled]:text-[color:var(--color-muted)] data-[hovered]:bg-[var(--color-canvas)] data-[selected]:bg-[color-mix(in_srgb,var(--color-accent)_12%,var(--color-surface))] border-s-[3px] border-s-transparent data-[selected]:border-s-[var(--color-accent)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]"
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
          <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {status}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onPress={onClose} isDisabled={pending}>
            {t('form.cancel', 'Cancel')}
          </Button>
          <Button isDisabled={picked === null || pending} onPress={() => void submit()}>
            {pending ? <Spinner decorative size="sm" tone="current" /> : null}
            {t('inbox.pick.use', 'Use this {patient}', { patient: patientWord() })}
          </Button>
        </DialogFooter>
      </div>
    </DialogContent>
  );
}
