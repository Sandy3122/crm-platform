// Pieces shared by the Contact screens (the pattern the other record types copy: one `shared.tsx` per type).
//
// Conventions for a record type's folder `screens/<type>/`:
//   routes.ts   route patterns -> lazy modules (each module exports `Component`)
//   list.tsx    `/<type>`            useCursorList + RecordList + LoadMoreTable
//   detail.tsx  `/<type>/:id`        useRecord + RecordDetail
//   <tab>.tsx   `/<type>/:id/<tab>`  the record first (useRecord, so a merge moves the address and keeps the tab),
//                                    then the related list only once the record has loaded (RelatedList)
//   shared.tsx  the record fetcher, header and small helpers
// Message ids: `<type-plural>.<screen>.<part>`, for example `contacts.list.title`, `contacts.deals.empty.title`.
// Record words (Contact, Lead...) only through entityLabel()/label(); everything else through t() (records/t.ts).

import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordHeader, RecordPage } from '@/components/patterns/record-page';
import { entityLabel } from '@/nav/labels';
import { minorBadge } from '@/records/age-group';
import { useRecord } from '@/records/hooks';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';

export type Contact = components['schemas']['Contact'];

/** The contact in the address (`:id`), read through useRecord: 301 for a merged one is followed, tab kept. */
export function useContactRecord(id: string) {
  return useRecord<Contact>({
    apiResource: 'contacts',
    entity: 'contact',
    id,
    fetcher: (contactId) => api().GET('/v1/contacts/{id}', { params: { path: { id: contactId } } }),
  });
}

/** The first contact point marked primary, else the first one; undefined if the API sent none. */
export function primaryPoint(contact: Contact) {
  const points = contact.contact_points ?? [];
  return points.find((p) => p.primary) ?? points[0];
}

/** The name on the record page is page content (never the document title or the address). */
export function ContactHeader({ contact }: { contact: Contact }) {
  return <RecordHeader title={contact.name} status={minorBadge(contact.is_minor)} />;
}

/**
 * Frame of every Contact tab screen: reads the contact first. `children` is rendered only after the contact has
 * loaded and has not been merged away, and must be a component (it owns the hooks of its own list).
 */
export function ContactTab({ children }: { children: (contact: Contact) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useContactRecord(id);
  return (
    <RecordDetail query={query}>
      {(contact) => (
        <RecordPage>
          <ContactHeader contact={contact} />
          {children(contact)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}

/** The sentence parts every tab's empty state uses: "No leads for this contact yet". */
export function emptyTitle(things: 'inquiry' | 'deal' | 'task' | 'company'): string {
  return t('contacts.tab.empty.title', 'No {things} for this {contact} yet', {
    things: lower(entityLabel(things, 'many')),
    contact: lower(entityLabel('contact', 'one')),
  });
}
