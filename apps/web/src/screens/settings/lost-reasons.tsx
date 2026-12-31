// Settings > Lead settings > Lost reasons (UI1-03). API: /v1/inquiry-lost-reasons. The code `inactivity` is reserved
// for the automatic close; the server refuses it and says so.
import { CircleSlash } from 'lucide-react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { type ChoiceKind, ChoiceList, type ChoiceRow, readRows } from './choice-list';
import { settingDeletion } from './setting-delete';

type Reason = components['schemas']['InquiryLostReason'] & ChoiceRow;

const kind = (): ChoiceKind<Reason> => ({
  resource: 'inquiry-lost-reasons',
  title: t('settings.lostReasons.title', 'Lost reasons'),
  description: t(
    'settings.lostReasons.description',
    'Why a {lead} was lost. Picked when it moves to a lost stage.',
    {
      lead: lower(entityLabel('inquiry', 'one')),
    },
  ),
  thing: t('settings.lostReasons.thing', 'lost reason'),
  things: t('settings.lostReasons.things', 'lost reasons'),
  icon: CircleSlash,
  iconName: 'CircleSlash',
  deletion: settingDeletion('inquiry-lost-reasons'),
  fetch: () => readRows(() => api().GET('/v1/inquiry-lost-reasons')) as Promise<Reason[]>,
  create: (body, h) =>
    api().POST('/v1/inquiry-lost-reasons', {
      params: { header: { 'Idempotency-Key': h.idempotencyKey } },
      body: { key: body.key ?? '', label: body.label ?? '' },
    }),
  update: (row, body, h) =>
    api().PATCH('/v1/inquiry-lost-reasons/{id}', {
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
