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
import { type ReactNode, type Ref, useMemo, useState } from 'react';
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
  const zone = useLocations().placeFor(null).timeZone ?? null;

  const helpers = [conditions, actions, choices, catalogue];
  // the loading, error and read-only pages are for a first read only: once a list is on the page, a later read that fails
  // (a refetch after a pause or a save) never takes the page away from the person; it says so quietly
  const forbidden = (q: { error: unknown; data: unknown }) =>
    q.data === undefined && q.error instanceof ApiError && q.error.status === 403;
  // the right to change automations is the right to read the draft and the lists the rows choose from: without it the page
  // shows what is stored, as text
  const noRight = [draft, ...helpers].some(forbidden);
  const trigger = draft.data?.view.trigger_event ?? workflow.trigger_event;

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

  const read = readDefinition(draft.data?.view.definition ?? null);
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
      allowChained={draft.data?.view.allow_chained ?? workflow.allow_chained}
      initialEtag={draft.data?.etag ?? null}
      readOnlyReason={workflow.status === 'archived' ? 'archived' : null}
      lookups={lookups}
      readEtag={() => readDraftEtag(workflow.id)}
      reload={async () => {
        // reads the draft again and builds the page from it: the one place unsaved work is given up, and only when asked
        await draft.refetch();
        setGeneration((n) => n + 1);
      }}
      catalogue={catalogue.data}
      stateActions={stateActions}
      refreshFailed={refreshFailed}
      onRetryRefresh={() => {
        for (const q of [draft, ...helpers]) if (q.status === 'error') void q.refetch();
        onRetryWorkflow?.();
      }}
    >
      {children}
    </BuilderPage>
  );
}
