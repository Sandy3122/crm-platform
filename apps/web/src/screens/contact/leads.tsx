// /contacts/:id/leads: the Leads (API: Inquiries) of a Contact. A row carries ids only, so the stage name comes
// from the stages lookup; if that call is refused the row says "Unknown stage" rather than inventing a name.
import { Target } from 'lucide-react';
import { api } from '@/api/client';
import { formatDate } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { useInquiryStages, useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { ContactTab, emptyTitle } from './shared';

function LeadsOfContact({ contactId }: { contactId: string }) {
  const list = useCursorList({
    key: ['contacts', contactId, 'inquiries'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/inquiries', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const stages = useInquiryStages();
  const locations = useLocations();
  return (
    <RelatedList
      title={entityLabel('inquiry', 'many')}
      list={list}
      rowKey={(i) => i.id}
      to={(i) => recordPath('inquiry', i.id)}
      primary={(i) => stages.stageName(i.stage_id) ?? t('contacts.leads.stage.unknown', 'Unknown stage')}
      secondary={(i) =>
        t('contacts.leads.created', 'Created {date}', {
          date: formatDate(i.created_at, locations.zoneFor(i.location_id)),
        })
      }
      trailing={(i) => <StatusBadge status={i.outcome} />}
      empty={
        <EmptyPlace
          icon={Target}
          iconName="Target"
          title={emptyTitle('inquiry')}
          description={t(
            'contacts.leads.empty.description',
            '{things} show here when this {contact} makes an enquiry or one is opened for them.',
            { things: entityLabel('inquiry', 'many'), contact: lower(entityLabel('contact', 'one')) },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <ContactTab>{(contact) => <LeadsOfContact contactId={contact.id} />}</ContactTab>;
}
