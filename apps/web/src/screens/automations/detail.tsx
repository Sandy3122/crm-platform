// One automation (M6-16): what starts it, what state it is in, its published versions, and the history of its runs.
// Opened from the list as `?workflow=<id>` (an id and nothing else in the address).
//
// What is NOT shown here, on purpose: nothing a run is about. A run carries the id of a record and the codes of what
// happened, and that is all the page shows - no name, no number, no message text (PADR-043, 059). The record
// behind a run is reached by its own screen, where the permission for it is checked.
//
// Designed states: loading, not found (404: the automation is gone or belongs to someone else), not permitted (403),
// error with a retry, empty run history, and a banner when the safety limit paused it.
//
// Delete (PADR-107 point 10) opens the shared Delete dialog, for a draft, an archived and a live automation alike. A live
// one is archived first in the same call: the dialog says how many waiting runs end, so how many messages are not sent.
// Its past runs stay in the reports under its name. A standard message is never deleted (it is switched off).

import { useQueryClient } from '@tanstack/react-query';
import { Archive, MoreHorizontal, Pause, Play, Trash2 } from 'lucide-react';
import { lazy, type Ref, Suspense, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, unwrap } from '@/api/client';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { DeleteDialog } from '@/records/delete-dialog';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList, RecordProblem } from '@/records/record-states';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { OpenRecord, recordTypeWord } from '../settings/record-open';
import { Fact } from '../settings/unite-parts';
import {
  alsoKeys,
  archiveWorkflow,
  LIST_PATH,
  pauseWorkflow,
  ROOT,
  resumeWorkflow,
  useAutomationWrite,
  useRun,
  useRuns,
  useVersion,
  useVersions,
  useWorkflow,
  type Workflow,
  type WorkflowRun,
} from './data';
import { RefreshFailed } from './refresh-failed';
import {
  outcomeWord,
  runLine,
  runSetupOf,
  runSetupWords,
  runStateWord,
  setupChoices,
  statusLine,
  statusTone,
  statusWord,
  triggerWord,
} from './run-words';

/** The builder is read only when an automation is opened: it is the largest screen. */
const Builder = lazy(() => import('./builder.tsx'));
const FailedCondition = lazy(() => import('./failed-condition.tsx'));

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const ROW =
  'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 last:border-b-0';

/** Every state a run can be in, for the filter. `all` is not a state: it means no filter. */
const RUN_STATES = ['waiting', 'completed', 'exited', 'dropped', 'blocked'] as const;

/** The purpose line while the automation itself is still being read (the frame always carries one). */
const LOADING_LINE = () => t('automations.loading', 'Reading this automation.');

/* ---- turn on, pause, resume, archive ---- */

function StateButtons({ workflow }: { workflow: Workflow }) {
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // "Turn back on" switches on the version that is live now, which may not be the one that was live when it was paused
  const [resuming, setResuming] = useState<{ version: number } | null>(null);
  const [reading, setReading] = useState(false);
  const askResume = async () => {
    setReading(true);
    try {
      const fresh = await unwrap(
        await api().GET('/v1/workflows/{id}', { params: { path: { id: workflow.id } } }),
      );
      setResuming({ version: fresh.version });
    } catch {
      // not read: the version on the page is what is said
      setResuming({ version: workflow.version });
    } finally {
      setReading(false);
    }
  };
  const also = alsoKeys(workflow.id);
  const pause = useAutomationWrite({ call: pauseWorkflow(workflow.id), also });
  const resume = useAutomationWrite({ call: resumeWorkflow(workflow.id), also });
  const archive = useAutomationWrite({ call: archiveWorkflow(workflow.id), also });
  const message = pause.message ?? resume.message;
  // A standard message the platform owns (M6-12) is changed on its own page: no state button here can touch it.
  const system = workflow.system_type !== null;
  const canPause = !system && workflow.status === 'active';
  const canResume = !system && workflow.status === 'paused' && workflow.pause_reason === 'manual';
  const live = workflow.status === 'active' || workflow.status === 'paused';
  const canArchive = !system && live;
  const canDelete = !system;
  const waiting = workflow.run_counts?.waiting ?? 0;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {canResume ? (
          <Button variant="outline" isPending={reading} onPress={() => void askResume()}>
            <Icon icon={Play} name="Play" className="size-4" />
            {t('automations.resume', 'Turn back on')}
          </Button>
        ) : null}
        {canPause ? (
          <Button
            variant="outline"
            isPending={pause.pending}
            onPress={() =>
              void pause.submit({}).then((done) => {
                if (done) toast(t('automations.pause.done', 'Automation paused'));
              })
            }
          >
            <Icon icon={Pause} name="Pause" className="size-4" />
            {t('automations.pause', 'Pause')}
          </Button>
        ) : null}
        {canArchive || canDelete ? (
          <DropdownMenu>
            <Button variant="outline" aria-label={t('automations.more', 'More actions')}>
              <Icon icon={MoreHorizontal} name="MoreHorizontal" className="size-4" />
            </Button>
            <DropdownMenuContent placement="bottom end">
              {canArchive ? (
                <DropdownMenuItem destructive onAction={() => setArchiving(true)}>
                  <Icon icon={Archive} name="Archive" className="size-4" />
                  {t('automations.archive', 'Archive')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem destructive onAction={() => setDeleting(true)}>
                <Icon icon={Trash2} name="Trash2" className="size-4" />
                {t('automations.delete', 'Delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {message ? (
        <p role="alert" className="max-w-80 text-end text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {message}
        </p>
      ) : null}
      <ConfirmDialog
        open={resuming !== null}
        onClose={() => setResuming(null)}
        title={t('automations.resume.title', 'Turn this automation back on?')}
        description={t('automations.resume.description', 'Version {version} runs again.', {
          version: resuming?.version ?? workflow.version,
        })}
        confirmLabel={t('automations.resume.confirm', 'Turn back on')}
        pendingLabel={t('automations.resume.pending', 'Turning on')}
        write={resume}
        onConfirm={() =>
          void resume.submit({}).then((done) => {
            if (done) {
              setResuming(null);
              toast(t('automations.resume.done', 'Automation turned back on'));
            }
          })
        }
      />
      <DeleteDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        name={workflow.name}
        thing={t('automations.thing', 'automation')}
        resource={ROOT}
        also={alsoKeys(workflow.id)}
        remove={(h) =>
          api().DELETE('/v1/workflows/{id}', {
            params: { path: { id: workflow.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
          })
        }
        warnings={
          live
            ? [
                t(
                  'automations.delete.live',
                  'It is switched on, so it is archived first: no new run starts.',
                ),
                ...(waiting > 0
                  ? [
                      t(
                        'automations.delete.waiting',
                        '{count, plural, one {# waiting run ends, so its messages will not be sent.} other {# waiting runs end, so their messages will not be sent.}}',
                        { count: waiting },
                      ),
                    ]
                  : []),
                t('automations.delete.history', 'Its past runs stay in the reports under its name.'),
              ]
            : []
        }
        onDone={() => {
          // back to the list, and this automation's reads are forgotten (they would answer 404 now)
          void navigate(LIST_PATH);
          queryClient.removeQueries({ queryKey: [ROOT, 'workflow', workflow.id] });
        }}
      />
      <ConfirmDialog
        open={archiving}
        onClose={() => setArchiving(false)}
        title={t('automations.archive.title', 'Archive this automation?')}
        description={t(
          'automations.archive.description',
          'It stops for good: no new run starts, waiting runs end now, and there is no way back. Pause it to use it again.',
        )}
        confirmLabel={t('automations.archive.confirm', 'Archive automation')}
        pendingLabel={t('automations.archive.pending', 'Archiving')}
        destructive
        write={archive}
        onConfirm={() =>
          void archive.submit({}).then((done) => {
            if (done) {
              setArchiving(false);
              toast(t('automations.archive.done', 'Automation archived'));
            }
          })
        }
      />
    </div>
  );
}

/* ---- the published versions ---- */

/** `trigger`: what starts the automation now, so a version only says it when it started otherwise. */
function Versions({ id, trigger }: { id: string; trigger: string }) {
  const [open, setOpen] = useState(false);
  const versions = useVersions(id, open);
  const place = useLocations().placeFor(null);
  return (
    <RecordSection
      title={t('automations.versions.title', 'Published versions')}
      description={t(
        'automations.versions.description',
        'Every published version, newest first. A run follows the version it started on.',
      )}
      action={
        <Button variant="outline" onPress={() => setOpen((o) => !o)} aria-expanded={open}>
          {open
            ? t('automations.versions.hide', 'Hide versions')
            : t('automations.versions.show', 'Show versions')}
        </Button>
      }
    >
      {!open ? null : versions.status === 'pending' ? (
        <LoadingState variant="list" rows={3} />
      ) : versions.status === 'error' ? (
        <RecordProblem error={versions.error} onRetry={() => void versions.refetch()} />
      ) : versions.data.length === 0 ? (
        <p className={QUIET}>{t('automations.versions.none', 'Nothing has been published yet.')}</p>
      ) : (
        <ul className="flex flex-col">
          {versions.data.map((v) => (
            <li key={v.version} className={ROW}>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium text-[var(--color-ink)]">
                  {t('automations.version.published', 'Version {version}', { version: v.version })}
                </span>
                <span className={QUIET}>
                  {t('automations.versions.publishedAt', 'Published {when}', {
                    when: formatDateTime(v.published_at, place),
                  })}
                </span>
              </div>
              {v.trigger_event === trigger ? null : (
                <span className={QUIET}>{triggerWord(v.trigger_event)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </RecordSection>
  );
}

/* ---- the run history ---- */

/** One run's step history, read only when the run is opened. Ids and codes only. */
function RunSteps({ workflowId, runId }: { workflowId: string; runId: string }) {
  const run = useRun(workflowId, runId);
  const place = useLocations().placeFor(null);
  if (run.status === 'pending') return <LoadingState variant="list" rows={2} />;
  if (run.status === 'error') return <RecordProblem error={run.error} onRetry={() => void run.refetch()} />;
  const steps = run.data.steps ?? [];
  if (steps.length === 0) {
    return <p className={QUIET}>{t('automations.runs.noSteps', 'This run has not reached a step yet.')}</p>;
  }
  return (
    <ol className="flex flex-col gap-1 ps-4">
      {steps.map((s) => (
        <li key={`${s.step_id}-${s.outcome_code}-${s.created_at}`} className="text-[length:var(--text-sm)]">
          <span className="text-[var(--color-ink)]">{outcomeWord(s.outcome_code)}</span>{' '}
          <span className={QUIET}>{formatDateTime(s.created_at, place)}</span>
          {s.outcome_code === 'setup_condition_false' && s.step_id ? (
            <span className={`${QUIET} block`}>
              <Suspense fallback={null}>
                <FailedCondition
                  workflowId={workflowId}
                  version={run.data.workflow_version}
                  stepId={s.step_id}
                />
              </Suspense>
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function RunRow({ workflowId, run }: { workflowId: string; run: WorkflowRun }) {
  const [open, setOpen] = useState(false);
  // the Setup is numbered as in the version that ran; read once per version, and said only when that version has several
  const ran = useVersion(workflowId, run.workflow_version);
  const setupWords = runSetupWords(
    // until the version is read (or when it cannot be) nothing is said: a guess would be a wrong number
    ran.data ? runSetupOf(ran.data.definition, run.setup_id) : { kind: 'none' },
  );
  const place = useLocations().placeFor(null);
  return (
    <li className="border-b border-[var(--color-line)] py-3 last:border-b-0">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-[var(--color-ink)]">{runLine(run)}</span>
          {setupWords ? <span className={QUIET}>{setupWords}</span> : null}
          <span className={QUIET}>
            {t('automations.runs.started', 'Started {when}, step {step}, version {version}', {
              when: formatDateTime(run.created_at, place),
              step: run.step_index + 1,
              version: run.workflow_version,
            })}
          </span>
          <span className={`${QUIET} flex flex-wrap items-center gap-x-2`}>
            {t('automations.runs.about', 'About one {kind}', { kind: recordTypeWord(run.entity_type) })}
            <OpenRecord
              type={run.entity_type}
              id={run.entity_id}
              describe={t('automations.runs.openWhat', 'the run that started {when}', {
                when: formatDateTime(run.created_at, place),
              })}
            />
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onPress={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-label={
            open
              ? t('automations.runs.hideSteps', 'Hide what happened in this run')
              : t('automations.runs.showSteps', 'Show what happened in this run')
          }
        >
          {open ? t('automations.runs.hide', 'Hide steps') : t('automations.runs.show', 'Show steps')}
        </Button>
      </div>
      {open ? (
        <div className="mt-2">
          <RunSteps workflowId={workflowId} runId={run.id} />
        </div>
      ) : null}
    </li>
  );
}

function Runs({ id, definition }: { id: string; definition: unknown }) {
  const [state, setState] = useState<'all' | WorkflowRun['state']>('all');
  const [setup, setSetup] = useState('all');
  // the filter of the Setups is offered when the running version has several; the list is narrowed by the server
  const setups = setupChoices(definition);
  const list = useRuns(id, state === 'all' ? undefined : state, setup === 'all' ? undefined : setup);
  // the answer leaves out runs this viewer may not see; it says so once (`some_hidden`), never how many
  const someHidden = list.data?.pages.some((p) => (p as { some_hidden?: boolean }).some_hidden === true);
  return (
    <RecordSection
      title={t('automations.runs.title', 'What it has done')}
      description={t(
        'automations.runs.description',
        'One line per run, newest first, in words: never a name, a number or message text.',
      )}
      action={
        <div className="flex flex-wrap gap-2">
          {setups.length > 1 ? (
            <div className="w-56">
              <Select
                aria-label={t('automations.runs.filterSetup', 'Show runs of this Setup')}
                selectedKey={setup}
                onSelectionChange={(k) => setSetup(String(k))}
              >
                <SelectItem id="all">{t('automations.runs.filterSetup.all', 'Every Setup')}</SelectItem>
                {setups.map((x, i) => (
                  <SelectItem key={x.id} id={x.id}>
                    {runSetupWords({ kind: 'number', n: i + 1, title: x.title })}
                  </SelectItem>
                ))}
              </Select>
            </div>
          ) : null}
          <div className="w-56">
            <Select
              aria-label={t('automations.runs.filter', 'Show runs in this state')}
              selectedKey={state}
              onSelectionChange={(k) => setState(k as 'all' | WorkflowRun['state'])}
            >
              <SelectItem id="all">{t('automations.runs.filter.all', 'Every state')}</SelectItem>
              {RUN_STATES.map((s) => (
                <SelectItem key={s} id={s}>
                  {runStateWord(s)}
                </SelectItem>
              ))}
            </Select>
          </div>
        </div>
      }
    >
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <p className={QUIET}>
            {setup !== 'all'
              ? t('automations.runs.emptySetup', 'No run you can see belongs to that Setup.')
              : someHidden
                ? state === 'all'
                  ? t('automations.runs.emptyForYou', 'There is no run you can see.')
                  : t('automations.runs.emptyFilteredForYou', 'No run you can see is in that state.')
                : state === 'all'
                  ? t('automations.runs.empty', 'It has not run yet.')
                  : t('automations.runs.emptyFiltered', 'No run is in that state.')}
          </p>
        }
      >
        <ul className="flex flex-col">
          {list.rows.map((r) => (
            <RunRow key={r.id} workflowId={id} run={r} />
          ))}
        </ul>
        <LoadMoreFooter list={list} />
      </RecordList>
      {someHidden ? (
        <p className={`${QUIET} pt-3`}>
          {t('automations.runs.someHidden', 'Some runs are not shown to you, because of what they check.')}
        </p>
      ) : null}
    </RecordSection>
  );
}

/* ---- the page ---- */

export function WorkflowView({ id, headingRef }: { id: string; headingRef: Ref<HTMLHeadingElement> }) {
  const workflow = useWorkflow(id);
  const place = useLocations().placeFor(null);
  if (workflow.status === 'pending') {
    return (
      <SettingsPage title={t('automations.title', 'Automations')} description={LOADING_LINE()}>
        <LoadingState variant="record" />
      </SettingsPage>
    );
  }
  // a failed later read (after a save or a pause) keeps the page: only a first read that failed is an error page
  if (workflow.data === undefined && workflow.status === 'error') {
    return (
      <SettingsPage title={t('automations.title', 'Automations')} description={LOADING_LINE()}>
        <RecordProblem error={workflow.error} onRetry={() => void workflow.refetch()} />
      </SettingsPage>
    );
  }
  const w = workflow.data;
  if (!w) return null;
  // a standard message of the platform is changed on its own page: here it is only read
  if (w.system_type === null) {
    return (
      <Suspense
        fallback={
          <SettingsPage title={w.name} description={LOADING_LINE()} headingRef={headingRef}>
            <LoadingState variant="record" />
          </SettingsPage>
        }
      >
        <Builder
          key={w.id}
          workflow={w}
          headingRef={headingRef}
          stateActions={<StateButtons workflow={w} />}
          workflowReadFailed={workflow.status === 'error'}
          onRetryWorkflow={() => void workflow.refetch()}
        >
          <Versions id={id} trigger={w.trigger_event} />
          <Runs id={id} definition={w.definition} />
        </Builder>
      </Suspense>
    );
  }
  return (
    <SettingsPage
      title={w.name}
      description={statusLine(w)}
      headingRef={headingRef}
      actions={<StateButtons workflow={w} />}
    >
      {workflow.status === 'error' ? <RefreshFailed onRetry={() => void workflow.refetch()} /> : null}
      <RecordSection title={t('automations.facts.title', 'How it works')}>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-4">
          <Fact label={t('automations.facts.state', 'State')}>
            <Badge variant={statusTone(w.status)}>{statusWord(w.status)}</Badge>
          </Fact>
          <Fact label={t('automations.facts.trigger', 'What starts it')}>{triggerWord(w.trigger_event)}</Fact>
          <Fact label={t('automations.facts.version', 'Version the runs follow')}>
            {w.version === 0 ? t('automations.version.none', 'Never published') : String(w.version)}
          </Fact>
          <Fact label={t('automations.facts.created', 'Added')}>{formatDateTime(w.created_at, place)}</Fact>
        </dl>
        <p className={`mt-3 ${QUIET}`}>
          {t(
            'automations.facts.system',
            'This is a standard message. Change its steps and state on the Standard messages page, not here.',
          )}
        </p>
      </RecordSection>
      <Versions id={id} trigger={w.trigger_event} />
      <Runs id={id} definition={w.definition} />
    </SettingsPage>
  );
}
