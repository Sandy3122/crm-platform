// Settings > Lead settings > Stages (UI1-03). API: /v1/inquiry-stages. A stage's category (open, won or lost) is
// fixed once created, and the first stage and the inactivity target are marked; both are said in words here.
import { useQuery } from '@tanstack/react-query';
import { ListOrdered } from 'lucide-react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { ColumnDef } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { entityLabel } from '@/nav/labels';
import { statusVariant } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type ChoiceKind, ChoiceList, type ChoiceRow, readRows } from './choice-list';
import { etagOfVersion } from './choice-rules';
import { settingDeletion } from './setting-delete';

type Stage = components['schemas']['InquiryStage'] & ChoiceRow;

const NOTE_ID = 'stage-qualified-note';

/** The stages the campaign report counts as qualified (the stage list itself does not carry the mark). */
function useQualified() {
  return useQuery({
    // under the stages' own key root, so a save of a stage reads it again
    queryKey: ['inquiry-stages', 'qualified'],
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () =>
      new Set(
        (await unwrap(await api().GET('/v1/reports/campaigns/qualified-stages'))).data.map((d) => d.stage_id),
      ),
  });
}

/** One switch per stage: "counts as qualified" in the campaign report. It saves at once; the sentence under the table says what it changes. */
function QualifiedSwitch({ row, card = false }: { row: Stage; card?: boolean }) {
  const marked = useQualified();
  const write = useWrite<{ counts_as_qualified: boolean }, { id: string; version: number }>({
    resource: 'inquiry-stages',
    recordId: row.id,
    etag: etagOfVersion(row.version),
    // the campaign report's numbers change too, so any open report is read again
    also: [['reports']],
    // two people change one stage: the list and the marks are read again, so the switch shows the latest setting
    refreshOnConflict: true,
    messageFor: (error) =>
      error.status === 412
        ? t(
            'settings.stages.qualified.changed',
            'Someone else changed this stage. It now shows the latest setting; press the switch again if you still want the change.',
          )
        : null,
    place: () => null,
    send: (body, h) =>
      api().PATCH('/v1/inquiry-stages/{id}', {
        params: {
          path: { id: row.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
  if (marked.isError) {
    return (
      <span className="text-[var(--color-muted)]">
        <span aria-hidden="true">—</span>
        <span className="sr-only">{t('settings.stages.qualified.unknown', 'Not known')}</span>
      </span>
    );
  }
  const on = marked.data?.has(row.id) ?? false;
  return (
    <div className="flex flex-col gap-1">
      <Switch
        isSelected={on}
        isDisabled={marked.isPending || write.pending || row.retired_at !== null}
        aria-label={t('settings.stages.qualified.named', 'Counts as qualified: {name}', { name: row.label })}
        aria-describedby={NOTE_ID}
        onChange={(next) => void write.submit({ counts_as_qualified: next })}
      >
        {/* in the table the switch is the whole cell (its name says the rest); on a card the words stay in view */}
        <span className={card ? undefined : 'sr-only'}>
          {card
            ? t('settings.stages.qualified.card', 'Counts as qualified')
            : on
              ? t('settings.stages.qualified.yes', 'Yes')
              : t('settings.stages.qualified.no', 'No')}
        </span>
      </Switch>
      {write.message ? (
        <p role="alert" className="max-w-64 text-[length:var(--text-xs)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
    </div>
  );
}

/** The sentence under the table. When the marks could not be read it says so, with a way to try again. */
function QualifiedNote({ lead }: { lead: string }) {
  const marked = useQualified();
  return (
    <>
      {marked.isError ? (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center gap-3 text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          <span>
            {t('settings.stages.qualified.error', 'We could not read which stages count as qualified.')}
          </span>
          <Button variant="outline" size="sm" onPress={() => void marked.refetch()}>
            {t('settings.stages.qualified.retry', 'Try again')}
          </Button>
        </div>
      ) : null}
      <p id={NOTE_ID} className="mt-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'settings.stages.qualified.note',
          'Qualified: the campaign report counts a {lead} that is or ever was in this stage as qualified. Changing it also changes the numbers of past months.',
          { lead },
        )}
      </p>
    </>
  );
}

const extraColumns: ColumnDef<Stage>[] = [
  {
    id: 'category',
    accessorFn: (s) => s.category,
    header: t('settings.stages.col.category', 'Counts as'),
    cell: ({ row }) => (
      <Badge variant={statusVariant(row.original.category)}>{outcomeWord(row.original.category)}</Badge>
    ),
  },
  {
    id: 'position',
    accessorFn: (s) => s.position,
    header: t('settings.stages.col.position', 'Order'),
    cell: ({ row }) => <span className="tabular-nums">{row.original.position}</span>,
  },
  {
    id: 'marks',
    enableSorting: false,
    header: t('settings.stages.col.marks', 'Used for'),
    cell: ({ row }) => (
      <span className="flex flex-wrap gap-1">
        {row.original.is_initial ? (
          <Badge variant="outline">{t('settings.stages.initial', 'First stage')}</Badge>
        ) : null}
        {row.original.is_inactivity_target ? (
          <Badge variant="outline">{t('settings.stages.inactivity', 'Inactivity close')}</Badge>
        ) : null}
      </span>
    ),
  },
  {
    id: 'qualified',
    enableSorting: false,
    header: t('settings.stages.col.qualified', 'Qualified'),
    cell: ({ row }) => <QualifiedSwitch row={row.original} />,
  },
];

const kind = (): ChoiceKind<Stage> => {
  const lead = lower(entityLabel('inquiry', 'one'));
  return {
    resource: 'inquiry-stages',
    title: t('settings.stages.title', 'Stages'),
    description: t(
      'settings.stages.description',
      'The steps a {lead} moves through. Each step counts as open, won or lost.',
      { lead },
    ),
    thing: t('settings.stages.thing', 'stage'),
    things: t('settings.stages.things', 'stages'),
    icon: ListOrdered,
    iconName: 'ListOrdered',
    category: {
      label: t('settings.stages.category', 'Counts as'),
      description: t(
        'settings.stages.category.help',
        'Open while the {lead} is being worked, won or lost when it ends. This cannot be changed after you save.',
        { lead },
      ),
      options: [
        { id: 'open', label: outcomeWord('open') },
        { id: 'won', label: outcomeWord('won') },
        { id: 'lost', label: outcomeWord('lost') },
      ],
    },
    extraColumns,
    cardDetail: (s) => (
      <>
        <Badge variant={statusVariant(s.category)}>{outcomeWord(s.category)}</Badge>
        {s.is_initial ? <Badge variant="outline">{t('settings.stages.initial', 'First stage')}</Badge> : null}
        {s.is_inactivity_target ? (
          <Badge variant="outline">{t('settings.stages.inactivity', 'Inactivity close')}</Badge>
        ) : null}
        <div className="basis-full pt-1">
          <QualifiedSwitch row={s} card />
        </div>
      </>
    ),
    tableFrom: 'wide',
    note: <QualifiedNote lead={lead} />,
    deletion: {
      ...settingDeletion('inquiry-stages'),
      // a move never reopens or closes a lead: only a stage of the same category may take its place
      sameKind: (candidate, stage) => candidate.category === stage.category,
    },
    fetch: () => readRows(() => api().GET('/v1/inquiry-stages')) as Promise<Stage[]>,
    create: (body, h) =>
      api().POST('/v1/inquiry-stages', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body: {
          key: body.key ?? '',
          label: body.label ?? '',
          category: (body.category ?? 'open') as 'open' | 'won' | 'lost',
        },
      }),
    update: (row, body, h) =>
      api().PATCH('/v1/inquiry-stages/{id}', {
        params: {
          path: { id: row.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body: {
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.retired !== undefined ? { retired: body.retired } : {}),
        },
      }),
  };
};

export function Component() {
  return <ChoiceList kind={kind()} />;
}
