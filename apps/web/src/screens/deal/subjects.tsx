// /deals/:id/subjects: the records of other areas a Deal is about ("Linked records"). A row is a type code, an id
// and a role code; the core never reads the record behind it and none of the five record types has a screen for
// it, so a row is NOT a link: it shows the type and the role as words, never the id. The list is not paged.
// Read-only: linking and unlinking is M1-18c.
import { Link2 } from 'lucide-react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordSection } from '@/components/patterns/record-page';
import { codeLabel } from '@/lib/code-label';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { DealTab } from './shared';

type SubjectLink = components['schemas']['DealSubjectLink'];

function SubjectsOfDeal({ dealId }: { dealId: string }) {
  const list = useCursorList<SubjectLink>({
    key: ['deals', dealId, 'subjects'],
    // the list is not paged: no cursor is sent
    fetcher: () => api().GET('/v1/deals/{id}/subjects', { params: { path: { id: dealId } } }),
  });
  const deal = lower(entityLabel('deal', 'one'));
  return (
    <RecordSection title={t('deals.subjects.title', 'Linked records')}>
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Link2}
            iconName="Link2"
            title={t('deals.subjects.empty.title', 'No linked records on this {deal} yet', { deal })}
            description={t(
              'deals.subjects.empty.description',
              'Other records that this {deal} covers appear here.',
              { deal },
            )}
          />
        }
      >
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {list.rows.map((link) => (
            <li key={link.id} className="flex flex-col gap-0.5 px-2 py-3">
              <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {codeLabel(link.subject_type)}
              </span>
              <span className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
                {codeLabel(link.role)}
              </span>
            </li>
          ))}
        </ul>
      </RecordList>
    </RecordSection>
  );
}

export function Component() {
  return <DealTab>{(deal) => <SubjectsOfDeal dealId={deal.id} />}</DealTab>;
}
