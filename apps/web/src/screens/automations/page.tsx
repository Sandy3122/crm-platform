// Automations > All automations (M6-16). API: /v1/workflows... (`workflows.view` to read, `workflows.manage` to edit,
// `workflows.publish` to turn on, pause, resume or archive). The buttons show for everyone and a refusal is said in
// words, like the other Settings pages, because the client has no permissions source yet.
//
// The list shows each automation with what starts it, its state in words and the version the runs follow. "Manage"
// opens it in the same page (`?workflow=<id>`: an id and nothing else, so no name ever reaches the address bar, the
// page title or the browser history; the Back button works). The detail view is detail.tsx.
//
// Designed states: loading (skeleton), empty ("No automations yet"), not permitted (403), error with a retry, and a
// banner on an automation the safety limit paused.
import { Workflow as WorkflowIcon } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useSession } from '@/api/session';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { LoadMoreFooter } from '@/records/load-more-table';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { useFocusHeading } from '../settings/unite-detail';
import { isWorkflowId, LIST_PATH, useChoices, useWorkflows, type WorkflowSummary } from './data';
import { WorkflowView } from './detail';
import { statusLine, statusTone, statusWord, triggerWord } from './run-words';

const ExamplePicker = lazy(() => import('./example-picker.tsx'));

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

/**
 * The second line of a card: only what the state line does not already say. An automation that is on already says
 * "Running on version 2", and one that was never published already says so (and has nothing but unpublished
 * changes), so a card repeats neither.
 */
export function versionLine(w: WorkflowSummary): string | null {
  // never published: the state line already says there is nothing live, and every draft is unpublished
  if (w.version === 0) return null;
  if (w.has_draft) {
    return t('automations.version.withDraft', 'Unpublished changes are waiting to be published.');
  }
  if (w.status === 'active') return null;
  return t('automations.version.published', 'Version {version}', { version: w.version });
}

function WorkflowCard({ workflow }: { workflow: WorkflowSummary }) {
  return (
    <li
      data-status={workflow.status}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex items-start justify-between gap-x-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={WorkflowIcon} name="Workflow" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{workflow.name}</h2>
            <p className={QUIET}>{triggerWord(workflow.trigger_event)}</p>
          </div>
        </div>
        <span className="shrink-0">
          <Badge variant={statusTone(workflow.status)}>{statusWord(workflow.status)}</Badge>
        </span>
      </div>
      <p className={QUIET}>{statusLine(workflow)}</p>
      {versionLine(workflow) ? <p className={QUIET}>{versionLine(workflow)}</p> : null}
      {workflow.system_type !== null ? (
        <p className={QUIET}>
          {t('automations.card.system', 'A standard message. Change it on the Standard messages page.')}
        </p>
      ) : null}
      <div>
        <Link
          to={`${LIST_PATH}?workflow=${workflow.id}`}
          data-manage={workflow.id}
          aria-label={t('automations.card.manageNamed', 'Manage {name}', { name: workflow.name })}
          className="inline-flex h-8 items-center justify-center rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {t('automations.card.manage', 'Manage')}
        </Link>
      </div>
    </li>
  );
}

function WorkflowList() {
  const list = useWorkflows();
  // "New automation" is a dialog in a chunk of its own, read only when it is opened
  const [starting, setStarting] = useState(false);
  // the browser has no list of rights: the lists a builder reads need `workflows.manage`, so a person who gets them may make one
  const mayMake = useChoices().isSuccess;
  const newButton = mayMake ? (
    <Button variant="outline" onPress={() => setStarting(true)}>
      {t('automations.new', 'New automation')}
    </Button>
  ) : null;
  const stopped = list.rows.filter((w) => w.pause_reason === 'circuit_breaker');
  return (
    <SettingsPage
      title={t('automations.title', 'Automations')}
      description={t(
        'automations.description',
        'What the system does by itself when something happens: it sends a message, opens work for staff, or tags someone.',
      )}
      {...(list.status === 'success' && !list.hasNextPage ? { count: list.rows.length } : {})}
      actions={newButton}
    >
      {starting ? (
        <Suspense fallback={null}>
          <ExamplePicker onClose={() => setStarting(false)} />
        </Suspense>
      ) : null}
      {stopped.length > 0 ? (
        <div
          role="status"
          className="rounded-[var(--radius-panel)] border border-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {stopped.length === 1
            ? t(
                'automations.banner.breaker.one',
                'The safety limit paused {name}: it tried to act far more often than usual.',
                { name: stopped[0]?.name ?? '' },
              )
            : t(
                'automations.banner.breaker.many',
                'The safety limit paused {count} automations: they tried to act far more often than usual.',
                { count: stopped.length },
              )}
        </div>
      ) : null}
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={WorkflowIcon}
            iconName="Workflow"
            title={t('automations.empty.title', 'No automations yet')}
            description={
              mayMake
                ? t('automations.empty.make', 'Make one from an example or from nothing.')
                : t('automations.empty.description', 'None is set up yet. Ask your administrator.')
            }
            action={newButton}
          />
        }
      >
        <ul
          aria-label={t('automations.title', 'Automations')}
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-3"
        >
          {list.rows.map((w) => (
            <WorkflowCard key={w.id} workflow={w} />
          ))}
        </ul>
        <LoadMoreFooter list={list} />
      </RecordList>
    </SettingsPage>
  );
}

function AutomationsPage() {
  const [params] = useSearchParams();
  const raw = params.get('workflow');
  const id = isWorkflowId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the Manage link of the automation that was open
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (id) {
      lastOpened.current = id;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-manage="${last}"]`)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [id]);
  return id ? <WorkflowView id={id} headingRef={headingRef} /> : <WorkflowList />;
}

/**
 * The page of ONE session. When the client state is cleared (the session ended, a tenant switch, a logout) it is emptied at
 * once and stays empty for the rest of its life, so unsaved work of the builder never outlives the session and a late answer
 * never fills the next session's data in.
 */
export function Component() {
  const session = useSession();
  const ended = useRef(false);
  if (!session) ended.current = true;
  return ended.current ? null : <AutomationsPage />;
}
