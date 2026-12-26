// The Contact's "sharing with ad platforms" section (M16-11a part 2, PADR-101 amendment 8). It answers one question: may results
// about this person be reported back to ad platforms (Meta, Google)? Yes, no, or no choice recorded (which means they may). The
// server decides the answer; this section says it with its date and source, says when a "yes" from a form is waiting because
// an earlier "no" stands, and lets staff add a "no" or a "yes". Nothing earlier is changed: a record is only added.
//
// It is its own lazy chunk, read only when the Contact screen is open. Designed states: loading (the skeleton), error with a
// retry, empty ("no choice recorded"), the answer, a waiting yes, a yes behind an opt-out or a hold, saving, a refusal in words,
// merged or erased (the record is read again and the page says so), read-only and "someone changed this first" (the answer
// is read again before every save; if it moved, or cannot be read, nothing is sent). A 403 on the read draws nothing: no
// blank section, no error. The buttons are drawn only when the server's answer allows it (`Allow`) (a 403 on a write, from a
// stale page, takes them away too). A hold is read only by people who may see holds; for the others the person is not found.
// Dates are in the Location's zone and wrapped as bidi isolates; the record word is the business's own.
import { useQueryClient } from '@tanstack/react-query';
import { Ban, Check, CircleHelp } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { ApiError } from '@/api/errors';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { useLocations } from '@/records/lookups';
import { useWrite } from '@/records/write';
import { adSharingKey, readAdSharing, recordAdSharing, useAdSharing } from './ad-sharing-data';
import {
  type AdSharing,
  type Choice,
  changedMeanwhile,
  type Entry,
  offered,
  readOnly,
  sinceEntry,
  sourceOf,
  waitingYes,
  yesKeptBehindOptOut,
  yesKind,
} from './ad-sharing-rules';
import * as words from './ad-sharing-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const NOTE =
  'flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-ink)]';
const isolate = (text: string): string => `⁨${text}⁩`;

const BADGE: Record<
  AdSharing['state'],
  { variant: 'success' | 'warning' | 'outline'; icon: typeof Check; name: string }
> = {
  yes: { variant: 'success', icon: Check, name: 'Check' },
  no: { variant: 'warning', icon: Ban, name: 'Ban' },
  none: { variant: 'outline', icon: CircleHelp, name: 'CircleHelp' },
};

export default function AdSharingPanel({
  contactId,
  locationId,
}: {
  contactId: string;
  /** the person's Location: dates are shown in its zone */
  locationId: string | null;
}) {
  const query = useAdSharing(contactId);
  const queryClient = useQueryClient();
  const locations = useLocations();
  const [denied, setDenied] = useState(false);
  const [changed, setChanged] = useState(false);
  const [checking, setChecking] = useState(false);
  const answerRef = useRef<HTMLDivElement>(null);
  const labelId = useId();
  const sentenceId = useId();

  const write = useWrite<{ choice: Choice }, AdSharing>({
    resource: 'contacts',
    recordId: contactId,
    precondition: 'none',
    place: () => null,
    send: async (body, headers) => {
      const result = await recordAdSharing(contactId)(body, headers);
      if (result.response.status === 403) setDenied(true);
      return result;
    },
    messageFor: (error) => (error.status === 403 ? words.readOnly() : null),
  });

  const error = query.error;
  if (error instanceof ApiError && [403, 404, 410].includes(error.status)) return null;
  const data = query.data;
  const zone = locations.placeFor(locationId);
  const when = (entry: Entry): string => isolate(formatDateTime(entry.recorded_at, zone));
  const how = (entry: Entry): string => words.howWords(sourceOf(entry.source));

  const record = async (choice: Choice) => {
    if (!data || checking || write.pending) return;
    setChanged(false);
    write.reset();
    setChecking(true);
    try {
      // Read the answer again first. A record adds a line and is never fenced by a version, so without this a stale page
      // could put a "yes" over a colleague's "no" that it never showed.
      // If it cannot be read, nothing is sent: the failed read puts the section into its error state, with a retry.
      let fresh: AdSharing;
      try {
        fresh = await queryClient.fetchQuery({
          queryKey: adSharingKey(contactId),
          queryFn: () => readAdSharing(contactId),
          staleTime: 0,
        });
      } catch {
        return;
      }
      if (changedMeanwhile(data, fresh)) {
        setChanged(true);
        return;
      }
      const done = await write.submit({ choice });
      if (done) {
        toast(words.savedToast(choice));
        // the button that was pressed may be gone now (a record of the same kind is not offered again): focus goes to the answer
        requestAnimationFrame(() => answerRef.current?.focus());
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <RecordSection title={words.title()} description={words.description()} stacked data-section="ad-sharing">
      {query.status === 'pending' ? (
        <div role="status" aria-busy="true" data-state="loading">
          <span className="sr-only">{words.loading()}</span>
          <Skeleton className="h-9 w-56" />
        </div>
      ) : query.status === 'error' || !data ? (
        <p
          role="alert"
          data-state="error"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {words.loadFailed()}
          <Button variant="outline" size="sm" onPress={() => void query.refetch()}>
            {words.retry()}
          </Button>
        </p>
      ) : (
        <Answer
          data={data}
          labelId={labelId}
          answerRef={answerRef}
          when={when}
          how={how}
          changed={changed}
          denied={denied}
          busy={checking || write.pending}
          locked={write.locked}
          message={write.message}
          sentenceId={sentenceId}
          onRecord={(choice) => void record(choice)}
        />
      )}
    </RecordSection>
  );
}

function Answer({
  data,
  labelId,
  answerRef,
  when,
  how,
  changed,
  denied,
  busy,
  locked,
  message,
  sentenceId,
  onRecord,
}: {
  data: AdSharing;
  labelId: string;
  answerRef: React.RefObject<HTMLDivElement | null>;
  when: (entry: Entry) => string;
  how: (entry: Entry) => string;
  changed: boolean;
  denied: boolean;
  busy: boolean;
  locked: boolean;
  message: string | null;
  sentenceId: string;
  onRecord: (choice: Choice) => void;
}) {
  const since = sinceEntry(data);
  const waiting = waitingYes(data);
  const kept = yesKeptBehindOptOut(data);
  const can = offered(data);
  const badge = BADGE[data.state];
  const mayRecord = !denied && !locked;
  const yesFor = yesKind(data, waiting !== null);
  return (
    <div className="flex flex-col gap-4" data-answer={data.state} data-reason={data.reason ?? 'none'}>
      {/* biome-ignore lint/a11y/useSemanticElements: a named place that takes focus after a save, not a form fieldset */}
      <div
        ref={answerRef}
        tabIndex={-1}
        role="group"
        aria-labelledby={labelId}
        className="flex flex-col gap-2 rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[color:var(--color-focus)]"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {words.question()}
          </span>
          <Badge variant={badge.variant} data-part="answer" className="gap-1">
            <Icon icon={badge.icon} name={badge.name} className="size-3.5" />
            {words.stateWord(data.state)}
          </Badge>
        </div>
        <p data-part="why" className={QUIET}>
          {words.whyWords(data, since ? { when: when(since), how: how(since) } : null)}
        </p>
      </div>
      {kept ? (
        <p data-part="kept" className={NOTE}>
          {words.keptYesWords(when(kept), how(kept))}
        </p>
      ) : null}
      {waiting ? (
        <p data-part="waiting" className={NOTE}>
          {words.waitingYesWords(when(waiting), how(waiting))}
        </p>
      ) : null}
      {changed ? (
        <p role="alert" data-state="conflict" className={`${NOTE} text-[var(--color-danger)]`}>
          {words.changedWords()}
        </p>
      ) : null}
      {message ? (
        <p
          role="alert"
          data-state="refused"
          className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {message}
        </p>
      ) : null}
      {mayRecord && (can.no || can.yes) ? (
        <div className="flex flex-col gap-3 border-t border-[var(--color-line)] pt-4" data-part="record">
          {can.no ? (
            <RecordChoice
              id={`${sentenceId}-no`}
              label={words.recordNo()}
              sentence={words.noSentence()}
              busy={busy}
              onPress={() => onRecord('no')}
            />
          ) : null}
          {can.yes ? (
            <RecordChoice
              id={`${sentenceId}-yes`}
              label={words.recordYes()}
              sentence={words.yesSentence(yesFor)}
              busy={busy}
              onPress={() => onRecord('yes')}
            />
          ) : null}
        </div>
      ) : readOnly(data) ? (
        <p data-hint="read-only" className={QUIET}>
          {words.readOnly()}
        </p>
      ) : null}
      {data.history.length > 1 ? (
        <details data-part="history">
          <summary className="w-fit cursor-pointer rounded-[var(--radius-control)] text-[length:var(--text-sm)] text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]">
            {words.historySummary(data.history.length)}
          </summary>
          <ul className="mt-2 flex flex-col divide-y divide-[var(--color-line)]">
            {data.history.map((entry) => (
              <li
                key={entry.id}
                data-confirmed={entry.confirmed}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
              >
                <span className="font-medium">{words.historyChoice(entry.choice)}</span>
                <span className={QUIET}>{when(entry)}</span>
                <span className={QUIET}>{how(entry)}</span>
                {entry.confirmed ? null : <Badge variant="outline">{words.notCounted()}</Badge>}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** A button with the one sentence of what it does, next to it and tied to it for a screen reader. */
function RecordChoice({
  id,
  label,
  sentence,
  busy,
  onPress,
}: {
  id: string;
  label: string;
  sentence: string;
  busy: boolean;
  onPress: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-1">
      <Button variant="outline" size="sm" isDisabled={busy} aria-describedby={id} onPress={onPress}>
        {label}
      </Button>
      <p id={id} className={`${QUIET} min-w-0 flex-1 basis-64`}>
        {sentence}
      </p>
    </div>
  );
}
