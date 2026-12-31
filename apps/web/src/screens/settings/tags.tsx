// Settings > Customisation > Tags (M15-DEL-UI, PADR-107 point 8). API: GET /v1/contact-tags?include_counts=true (needs
// `contacts.manage`), POST to add, PUT /v1/contact-tags/{id} to rename or retire, and the shared Delete dialog. A tag in use
// moves as a merge does: each person gets the other tag, and nobody carries the same tag twice.
// The list is the shared ChoiceList; a tag's `code` is shown as the list's code, and a PUT takes no If-Match, so the
// version the list keeps for that is a placeholder.
import { Tag } from 'lucide-react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { ColumnDef } from '@/components/patterns/data-table';
import { entityLabel } from '@/nav/labels';
import { lower, num, t } from '@/records/t';
import { type ChoiceKind, ChoiceList, type ChoiceRow } from './choice-list';
import { settingDeletion } from './setting-delete';

type TagRow = ChoiceRow & { contact_count: number | null };
type Definition = components['schemas']['ContactTagDefinition'];
type Result = { data?: Definition; error?: unknown; response: Response };

const asRow = (d: Definition): TagRow => ({
  id: d.id,
  key: d.code,
  label: d.label,
  // the list only needs to know whether it is retired; the API keeps no date for it
  retired_at: d.retired ? 'retired' : null,
  version: 0,
  contact_count: d.contact_count ?? null,
});

/** the list's writes answer `{id, version}`; a tag's answer is the tag itself */
const written = (r: Result) => ({
  response: r.response,
  error: r.error,
  ...(r.data ? { data: { id: r.data.id, version: 0 } } : {}),
});

const kind = (): ChoiceKind<TagRow> => {
  const contacts = lower(entityLabel('contact', 'many'));
  const count: ColumnDef<TagRow> = {
    id: 'count',
    accessorFn: (r) => r.contact_count ?? -1,
    header: entityLabel('contact', 'many'),
    cell: ({ row }) =>
      row.original.contact_count === null ? null : (
        <span className="tabular-nums">{num(row.original.contact_count)}</span>
      ),
  };
  return {
    resource: 'contact-tags',
    title: t('settings.tags.title', 'Tags'),
    description: t(
      'settings.tags.description',
      'Labels you put on {contacts}, with how many carry each. Deleting a tag in use gives those {contacts} another tag first.',
      { contacts },
    ),
    thing: t('settings.tags.thing', 'tag'),
    things: t('settings.tags.things', 'tags'),
    icon: Tag,
    iconName: 'Tag',
    extraColumns: [count],
    cardDetail: (r) =>
      r.contact_count === null ? null : (
        <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('settings.tags.carried', '{count, plural, one {# {contact}} other {# {contacts}}}', {
            count: r.contact_count,
            contact: lower(entityLabel('contact', 'one')),
            contacts,
          })}
        </span>
      ),
    deletion: settingDeletion('contact-tags'),
    fetch: async () =>
      (
        await unwrap(
          await api().GET('/v1/contact-tags', {
            params: { query: { include_counts: true, include_retired: true } },
          }),
        )
      ).data.map(asRow),
    create: async (body, h) =>
      written(
        await api().POST('/v1/contact-tags', {
          params: { header: { 'Idempotency-Key': h.idempotencyKey } },
          body: { code: body.key ?? '', label: body.label ?? '' },
        }),
      ),
    update: async (row, body, h) =>
      written(
        await api().PUT('/v1/contact-tags/{id}', {
          params: { path: { id: row.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
          body: {
            ...(body.label !== undefined ? { label: body.label } : {}),
            ...(body.retired !== undefined ? { retired: body.retired } : {}),
          },
        }),
      ),
  };
};

export function Component() {
  return <ChoiceList kind={kind()} />;
}
