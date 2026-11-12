// /contacts/:id/activities: the Activities (API: tasks) of a Contact, with their state and due time (in the
// Activity's Location time zone). A task with no title is named by its type in words.
import { ListChecks } from 'lucide-react';
import { api } from '@/api/client';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { activityTitle, typeLabel } from '@/records/activity-title';
import { EmptyPlace, RelatedList, StatusBadge, statusWord } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { linkName } from '@/records/link-name';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { NewActivityButton } from '../activity/actions';
import { type Contact, ContactTab, emptyTitle } from './shared';

function ActivitiesOfContact({ contact }: { contact: Contact }) {
  const contactId = contact.id;
  const list = useCursorList({
    key: ['contacts', contactId, 'tasks'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/tasks', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const locations = useLocations();
  const due = (a: { due_at: string | null; location_id: string | null }) =>
    a.due_at
      ? t('contacts.activities.due', 'Due {date}', {
          date: formatDateTime(a.due_at, locations.placeFor(a.location_id)),
        })
      : undefined;
  return (
    <RelatedList
      title={entityLabel('task', 'many')}
      list={list}
      action={
        <NewActivityButton
          variant="outline"
          size="sm"
          openAfter={false}
          subject={{ contactId, locationId: contact.location_id ?? null }}
        />
      }
      rowKey={(a) => a.id}
      to={(a) => recordPath('task', a.id)}
      primary={(a) => activityTitle(a)}
      secondary={(a) => due(a)}
      // what the row shows, in order; the type is added when the title hides it, so untitled rows differ by state
      linkName={(a) =>
        linkName(
          [activityTitle(a), due(a), statusWord(a.state)],
          [a.title ? lower(typeLabel(a)) : undefined, lower(entityLabel('task', 'one'))],
        )
      }
      trailing={(a) => <StatusBadge status={a.state} />}
      empty={
        <EmptyPlace
          icon={ListChecks}
          iconName="ListChecks"
          title={emptyTitle('task')}
          description={t(
            'contacts.activities.empty.description',
            '{things} such as calls and follow-ups for this {contact} will appear here.',
            { things: entityLabel('task', 'many'), contact: lower(entityLabel('contact', 'one')) },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <ContactTab>{(contact) => <ActivitiesOfContact contact={contact} />}</ContactTab>;
}
