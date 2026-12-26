// "Fill older leads" (M16-07, A3b): count first, then what will and will not change, then progress and the result. Opened
// from the button on the page and, after a meaning is saved, as "Also fill older leads?". API: POST /v1/tracking/fill/preview
// (stores nothing), POST /v1/tracking/fill, GET /v1/tracking/fill. A person without the right on every Location is told why
// it is not offered. The API reports no number of leads done, so progress is "running" and the result is "finished"; the
// count shown is the one from before the start. A count of leads is never put in the address, the title or storage.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { useFallbackFocus } from '@/records/focus';
import { t } from '@/records/t';
import { FILL, type Preview, useFillState, usePreviewFill, useStartFill } from './fill-data';
import { earlierStop, fieldCounts, fillEnd, isRefusal, previewOutcome } from './fill-rules';
import {
  changedTitle,
  changedWords,
  checkingWords,
  closeLabel,
  countAgain,
  countHeadline,
  doneTitle,
  doneWords,
  earlierStopWords,
  errorHelp,
  errorTitle,
  failedTitle,
  failedWords,
  fieldLine,
  fieldsHeading,
  fillIntro,
  fillTitle,
  nothingTitle,
  nothingWords,
  notNow,
  notOfferedWords,
  partialNote,
  retryLabel,
  runningTitle,
  runningWords,
  scannedLine,
  startLabel,
  startPending,
  willChange,
  willChangeHeading,
  willNot,
  willNotHeading,
} from './fill-words';
import { useChoiceFields } from './meaning-data';
import { QUIET } from './parts';

const HEAD = 'text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]';
const WARN = 'text-[length:var(--text-sm)] text-[var(--color-warning)]';
const BODY = 'text-[length:var(--text-sm)] text-[var(--color-ink)]';

function Lines({ heading, lines }: { heading: string; lines: readonly string[] }) {
  return (
    <div className="flex flex-col gap-1">
      <h3 className={HEAD}>{heading}</h3>
      <ul className={`${BODY} m-0 flex list-disc flex-col gap-1 ps-5`}>
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </div>
  );
}

function Busy({ children }: { children: string }) {
  return (
    <p className={`${BODY} flex items-center gap-3`}>
      <Spinner decorative size="sm" />
      {children}
    </p>
  );
}

function Said({ title, children }: { title: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <p className={HEAD}>{title}</p>
      <p className={BODY}>{children}</p>
    </div>
  );
}

function FillBody({
  afterSave,
  initial,
  onClose,
}: {
  afterSave: boolean;
  initial?: Preview;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const fields = useChoiceFields();
  const state = useFillState();
  const check = usePreviewFill();
  // seen running, or started here: an `idle` after that is the end of this run, not an old one
  const [ran, setRan] = useState(false);
  const [stale, setStale] = useState(false);
  // a count made quietly right after the save, shown until a new count is asked for
  const [seed, setSeed] = useState<Preview | null>(initial ?? null);
  // a stop that happened while the window was closed: told above the first count, once
  const [earlier, setEarlier] = useState<'changed' | 'failed' | null>(null);
  const earlierRead = useRef(false);
  const checked = useRef(Boolean(initial));

  const write = useStartFill({
    answers: (error) => {
      if (error.code === 'preview_stale') {
        // a meaning changed after the count: count again, and say so above the new numbers
        setStale(true);
        setSeed(null);
        check.mutate();
        return true;
      }
      if (error.code === 'parameter_change_in_progress') {
        // somebody started it first: follow that one
        setRan(true);
        void queryClient.invalidateQueries({ queryKey: [FILL] });
        return true;
      }
      return false;
    },
  });

  const end = state.data ? fillEnd(state.data, ran) : 'none';
  useEffect(() => {
    if (state.data?.state === 'running') setRan(true);
  }, [state.data?.state]);
  // the count starts by itself once the state is known and nothing is running
  useEffect(() => {
    if (checked.current || state.status !== 'success' || end !== 'none') return;
    checked.current = true;
    check.mutate();
  }, [state.status, end, check]);
  useEffect(() => {
    if (earlierRead.current || state.status !== 'success') return;
    earlierRead.current = true;
    setEarlier(earlierStop(state.data, false));
  }, [state.status, state.data]);
  // the end of a run: leads changed, so what is shown of them is read again
  useEffect(() => {
    if (end === 'done') void queryClient.invalidateQueries({ queryKey: ['inquiries'] });
  }, [end, queryClient]);

  const labels = useMemo(() => new Map((fields.data ?? []).map((f) => [f.id, f.label])), [fields.data]);
  const again = () => {
    setRan(false);
    setStale(false);
    setSeed(null);
    check.reset();
    check.mutate();
  };
  const start = async (preview: Preview) => {
    if (await write.submit({ settings_tag: preview.settings_tag })) {
      setRan(true);
      setStale(false);
    }
  };

  // what the screen reader hears at each step: the headline only, in one small live region that stays mounted
  let said = '';
  let body: React.ReactNode;
  let footer: React.ReactNode = (
    <Button variant="outline" onPress={onClose}>
      {closeLabel()}
    </Button>
  );
  if (state.status === 'pending') {
    said = checkingWords();
    body = <Busy>{checkingWords()}</Busy>;
  } else if (state.status === 'error' || (end === 'none' && check.status === 'error')) {
    const refused = isRefusal(state.error) || isRefusal(check.error);
    said = refused ? notOfferedTitle() : errorTitle();
    body = refused ? (
      <Said title={notOfferedTitle()}>{notOfferedWords()}</Said>
    ) : (
      <Said title={errorTitle()}>{errorHelp()}</Said>
    );
    if (!refused)
      footer = (
        <>
          <Button variant="outline" onPress={onClose}>
            {closeLabel()}
          </Button>
          <Button onPress={state.status === 'error' ? () => void state.refetch() : again}>
            {retryLabel()}
          </Button>
        </>
      );
  } else if (end === 'running') {
    said = runningTitle();
    body = (
      <div className="flex flex-col gap-3">
        <Busy>{runningTitle()}</Busy>
        <p className={QUIET}>{runningWords(state.data?.started_at ?? null)}</p>
      </div>
    );
  } else if (end === 'done') {
    said = doneTitle();
    body = <Said title={doneTitle()}>{doneWords(state.data?.finished_at ?? null)}</Said>;
  } else if (end === 'changed' || end === 'failed') {
    said = end === 'changed' ? changedTitle() : failedTitle();
    body =
      end === 'changed' ? (
        <Said title={changedTitle()}>{changedWords()}</Said>
      ) : (
        <Said title={failedTitle()}>{failedWords()}</Said>
      );
    footer = (
      <>
        <Button variant="outline" onPress={onClose}>
          {closeLabel()}
        </Button>
        <Button onPress={again}>{countAgain()}</Button>
      </>
    );
  } else if (check.status === 'success' || seed) {
    const preview = check.status === 'success' ? check.data : (seed as Preview);
    if (previewOutcome(preview) === 'nothing') {
      said = nothingTitle();
      body = (
        <div className="flex flex-col gap-4">
          {earlier ? <p className={WARN}>{earlierStopWords(earlier)}</p> : null}
          <Said title={nothingTitle()}>{nothingWords(preview.leads_scanned)}</Said>
        </div>
      );
    } else {
      const rows = fieldCounts(preview, labels);
      said = [
        stale ? staleNote() : '',
        countHeadline(preview.would_fill, preview.complete),
        write.message ?? '',
      ]
        .filter(Boolean)
        .join(' ');
      body = (
        <div className="flex flex-col gap-4">
          {earlier ? <p className={WARN}>{earlierStopWords(earlier)}</p> : null}
          {stale ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-danger)]">{staleNote()}</p>
          ) : null}
          <div className="flex flex-col gap-1">
            <p className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
              {countHeadline(preview.would_fill, preview.complete)}
            </p>
            <p className={QUIET}>{scannedLine(preview.leads_scanned)}</p>
            {preview.complete ? null : <p className={QUIET}>{partialNote()}</p>}
          </div>
          {rows.length > 0 ? (
            <Lines heading={fieldsHeading()} lines={rows.map((r) => fieldLine(r.label, r.count))} />
          ) : null}
          <Lines heading={willChangeHeading()} lines={willChange()} />
          <Lines heading={willNotHeading()} lines={willNot()} />
          {write.message ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-danger)]">{write.message}</p>
          ) : null}
        </div>
      );
      footer = (
        <>
          <Button variant="outline" onPress={onClose} isDisabled={write.pending}>
            {notNow()}
          </Button>
          <Button isPending={write.pending} onPress={() => void start(preview)}>
            {({ isPending }) =>
              isPending ? (
                <>
                  <Spinner decorative size="sm" tone="current" />
                  {startPending()}
                </>
              ) : (
                startLabel()
              )
            }
          </Button>
        </>
      );
    }
  } else {
    said = checkingWords();
    body = <Busy>{checkingWords()}</Busy>;
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{fillTitle(afterSave)}</DialogTitle>
        <DialogDescription>{fillIntro(afterSave)}</DialogDescription>
      </DialogHeader>
      {/* one small live region that stays mounted: it says only the headline of each step; the body has no live role */}
      <p role="status" className="sr-only">
        {said}
      </p>
      <div className="px-6 pt-4">{body}</div>
      <DialogFooter>{footer}</DialogFooter>
    </>
  );
}

const notOfferedTitle = (): string => t('ads.fill.refused.title', 'Not available to you');
const staleNote = (): string =>
  t(
    'ads.fill.stale.note',
    'A meaning changed after the first count, so it was counted again. Check the new numbers.',
  );

export function FillDialog({
  open,
  afterSave,
  initial,
  onClose,
  fallbackFocus,
}: {
  open: boolean;
  /** opened right after a meaning was saved: "Also fill older leads?" */
  afterSave: boolean;
  /** the count made quietly before the dialog opened (after a save) */
  initial?: Preview;
  onClose: () => void;
  fallbackFocus?: () => HTMLElement | null;
}) {
  useFallbackFocus(open, fallbackFocus);
  return (
    <DialogContent
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      isDismissable={false}
    >
      {/* mounted only while open: a new count every time, and nothing is kept after it closes */}
      {open ? <FillBody afterSave={afterSave} onClose={onClose} {...(initial ? { initial } : {})} /> : null}
    </DialogContent>
  );
}
