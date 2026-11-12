// /contacts/:id/leads: the Leads (API: Inquiries) of a Contact. A row carries ids only, so the stage name comes
// from the stages lookup; if that call is refused the row says "Unknown stage" rather than inventing a name.
import { Target } from 'lucide-react';
import { api } from '@/api/client';
import { formatDate } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList, StatusBadge, statusWord } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { linkName } from '@/records/link-name';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { NewLeadButton } from '../lead/actions';
import { type Contact, ContactTab, emptyTitle } from './shared';

function LeadsOfContact({ contact }: { contact: Contact }) {
  const contactId = contact.id;
  const list = useCursorList({
    key: ['contacts', contactId, 'inquiries'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/inquiries', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const stages = useStages();
  const locations = useLocations();
  const lead = entityLabel('inquiry', 'one');
  const created = (i: { created_at: string; location_id: string }) =>
    t('contacts.leads.created', 'Created {date}', {
      date: formatDate(i.created_at, locations.placeFor(i.location_id)),
    });
  // hold the rows back until the stages answer, so "Unknown stage" never flashes
  const gate = {
    ...list,
    status: list.status === 'success' && stages.isLoading ? ('pending' as const) : list.status,
  };
  return (
    <RelatedList
      title={entityLabel('inquiry', 'many')}
      list={gate}
      action={<NewLeadButton contact={{ id: contactId, location_id: contact.location_id ?? null }} />}
      rowKey={(i) => i.id}
      to={(i) => recordPath('inquiry', i.id)}
      primary={(i) => stages.nameOf(i.stage_id) ?? unknownStage()}
      // everything the row shows, in the order it shows it, then what tells rows apart
      linkName={(i) =>
        linkName(
          [stages.nameOf(i.stage_id) ?? unknownStage(), created(i), statusWord(i.outcome)],
          [lower(lead), locations.nameOf(i.location_id)],
        )
      }
      secondary={(i) => created(i)}
      trailing={(i) => <StatusBadge status={i.outcome} />}
      empty={
        <EmptyPlace
          icon={Target}
          iconName="Target"
          title={emptyTitle('inquiry')}
          description={t(
            'contacts.leads.empty.description',
            '{things} opened for this {contact} appear here.',
            { things: entityLabel('inquiry', 'many'), contact: lower(entityLabel('contact', 'one')) },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <ContactTab>{(contact) => <LeadsOfContact contact={contact} />}</ContactTab>;
}
