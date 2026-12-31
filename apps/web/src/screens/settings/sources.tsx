// Settings > Lead settings > Sources (UI1-03). API: /v1/inquiry-sources. Each source belongs to one category (Meta
// Ads, Website, Referral...), fixed once created; the category is what reports group by.
import { Megaphone } from 'lucide-react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { ColumnDef } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { sourceLabel } from '../lead/shared';
import { type ChoiceKind, ChoiceList, type ChoiceRow, readRows } from './choice-list';
import { settingDeletion } from './setting-delete';

type Source = components['schemas']['InquirySource'] & ChoiceRow;
type Category = Source['category'];

/** In the order the API documents them. */
const CATEGORIES: Category[] = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
  'unknown',
];

const extraColumns: ColumnDef<Source>[] = [
  {
    id: 'category',
    accessorFn: (s) => sourceLabel(s.category),
    header: t('settings.sources.col.category', 'Category'),
    cell: ({ row }) => sourceLabel(row.original.category),
  },
];

const kind = (): ChoiceKind<Source> => ({
  resource: 'inquiry-sources',
  title: t('settings.sources.title', 'Sources'),
  description: t(
    'settings.sources.description',
    'Where a {lead} came from. Reports group sources by category.',
    {
      lead: lower(entityLabel('inquiry', 'one')),
    },
  ),
  thing: t('settings.sources.thing', 'source'),
  things: t('settings.sources.things', 'sources'),
  icon: Megaphone,
  iconName: 'Megaphone',
  category: {
    label: t('settings.sources.category', 'Category'),
    description: t(
      'settings.sources.category.help',
      'The kind of source. This cannot be changed after you save.',
    ),
    options: CATEGORIES.map((c) => ({ id: c, label: sourceLabel(c) })),
  },
  extraColumns,
  cardDetail: (s) => <Badge variant="outline">{sourceLabel(s.category)}</Badge>,
  deletion: settingDeletion('inquiry-sources'),
  fetch: () => readRows(() => api().GET('/v1/inquiry-sources')) as Promise<Source[]>,
  create: (body, h) =>
    api().POST('/v1/inquiry-sources', {
      params: { header: { 'Idempotency-Key': h.idempotencyKey } },
      body: {
        key: body.key ?? '',
        label: body.label ?? '',
        category: (body.category ?? 'other') as Category,
      },
    }),
  update: (row, body, h) =>
    api().PATCH('/v1/inquiry-sources/{id}', {
      params: {
        path: { id: row.id },
        header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
      },
      body: {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.retired !== undefined ? { retired: body.retired } : {}),
      },
    }),
});

export function Component() {
  return <ChoiceList kind={kind()} />;
}
