// Dev-only demo of the shared record-screen kit (M1-18a). It mounts RecordList and RecordDetail against the real
// contacts endpoints so every designed state can be exercised and screenshotted (tests/record-states.spec.ts
// answers the API with synthetic data). The real record screens (src/screens) now exist; a merged record here is sent to the real `/contacts/:id`. Not part of the production build:
// the routes exist only when import.meta.env.DEV is true (router.tsx).
import { Link, useParams } from 'react-router';
import { api } from '@/api/client';
import { RecordHeader, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { EmptyState, EmptyStateDescription, EmptyStateTitle } from '@/components/ui/empty-state';
import { useCursorList, useRecord } from '@/records/hooks';
import { RecordDetail, RecordList } from '@/records/record-states';

function DemoDetail({ id }: { id: string }) {
  const query = useRecord({
    apiResource: 'contacts',
    entity: 'contact',
    id,
    fetcher: (contactId) => api().GET('/v1/contacts/{id}', { params: { path: { id: contactId } } }),
  });
  return (
    <RecordDetail query={query}>
      {(contact) => (
        <RecordPage>
          <RecordHeader title={contact.name} subtitle={`Version ${contact.version}`} />
          <RecordSection title="Contact points">
            <ul className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {contact.contact_points.map((point) => (
                <li key={point.id}>{point.display}</li>
              ))}
            </ul>
          </RecordSection>
        </RecordPage>
      )}
    </RecordDetail>
  );
}

function DemoList() {
  const list = useCursorList({
    key: ['contacts', 'list'],
    fetcher: (cursor) => api().GET('/v1/contacts', { params: { query: cursor ? { cursor } : {} } }),
  });
  return (
    <RecordList
      query={list}
      isEmpty={list.rows.length === 0}
      empty={
        <EmptyState>
          <EmptyStateTitle>No contacts yet</EmptyStateTitle>
          <EmptyStateDescription>Contacts you add or import will appear here.</EmptyStateDescription>
        </EmptyState>
      }
    >
      <RecordPage>
        <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">Contacts</h1>
        <ul className="flex flex-col gap-1">
          {list.rows.map((contact) => (
            <li key={contact.id}>
              <Link
                to={`/_mock/records/contacts/${contact.id}`}
                className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline"
              >
                {contact.name}
              </Link>
            </li>
          ))}
        </ul>
      </RecordPage>
    </RecordList>
  );
}

export function Component() {
  const { id } = useParams();
  return id ? <DemoDetail id={id} /> : <DemoList />;
}
