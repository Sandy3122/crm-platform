// The loader of the builder (M16-08d): it reads the automation's draft and everything the rows choose from, and draws the
// designed states (loading, not found, error, view-only) before the page itself. It is a separate chunk: the builder is the
// largest screen and is read only when an automation is opened.
//
// The draft is read once and kept (`useDraft`, under a key of its own that no other write makes stale): the page holds its own
// copy while the person edits, so nothing but "Load the newest version" ever builds the page again from the server. The page is
// keyed on `generation` only, never on the version of the draft.
//
// A person who may only view (the draft and the lists answer 403) gets the same Setups as plain sentences (read-only-view.tsx),
// and always the versions and the runs below.
import { type ReactNode, type Ref, useMemo, useRef, useState } from 'react';
import { ApiError } from '@/api/errors';
import { LoadingState } from '@/components/patterns/states';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { BuilderPage } from './builder-page';
import { Notice } from './builder-parts';
import {
  readDraftEtag,
  useActionFields,
  useCatalogue,
  useChoices,
  useConditionFields,
  useContactTagList,
  useDraft,
  type Workflow,
} from './data';
import type { Lookups } from './lookups';
import { entityOfTrigger, limitsFrom, readDefinition } from './model';
import { ReadOnlyView } from './read-only-view';
import { statusLine } from './run-words';

export default function Builder({
  workflow,
  headingRef,
  stateActions,
  workflowReadFailed = false,
  onRetryWorkflow,
  children,
}: {
  workflow: Workflow;
  headingRef: Ref<HTMLHeadingElement>;
  stateActions: ReactNode;
  /** the read of the automation itself failed after the page was on the screen */
  workflowReadFailed?: boolean;
  onRetryWorkflow?: () => void;
  children?: ReactNode;
}) {
  const draft = useDraft(workflow.id);
  const conditions = useConditionFields();
  const actions = useActionFields();
  const choices = useChoices();
  const catalogue = useCatalogue();
  const tags = useContactTagList();
  const roles = useRoles();
  const [generation, setGeneration] = useState(0);
  // everything a save is built from (the content, the version, what starts it, whether it may start others) is taken from the
  // draft ONCE, together, when the page is built, and only a new generation takes it again: a later read of the draft (a retry, a
  // refetch) can never change one of them under the person's work
  const base = useRef<{
    generation: number;
    doc: ReturnType<typeof readDefinition>;
    trigger: string;
    allowChained: boolean;
    etag: string | null;
  } | null>(null);
  if (draft.data && (base.current === null || base.current.generation !== generation))
    base.current = {
      generation,
      doc: readDefinition(draft.data.view.definition ?? null),
      trigger: draft.data.view.trigger_event ?? workflow.trigger_event,
      allowChained: draft.data.view.allow_chained ?? workflow.allow_chained,
      etag: draft.data.etag ?? null,
    };
  const zone = useLocations().placeFor(null).timeZone ?? null;

  const helpers = [conditions, actions, choices, catalogue];
  // the loading, error and read-only pages are for a first read only: once a list is on the page, a later read that fails
  // (a refetch after a pause or a save) never takes the page away from the person; it says so quietly
  const forbidden = (q: { error: unknown; data: unknown }) =>
    q.data === undefined && q.error instanceof ApiError && q.error.status === 403;
  // the right to change automations is the right to read the draft and the lists the rows choose from: without it the page
  // shows what is stored, as text
  const noRight = [draft, ...helpers].some(forbidden);
  const trigger = base.current?.trigger ?? workflow.trigger_event;

  const lookups: Lookups = useMemo(
    () => ({
      entity: catalogue.data ? entityOfTrigger(catalogue.data, trigger) : undefined,
      catalogue: catalogue.data,
      conditionFields: conditions.data?.condition_fields ?? [],
      actionFields: actions.data?.fields ?? [],
      paths: actions.data?.paths ?? [],
      choices: choices.data,
      tags: tags.data ?? [],
      roles: (roles.data?.data ?? []).map((r) => ({ id: r.id, name: r.name })),
      limits: limitsFrom(choices.data?.setup_limits, catalogue.data?.caps?.max_steps),
      zone,
    }),
    [catalogue.data, conditions.data, actions.data, choices.data, tags.data, roles.data, trigger, zone],
  );

  const frame = (content: ReactNode) => (
    <SettingsPage
      title={workflow.name}
      description={t('automations.loading', 'Reading this automation.')}
      headingRef={headingRef}
      actions={stateActions}
    >
      {content}
    </SettingsPage>
  );
  const frameWithSections = (content: ReactNode) => (
    <SettingsPage
      title={workflow.name}
      description={statusLine(workflow)}
      headingRef={headingRef}
      actions={stateActions}
    >
      {content}
      {children}
    </SettingsPage>
  );

  // a person who may only view: the stored definition as text, the versions and the runs below (their own rights apply there)
  if (noRight) {
    const stored = readDefinition(workflow.draft?.definition ?? workflow.definition ?? null);
    return frameWithSections(
      <>
        <Notice state="read-only">
          {t('builder.readOnly.noRight', 'You can see this automation but not change it.')}
        </Notice>
        {stored.ok ? (
          <ReadOnlyView
            doc={stored.doc}
            lookups={lookups}
            trigger={workflow.draft?.trigger_event ?? workflow.trigger_event}
            unpublished={Boolean(workflow.draft)}
            version={workflow.version}
          />
        ) : (
          <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'builder.unreadable',
              'This automation is stored in a form this screen cannot read. It is kept exactly as it is, and nothing can be changed here.',
            )}
          </p>
        )}
      </>,
    );
  }
  if ([draft, ...helpers].some((q) => q.data === undefined && q.status === 'pending'))
    return frame(<LoadingState variant="record" />);
  const failed = [draft, ...helpers].find((q) => q.data === undefined && q.status === 'error');
  const refreshFailed =
    workflowReadFailed || [draft, ...helpers].some((q) => q.data !== undefined && q.status === 'error');
  if (failed)
    return frameWithSections(
      <RecordProblem
        error={failed.error}
        onRetry={() => {
          for (const q of [draft, ...helpers])
            if (q.data === undefined && q.status === 'error') void q.refetch();
        }}
      />,
    );

  const mounted = base.current;
  if (!mounted) return frame(<LoadingState variant="record" />);
  const read = mounted.doc;
  if (!read.ok)
    return frameWithSections(
      <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'builder.unreadable',
          'This automation is stored in a form this screen cannot read. It is kept exactly as it is, and nothing can be changed here.',
        )}
      </p>,
    );

  return (
    <BuilderPage
      key={generation}
      workflow={workflow}
      headingRef={headingRef}
      initialDoc={read.doc}
      trigger={trigger}
      allowChained={mounted.allowChained}
      initialEtag={mounted.etag}
      readOnlyReason={workflow.status === 'archived' ? 'archived' : null}
      lookups={lookups}
      readEtag={() => readDraftEtag(workflow.id)}
      reload={async () => {
        // reads the draft again and builds the page from it: the one place unsaved work is given up, and only when asked and
        // only when the read worked (a failed read keeps the page, the work and the notice)
        const result = await draft.refetch();
        if (result.isError || !result.data) return false;
        setGeneration((n) => n + 1);
        return true;
      }}
      catalogue={catalogue.data}
      stateActions={stateActions}
      refreshFailed={refreshFailed}
      // "Try again" reads the lists and the automation's own state only; the draft is never read under the page (that is
      // "Load the newest version", which asks first when work is not saved)
      draftReadFailed={draft.status === 'error'}
      onRetryRefresh={() => {
        for (const q of helpers) if (q.status === 'error') void q.refetch();
        onRetryWorkflow?.();
      }}
    >
      {children}
    </BuilderPage>
  );
}
