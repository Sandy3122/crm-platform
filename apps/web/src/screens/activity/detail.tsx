// /activities/:id: the Activity overview (M1-18b), copied from screens/contact/detail.tsx: useRecord inside
// RecordDetail (loading, error, 403, 404, 410), a header, then one section. No assignee is shown (there is no
// staff list to name one). Times are in the Activity's Location zone (tenant-wide: the lookup's fallback zone).
// The contact link shows the contact's name when one read succeeds, else "Open contact", never an id.
import { Link, useParams } from 'react-router';
import { RecordBody, RecordHeader, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useContactName } from '@/records/contact-name';
import { FieldList, StatusBadge } from '@/records/display';
import { useLocations } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { type Activity, activityTitle, tenantWide, typeLabel, useActivityRecord } from './shared';

const linkClass =
  'rounded-[var(--radius-control)] font-medium text-[var(--color-accent)] underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

function Overview({ activity }: { activity: Activity }) {
  const locations = useLocations();
  const zone = locations.zoneFor(activity.location_id);
  const contactName = useContactName(activity.contact_id);
  return (
    <RecordPage>
      <RecordHeader title={activityTitle(activity)} />
      <RecordBody>
        <RecordSection title={t('activities.detail.details', 'Details')}>
          <FieldList
            fields={[
              { key: 'type', label: t('activities.detail.type', 'Type'), value: typeLabel(activity) },
              {
                key: 'state',
                label: t('activities.detail.state', 'State'),
                value: <StatusBadge status={activity.state} />,
              },
              {
                key: 'due',
                label: t('activities.detail.due', 'Due'),
                value: activity.due_at
                  ? formatDateTime(activity.due_at, zone)
                  : t('activities.due.none', 'No due date'),
              },
              {
                key: 'location',
                label: t('activities.detail.location', 'Location'),
                value: activity.location_id ? locations.nameOf(activity.location_id) : tenantWide(),
              },
              {
                key: 'contact',
                label: entityLabel('contact', 'one'),
                value: activity.contact_id ? (
                  <Link to={recordPath('contact', activity.contact_id)} className={linkClass}>
                    {contactName ??
                      t('activities.detail.openContact', 'Open {contact}', {
                        contact: lower(entityLabel('contact', 'one')),
                      })}
                  </Link>
                ) : undefined,
              },
              {
                key: 'lead',
                label: entityLabel('inquiry', 'one'),
                value: activity.inquiry_id ? (
                  <Link to={recordPath('inquiry', activity.inquiry_id)} className={linkClass}>
                    {t('activities.detail.openLead', 'Open {lead}', {
                      lead: lower(entityLabel('inquiry', 'one')),
                    })}
                  </Link>
                ) : undefined,
              },
              {
                key: 'created',
                label: t('activities.detail.created', 'Created'),
                value: formatDateTime(activity.created_at, zone),
              },
              {
                key: 'updated',
                label: t('activities.detail.updated', 'Last updated'),
                value: formatDateTime(activity.updated_at, zone),
              },
            ]}
          />
        </RecordSection>
      </RecordBody>
    </RecordPage>
  );
}

export function Component() {
  const { id = '' } = useParams();
  const query = useActivityRecord(id);
  return <RecordDetail query={query}>{(activity) => <Overview activity={activity} />}</RecordDetail>;
}
