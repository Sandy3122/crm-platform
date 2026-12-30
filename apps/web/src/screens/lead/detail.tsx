// /leads/:id: the Lead overview (API: Inquiry; M1-18b), copied from screens/activity/detail.tsx: useRecord inside
// RecordDetail (loading, error, 403, 404, 410), a header (contact's name and outcome), then one section. Times are
// in the Lead's Location zone.
// The stage and the lost reason are looked up by id; a refused lookup reads "Unknown stage" / "Unknown reason",
// never an id. The contact link shows the contact's name when one read succeeds, else "Open contact".
// Not shown, on purpose: the assignee (no staff list to name one) and the referrer (the API can list referrers
// but cannot read one by id, so there is no name to show without scanning the list).
import { useParams } from 'react-router';
import { RecordBody, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { closedByLabel, closeReasonLabel } from '@/records/close-reason';
import { useContactName } from '@/records/contact-name';
import { FieldList } from '@/records/display';
import { RowLink } from '@/records/load-more-table';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { returningOf, WebsiteMatchSection } from '@/records/website-match';
import { LeadActions } from './actions';
import { type Lead, LeadHeader, sourceLabel, unknownReason, useLeadRecord, useLostReasons } from './shared';
import { LeadVisit } from './visit';

function Overview({ lead }: { lead: Lead }) {
  const locations = useLocations();
  const stages = useStages();
  const reasons = useLostReasons(Boolean(lead.lost_reason_id));
  const contactName = useContactName(lead.contact_id);
  const zone = locations.placeFor(lead.location_id);
  return (
    <RecordPage>
      <LeadHeader lead={lead} actions={<LeadActions lead={lead} />} />
      <RecordBody>
        <RecordSection title={t('leads.detail.details', 'Details')}>
          <FieldList
            fields={[
              {
                key: 'stage',
                label: t('leads.detail.stage', 'Stage'),
                // not drawn until the stages answer, so "Unknown stage" is never a flash
                value: stages.isLoading ? undefined : (stages.nameOf(lead.stage_id) ?? unknownStage()),
              },
              {
                key: 'reason',
                label: t('leads.detail.lostReason', 'Lost reason'),
                value: lead.lost_reason_id
                  ? reasons.isLoading
                    ? undefined
                    : (reasons.nameOf(lead.lost_reason_id) ?? unknownReason())
                  : undefined,
              },
              {
                key: 'closedBy',
                label: closedByLabel(),
                // null while the lead is open: the line is left out
                value: lead.outcome_reason ? closeReasonLabel(lead.outcome_reason) : undefined,
              },
              {
                key: 'source',
                label: t('leads.detail.source', 'Source'),
                value: sourceLabel(lead.first_touch.source_category),
              },
              {
                key: 'contact',
                label: entityLabel('contact', 'one'),
                value: (
                  <RowLink to={recordPath('contact', lead.contact_id)}>
                    {contactName ??
                      t('leads.detail.openContact', 'Open {contact}', {
                        contact: lower(entityLabel('contact', 'one')),
                      })}
                  </RowLink>
                ),
              },
              {
                key: 'location',
                label: t('leads.detail.location', 'Location'),
                value: locations.nameOf(lead.location_id),
              },
              {
                key: 'created',
                label: t('leads.detail.created', 'Created'),
                value: <span className="tabular-nums">{formatDateTime(lead.created_at, zone)}</span>,
              },
              {
                key: 'activity',
                label: t('leads.detail.lastActivity', 'Last activity'),
                value: <span className="tabular-nums">{formatDateTime(lead.last_activity_at, zone)}</span>,
              },
              {
                key: 'closed',
                label: t('leads.detail.closed', 'Closed'),
                value: lead.closed_at ? (
                  <span className="tabular-nums">{formatDateTime(lead.closed_at, zone)}</span>
                ) : undefined,
              },
            ]}
          />
        </RecordSection>
        <WebsiteMatchSection match={lead.website_match} returning={returningOf(lead)} />
        <LeadVisit id={lead.id} locationId={lead.location_id} />
      </RecordBody>
    </RecordPage>
  );
}

export function Component() {
  const { id = '' } = useParams();
  const query = useLeadRecord(id);
  return <RecordDetail query={query}>{(lead) => <Overview lead={lead} />}</RecordDetail>;
}
