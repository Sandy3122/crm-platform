// /contacts/:id: the Contact overview (M1-18b). The pattern for a record's detail screen: useRecord (merged ->
// followed, address moved, tab kept) inside RecordDetail (loading, error, 403, 404, 410, merged note), a header, then
// sections. Fields the API omitted are not drawn (FieldList skips `undefined`); `null` shows "Not recorded".
// A date of birth is a calendar date: formatted with no time zone, so the day never moves.
import { lazy, type ReactNode, Suspense } from 'react';
import { useParams } from 'react-router';
import { RecordBody, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { formatDateOnly } from '@/lib/format';
import { i18n } from '@/lib/i18n';
import { entityLabel } from '@/nav/labels';
import { ageGroupText } from '@/records/age-group';
import { FieldList } from '@/records/display';
import { useLocations } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { ContactRecordHeader } from './actions';
import { AdSharingSkeleton } from './ad-sharing-skeleton';
import { ContactTimeSkeleton } from './contact-time-skeleton';
import { type Contact, useContactRecord } from './shared';

// both sections are drawn together, so they share one chunk (sections.ts) after the page's own
const ContactTime = lazy(() => import('./sections').then((m) => ({ default: m.ContactTime })));
const AdSharing = lazy(() => import('./sections').then((m) => ({ default: m.AdSharing })));

/** "en" -> "English" in the active language; an unknown code is shown as it is. */
function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(i18n.locale || undefined, { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function pointKind(kind: string): string {
  return kind === 'phone' ? t('contacts.point.phone', 'Phone') : t('contacts.point.email', 'E-mail');
}

function Overview({ contact }: { contact: Contact }) {
  const locations = useLocations();
  const dob = contact.date_of_birth;
  const language = contact.preferred_language;
  const customFields = Object.entries(contact.custom_fields ?? {});
  const points = contact.contact_points ?? [];
  return (
    <RecordPage>
      <ContactRecordHeader contact={contact} />
      <RecordBody>
        <RecordSection title={t('contacts.detail.details', 'Details')}>
          <FieldList
            fields={[
              {
                key: 'dob',
                label: t('contacts.detail.dob', 'Date of birth'),
                value:
                  dob === undefined
                    ? undefined
                    : dob === null
                      ? null
                      : formatDateOnly(dob, locations.placeFor(contact.location_id)),
              },
              {
                key: 'age',
                label: t('contacts.detail.age', 'Age group'),
                value: ageGroupText(
                  contact.is_minor,
                  locations.ageOfMajorityFor(contact.location_id),
                  typeof dob === 'string',
                ),
              },
              {
                key: 'language',
                label: t('contacts.detail.language', 'Preferred language'),
                value: language === undefined ? undefined : language === null ? null : languageName(language),
              },
              {
                key: 'location',
                label: t('contacts.detail.location', 'Location'),
                // omitted by the API, or a Location the caller cannot list: no line at all
                value:
                  contact.location_id === undefined
                    ? undefined
                    : contact.location_id === null
                      ? null
                      : locations.nameOf(contact.location_id),
              },
            ]}
          />
        </RecordSection>
        <RecordSection title={t('contacts.detail.points', 'Phones and e-mails')}>
          {points.length === 0 ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('contacts.detail.points.none', 'No phone or e-mail recorded.')}
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-[var(--color-line)]">
              {points.map((point) => (
                <li key={point.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
                    {pointKind(point.kind)}
                  </span>
                  {/* the server's `display`, in the Location's format: never formatted in the browser */}
                  <span
                    className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]"
                    dir="auto"
                  >
                    {point.display}
                  </span>
                  {point.primary ? (
                    <Badge variant="outline">{t('contacts.point.primary', 'Primary')}</Badge>
                  ) : null}
                  {point.shared ? (
                    <Badge variant="warning">{t('contacts.point.shared', 'Shared')}</Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {points.some((p) => p.shared) ? (
            <p className="mt-3 text-[length:var(--text-xs)] text-[var(--color-muted)]">
              {t('contacts.point.shared.note', 'Another {contact} uses this phone or e-mail.', {
                contact: lower(entityLabel('contact', 'one')),
              })}
            </p>
          ) : null}
        </RecordSection>
        <Suspense fallback={<ContactTimeSkeleton />}>
          <ContactTime contactId={contact.id} />
        </Suspense>
        <Suspense fallback={<AdSharingSkeleton />}>
          <AdSharing contactId={contact.id} locationId={contact.location_id ?? null} />
        </Suspense>
        {customFields.length > 0 ? (
          <RecordSection title={t('contacts.detail.custom', 'Other details')}>
            <FieldList
              fields={customFields.map(([key, value]) => ({
                key,
                label: key, // field definitions have no API yet: the key is the only label available
                value: displayValue(value),
              }))}
            />
          </RecordSection>
        ) : null}
      </RecordBody>
    </RecordPage>
  );
}

function displayValue(value: unknown): ReactNode | null {
  if (value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? t('records.yes', 'Yes') : t('records.no', 'No');
  return JSON.stringify(value);
}

export function Component() {
  const { id = '' } = useParams();
  const query = useContactRecord(id);
  return <RecordDetail query={query}>{(contact) => <Overview contact={contact} />}</RecordDetail>;
}
