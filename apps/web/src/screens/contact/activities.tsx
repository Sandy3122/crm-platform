// /contacts/:id/activities: the Activities (API: tasks) of a Contact, with their state and due time (in the
// Activity's Location time zone). A task with no title is named by its type in words.
import { ListChecks } from 'lucide-react';
import { api } from '@/api/client';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { activityTitle } from '@/records/activity-title';
import { EmptyPlace, RelatedList, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { ContactTab, emptyTitle } from './shared';

function ActivitiesOfContact({ contactId }: { contactId: string }) {
  const list = useCursorList({
    key: ['contacts', contactId, 'tasks'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/tasks', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const locations = useLocations();
  return (
    <RelatedList
      title={entityLabel('task', 'many')}
      list={list}
      rowKey={(a) => a.id}
      to={(a) => recordPath('task', a.id)}
      primary={(a) => activityTitle(a)}
      secondary={(a) =>
        a.due_at
          ? t('contacts.activities.due', 'Due {date}', {
              date: formatDateTime(a.due_at, locations.zoneFor(a.location_id)),
            })
          : undefined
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
  return <ContactTab>{(contact) => <ActivitiesOfContact contactId={contact.id} />}</ContactTab>;
}
