// /activities/:id: the Activity overview (M1-18b), copied from screens/contact/detail.tsx: useRecord inside
// RecordDetail (loading, error, 403, 404, 410), a header, then one section. No assignee is shown (there is no
// staff list to name one). Times are in the Activity's Location zone (tenant-wide: the lookup's fallback zone).
// The contact link shows the contact's name when one read succeeds, else "Open contact", never an id.
import { useParams } from 'react-router';
import { RecordBody, RecordHeader, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { activityTitle, noticeAdvice, typeLabel } from '@/records/activity-title';
import { useContactName } from '@/records/contact-name';
import { FieldList, StatusBadge } from '@/records/display';
import { RowLink } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { useActivityActions } from './actions';
import { type Activity, tenantWide, useActivityRecord } from './shared';

function Overview({ activity }: { activity: Activity }) {
  const locations = useLocations();
  const zone = locations.placeFor(activity.location_id);
  const contactName = useContactName(activity.contact_id);
  const { actions, banner } = useActivityActions(activity);
  return (
    <RecordPage>
      <RecordHeader title={activityTitle(activity)} actions={actions} />
      {banner}
      <RecordBody>
        <RecordSection title={t('activities.detail.details', 'Details')}>
          <FieldList
            fields={[
              { key: 'type', label: t('activities.detail.type', 'Type'), value: typeLabel(activity) },
              // a notice of the platform: the second sentence lives here, so the title stays short (it only names the code)
              ...(noticeAdvice(activity.title, activity.type_code)
                ? [
                    {
                      key: 'advice',
                      label: t('activities.detail.advice', 'What to do'),
                      value: noticeAdvice(activity.title, activity.type_code),
                    },
                  ]
                : []),
              {
                key: 'state',
                label: t('activities.detail.state', 'State'),
                value: <StatusBadge status={activity.state} />,
              },
              {
                key: 'due',
                label: t('activities.detail.due', 'Due'),
                value: activity.due_at ? (
                  <span className="tabular-nums">{formatDateTime(activity.due_at, zone)}</span>
                ) : (
                  t('activities.due.none', 'No due date')
                ),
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
                  <RowLink to={recordPath('contact', activity.contact_id)}>
                    {contactName ??
                      t('activities.detail.openContact', 'Open {contact}', {
                        contact: lower(entityLabel('contact', 'one')),
                      })}
                  </RowLink>
                ) : undefined,
              },
              {
                key: 'lead',
                label: entityLabel('inquiry', 'one'),
                value: activity.inquiry_id ? (
                  <RowLink to={recordPath('inquiry', activity.inquiry_id)}>
                    {t('activities.detail.openLead', 'Open {lead}', {
                      lead: lower(entityLabel('inquiry', 'one')),
                    })}
                  </RowLink>
                ) : undefined,
              },
              {
                key: 'created',
                label: t('activities.detail.created', 'Created'),
                value: <span className="tabular-nums">{formatDateTime(activity.created_at, zone)}</span>,
              },
              {
                key: 'updated',
                label: t('activities.detail.updated', 'Last updated'),
                value: <span className="tabular-nums">{formatDateTime(activity.updated_at, zone)}</span>,
              },
              {
                // what happened to it: drawn only when it did (null = never, so the line is left out)
                key: 'done',
                label: t('activities.detail.done', 'Completed'),
                value: activity.done_at ? (
                  <span className="tabular-nums">{formatDateTime(activity.done_at, zone)}</span>
                ) : undefined,
              },
              {
                key: 'note',
                label: t('activities.detail.note', 'Completion note'),
                value: activity.completion_note ? activity.completion_note : undefined,
              },
              {
                key: 'cancelled',
                label: t('activities.detail.cancelled', 'Cancelled'),
                value: activity.cancelled_at ? (
                  <span className="tabular-nums">{formatDateTime(activity.cancelled_at, zone)}</span>
                ) : undefined,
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
