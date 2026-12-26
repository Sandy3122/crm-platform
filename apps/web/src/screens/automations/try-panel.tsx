// The "Try it" panel of the builder (M16-08e), loaded only when the builder is (builder-page.tsx lazy-loads it). A person picks a
// Lead they may see, presses one button, and the page shows for each Setup whether it fits that Lead, and at each condition which
// way it went. It judges what is on the page, saved or not. Nothing is sent, changed or kept: the server reads in a transaction
// that cannot write.
//
// The Lead is found like any person: POST /v1/search with the text in the body (screens/calendar/contact-search.ts), so what is
// typed and the name of the Lead chosen stay in this panel's state: never in an address, a page title, browser storage or a log.
// A Lead is found by the name of its Contact; the Lead search takes no phone number.
import { ChevronDown, ChevronRight, SearchX } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ListBox, ListBoxItem, Text } from 'react-aria-components';
import { api, unwrap } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { someone } from '@/records/found-text';
import { useLocations, useStages } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { useContactSearch } from '../calendar/contact-search';
import { classify, MIN_NAME, type Typed } from '../calendar/search-term';
import type { EditorDoc } from './model';
import { RowNotes } from './row-card';
import { type TriedNotes, type TryAnswer, triedNotes } from './try-notes';
import { fixRowsWords, notCheckedWords, type TryProblem, tryProblem, unsupportedWords } from './try-words';
import { recordWord, type SummaryNames, setupTabName } from './words';

export interface TriedState {
  answer: TryAnswer;
  /** the automation as it was on the page when the try was asked: a later change makes the result old */
  json: string;
  /** what it says at each Setup and row, made when the answer came (the page puts it there) */
  notes: TriedNotes;
}

export interface TrySetupInfo {
  id: string;
  title: string;
}

type Phase = { name: 'idle' } | { name: 'busy' } | { name: 'problem'; problem: TryProblem };

/** The longest name search the API takes (SearchRequest.name). */
const SEARCH_MAX = 200;
const PICK_LIMIT = 20;

export default function TryPanel({
  workflowId,
  leads,
  setups,
  json,
  definition,
  beforeTry,
  onRefused,
  tried,
  doc,
  names,
  announce,
  onTried,
  onShow,
}: {
  workflowId: string;
  /** whether the automation starts from a Lead: the only start a try can judge for now */
  leads: boolean;
  setups: readonly TrySetupInfo[];
  /** a fingerprint of what is on the page now */
  json: string;
  /** what is on the page now, as the API takes it */
  definition: () => components['schemas']['WorkflowTryInput']['definition'];
  /** the page's own check of what is missing, said at its rows; false stops the try before anything is asked */
  beforeTry: () => boolean;
  /** the server refused the unsaved work: the page asks its check again so every mistake stands at its row; true when it marked some */
  onRefused: () => Promise<boolean>;
  tried: TriedState | null;
  /** what is on the page, for placing the answer at its Setups and rows */
  doc: EditorDoc;
  names: SummaryNames;
  /** the page's live region: a line that appears is not always read, this one is */
  announce: (message: string) => void;
  onTried: (next: TriedState | null) => void;
  /** take the person to a Setup */
  onShow: (setupId: string) => void;
}) {
  const lead = recordWord('inquiry');
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<{ id: string; name: string } | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });
  // closed at first, so the panel does not push the Setups down; once a try was asked it stays open
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const asked = useRef(0);
  const alive = useRef(true);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const classified = useMemo(() => classify(text), [text]);
  // a phone number is not searched: a Lead is found by the name of its Contact
  const phone =
    (classified.kind === 'term' && classified.term.kind === 'phone') ||
    (classified.kind === 'short' && classified.of === 'phone');
  const typed: Typed = phone ? { kind: 'empty' } : classified;
  const search = useContactSearch(typed, undefined, PICK_LIMIT, false, 'inquiry');
  const stages = useStages();
  const locations = useLocations();
  const found = search.state;
  const ready = found.phase === 'ready' && typed.kind === 'term' ? found : null;
  const stale = ready?.stale === true;

  const focusLater = (selector: string) =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(selector)?.focus()),
    );

  const run = useCallback(async () => {
    if (!chosen || phase.name === 'busy') return;
    setOpen(true);
    // what is missing is said at its rows, as a save says it, and nothing is asked
    if (!beforeTry()) {
      onTried(null);
      setPhase({ name: 'problem', problem: { kind: 'fix' } });
      return;
    }
    const mine = ++asked.current;
    const sentJson = json;
    const sentDoc = doc;
    onTried(null);
    setPhase({ name: 'busy' });
    announce(t('try.running.status', 'Trying…'));
    try {
      const answer = await unwrap(
        await api().POST('/v1/workflows/{id}/try', {
          params: { path: { id: workflowId } },
          body: { entity_id: chosen.id, version: 'draft', definition: definition() },
        }),
      );
      if (!alive.current || mine !== asked.current) return;
      onTried({ answer, json: sentJson, notes: triedNotes(answer, sentDoc, names) });
      setPhase({ name: 'idle' });
      const fits = answer.setups.filter((x) => x.result === 'match').length;
      announce(
        answer.blocked
          ? t('try.done.unreadable', 'Tried: this automation cannot be read, so a run would be stopped.')
          : t(
              'try.done',
              'Tried: {fits} of {count, plural, one {# Setup fits} other {# Setups fit}} {name}.',
              { fits: num(fits), count: answer.setups.length, name: chosen.name },
            ),
      );
    } catch (error) {
      if (!alive.current || mine !== asked.current) return;
      let problem = tryProblem(error);
      // "fix the marked rows" is said only when the check has marked some; else the server's own words are
      if (problem.kind === 'fix' && !(await onRefused())) {
        if (!alive.current || mine !== asked.current) return;
        problem = { kind: 'text', text: error instanceof ApiError ? problemMessage(error) : fixRowsWords() };
      }
      setPhase({ name: 'problem', problem });
    }
  }, [chosen, phase.name, beforeTry, onTried, json, workflowId, definition, onRefused, announce, doc, names]);

  const fresh = tried !== null && tried.json === json;
  const busy = phase.name === 'busy';
  const unsupported = phase.name === 'problem' && phase.problem.kind === 'unsupported';
  const canTry = leads && !unsupported;

  let status = '';
  if (typed.kind === 'empty')
    status = phone
      ? t('try.search.noPhone', 'A {lead} is found by the name of the {contact}, not by a phone number.', {
          lead: lower(lead),
          contact: lower(entityLabel('contact', 'one')),
        })
      : t('try.search.prompt', 'Type the name of the {contact} the {lead} is about.', {
          lead: lower(lead),
          contact: lower(entityLabel('contact', 'one')),
        });
  else if (typed.kind === 'short')
    status = t('try.search.short', 'Type at least {count} characters of the name.', { count: num(MIN_NAME) });
  else if (found.phase === 'error') status = '';
  else if (!ready || stale) status = t('try.search.searching', 'Searching…');
  else if (ready.rows.length === 0)
    status = t('try.search.none', 'No {lead} found for this name.', { lead: lower(lead) });
  else status = t('try.search.found', '{count} found', { count: num(ready.rows.length) });

  return (
    <section
      ref={root}
      aria-labelledby="try-title"
      aria-busy={busy}
      data-try-panel=""
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-3"
    >
      {canTry ? (
        <h2 id="try-title" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          <button
            type="button"
            data-try-toggle=""
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen((o) => !o)}
            className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--radius-control)] text-start outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            <Icon
              icon={open ? ChevronDown : ChevronRight}
              name={open ? 'ChevronDown' : 'ChevronRight'}
              className="size-4 shrink-0"
            />
            <span>{t('try.title', 'Try it with a {lead}', { lead: lower(lead) })}</span>
            <span className="text-[length:var(--text-sm)] font-normal text-[var(--color-muted)]">
              {t('try.hint', 'Nothing is sent or changed.')}
            </span>
          </button>
        </h2>
      ) : (
        <h2 id="try-title" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          {t('try.title', 'Try it with a {lead}', { lead: lower(lead) })}
        </h2>
      )}
      <div id={bodyId} hidden={canTry && !open} className="flex flex-col gap-3">
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'try.about',
            'Nothing is sent or changed. A try shows which Setups fit a {lead} you can see and which condition decided, using this page as it is.',
            { lead: lower(lead) },
          )}
        </p>

        {!canTry ? (
          <p data-try-unsupported="" className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {unsupportedWords()}
          </p>
        ) : (
          <>
            {chosen ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-try-chosen="">
                <p className="min-w-0 break-words text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  <span className="text-[var(--color-muted)]">{t('try.chosen', 'Trying with')}</span>{' '}
                  <span className="font-medium">{chosen.name}</span>
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  isDisabled={busy}
                  onPress={() => {
                    setChosen(null);
                    setPhase({ name: 'idle' });
                    onTried(null);
                    focusLater('input');
                  }}
                >
                  {t('try.change', 'Choose another')}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Field
                  label={t('try.search.label', 'Find a {lead}', { lead: lower(lead) })}
                  description={t(
                    'try.search.help',
                    'By the name of the {contact}. A name needs {names} characters.',
                    {
                      names: num(MIN_NAME),
                      contact: lower(entityLabel('contact', 'one')),
                    },
                  )}
                  value={text}
                  onChange={setText}
                  className="max-w-md"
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
                  <div
                    role="alert"
                    className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-danger)]"
                  >
                    <span>{t('try.search.failed', 'The search did not work.')}</span>
                    <Button variant="outline" size="sm" onPress={search.retry}>
                      {t('try.search.retry', 'Try again')}
                    </Button>
                  </div>
                ) : null}
                {found.phase === 'loading' && typed.kind === 'term' ? (
                  <div aria-hidden="true" className="flex max-w-md flex-col gap-2">
                    {['a', 'b'].map((k) => (
                      <Skeleton key={k} className="h-8 w-full" />
                    ))}
                  </div>
                ) : null}
                {ready && ready.rows.length > 0 ? (
                  <div inert={stale} className={stale ? 'max-w-md opacity-60' : 'max-w-md'}>
                    <ListBox
                      aria-label={t('try.search.list', '{leads} found', {
                        leads: entityLabel('inquiry', 'many'),
                      })}
                      selectionMode="none"
                      items={ready.rows}
                      onAction={(key) => {
                        const picked = ready.rows.find((r) => r.id === key);
                        if (!picked) return;
                        setChosen({ id: picked.id, name: picked.name || someone() });
                        setPhase({ name: 'idle' });
                        onTried(null);
                        focusLater('[data-try-run]');
                      }}
                      className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[color:var(--color-line)] p-1 outline-none"
                    >
                      {(r) => {
                        const second = [stages.nameOf(r.stage_id), locations.nameOf(r.location_id)]
                          .filter(Boolean)
                          .join(' · ');
                        return (
                          <ListBoxItem
                            id={r.id}
                            textValue={[r.name || someone(), second].filter(Boolean).join(' ')}
                            className="flex min-h-8 cursor-default flex-col justify-center rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none data-[hovered]:bg-[var(--color-canvas)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]"
                          >
                            <Text slot="label">{r.name || someone()}</Text>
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
                <p
                  role="status"
                  className="flex items-center gap-1.5 text-[length:var(--text-sm)] text-[var(--color-muted)]"
                >
                  {ready && ready.rows.length === 0 ? (
                    <Icon icon={SearchX} name="SearchX" className="size-4" />
                  ) : null}
                  {status}
                </p>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button data-try-run="" isDisabled={!chosen} isPending={busy} onPress={() => void run()}>
                {({ isPending }) =>
                  isPending ? (
                    <>
                      <Spinner decorative size="sm" tone="current" />
                      {t('try.running', 'Trying…')}
                    </>
                  ) : (
                    t('try.run', 'Try it')
                  )
                }
              </Button>
              {chosen ? null : (
                <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                  {t('try.chooseFirst', 'Choose a {lead} first.', { lead: lower(lead) })}
                </p>
              )}
            </div>
          </>
        )}

        {phase.name === 'problem' && phase.problem.kind === 'fix' ? (
          <p
            role="alert"
            data-try-problem=""
            className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            {fixRowsWords()}
          </p>
        ) : null}
        {phase.name === 'problem' && phase.problem.kind === 'text' ? (
          <p
            role="alert"
            data-try-problem=""
            className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            {phase.problem.text}
          </p>
        ) : null}

        {tried && !fresh ? (
          <p data-try-old="" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('try.old', 'You changed the automation after this try. Try again to see how it fits.')}
          </p>
        ) : null}
        {tried && fresh ? <Result tried={tried} setups={setups} onShow={onShow} /> : null}
      </div>
    </section>
  );
}

function Result({
  tried,
  setups,
  onShow,
}: {
  tried: TriedState;
  setups: readonly TrySetupInfo[];
  onShow: (setupId: string) => void;
}) {
  const { answer } = tried;
  const zone = useLocations().placeFor(null);
  const rows = answer.setups
    .map((s) => ({ s, i: setups.findIndex((x) => x.id === s.setup_id) }))
    .filter((r) => r.i >= 0);
  return (
    <div className="flex flex-col gap-3 border-t border-[var(--color-line)] pt-3" data-try-result="">
      <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('try.result', 'Result from {when}. Each Setup and condition below shows how it went.', {
          when: formatDateTime(answer.judged_at, zone),
        })}
      </p>
      {answer.blocked ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('try.unreadable', 'This automation cannot be read. Save it again from this page.')}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('try.noSetups', 'There is no Setup to try.')}
        </p>
      ) : (
        <ol className="flex flex-col gap-2">
          {rows.map(({ s, i }) => {
            const info = setups[i];
            if (!info) return null;
            return (
              <li
                key={s.setup_id}
                data-try-setup={s.setup_id}
                className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--color-canvas)] p-3"
              >
                <div className="min-w-0 flex-1 basis-64">
                  <p className="break-words text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                    {setupTabName(i + 1, info.title)}
                  </p>
                  <RowNotes notes={tried.notes.bySetup.get(s.setup_id) ?? []} />
                </div>
                <Button variant="outline" size="sm" onPress={() => onShow(s.setup_id)}>
                  {t('try.show', 'Show this Setup')}
                </Button>
              </li>
            );
          })}
        </ol>
      )}
      {answer.start_filter ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'try.startFilter',
            'This start waits for a field to change. A try has no change, so it is not judged.',
          )}
        </p>
      ) : null}
      <div className="flex flex-col gap-1">
        <h3 className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">
          {t('try.notChecked.title', 'What a try cannot tell')}
        </h3>
        <ul
          className="flex list-disc flex-col gap-1 ps-5 text-[length:var(--text-sm)] text-[var(--color-muted)]"
          data-try-not-checked=""
        >
          {answer.not_checked.map((code) => (
            <li key={code}>{notCheckedWords(code)}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
