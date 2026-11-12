// Settings > Lead settings > Stages (UI1-03). API: /v1/inquiry-stages. A stage's category (open, won or lost) is
// fixed once created, and the first stage and the inactivity target are marked; both are said in words here.
import { ListOrdered } from 'lucide-react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { ColumnDef } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { entityLabel } from '@/nav/labels';
import { statusVariant } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { lower, t } from '@/records/t';
import { type ChoiceKind, ChoiceList, type ChoiceRow, readRows } from './choice-list';

type Stage = components['schemas']['InquiryStage'] & ChoiceRow;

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
      </>
    ),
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
