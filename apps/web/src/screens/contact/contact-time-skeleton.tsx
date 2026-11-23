// The small placeholder of the Contact's contact-time section while its lazy chunk and its read load. It lives apart
// from the section so the entry of the Contact screen holds a few lines, not the section itself.
import { RecordSection } from '@/components/patterns/record-page';
import { Skeleton } from '@/components/ui/skeleton';
import { t } from '@/records/t';

export function ContactTimeSkeleton() {
  return (
    <RecordSection title={t('contacts.detail.contactTime', 'When to message')} data-section="contact-time">
      <div role="status" aria-busy="true" data-state="loading">
        <span className="sr-only">{t('states.loading', 'Loading')}</span>
        <Skeleton className="h-9 w-56" />
      </div>
    </RecordSection>
  );
}
