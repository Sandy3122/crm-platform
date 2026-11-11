// /deals/:id: the Deal overview (M1-18b), copied from screens/activity/detail.tsx: useRecord inside RecordDetail
// (loading, error, 403, 404), a header, then one section. Times are in the Deal's Location zone. The amount is
// left out entirely when the API omitted it (a caller who may not read revenue). The lost reason is a free code
// on the deal, shown as words. The contact link shows the contact's name when one read succeeds, else "Open
// contact". No assignee is shown (there is no staff list to name one).
import { useParams } from 'react-router';
import { RecordBody, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { codeLabel } from '@/lib/code-label';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useContactName } from '@/records/contact-name';
import { FieldList, StatusBadge } from '@/records/display';
import { RowLink } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { amountOf, type Deal, DealHeader, useDealRecord } from './shared';

function Overview({ deal }: { deal: Deal }) {
  const locations = useLocations();
  const contactName = useContactName(deal.primary_contact_id);
  const zone = locations.zoneFor(deal.location_id);
  const amount = amountOf(deal);
  const contact = lower(entityLabel('contact', 'one'));
  const lead = lower(entityLabel('inquiry', 'one'));
  return (
    <RecordPage>
      <DealHeader />
      <RecordBody>
        <RecordSection title={t('deals.detail.details', 'Details')}>
          <FieldList
            fields={[
              {
                key: 'amount',
                label: t('deals.detail.amount', 'Amount'),
                value: amount === undefined ? undefined : <span className="tabular-nums">{amount}</span>,
              },
              {
                key: 'outcome',
                label: t('deals.detail.outcome', 'Outcome'),
                value: <StatusBadge status={deal.outcome} />,
              },
              {
                key: 'reason',
                label: t('deals.detail.lostReason', 'Lost reason'),
                value: deal.lost_reason ? codeLabel(deal.lost_reason) : undefined,
              },
              {
                key: 'contact',
                label: t('deals.detail.contact', 'Main {contact}', { contact }),
                value: (
                  <RowLink to={recordPath('contact', deal.primary_contact_id)}>
                    {contactName ?? t('deals.detail.openContact', 'Open {contact}', { contact })}
                  </RowLink>
                ),
              },
              {
                key: 'lead',
                label: entityLabel('inquiry', 'one'),
                value: deal.inquiry_id ? (
                  <RowLink to={recordPath('inquiry', deal.inquiry_id)}>
                    {t('deals.detail.openLead', 'Open {lead}', { lead })}
                  </RowLink>
                ) : undefined,
              },
              {
                key: 'location',
                label: t('deals.detail.location', 'Location'),
                value: locations.nameOf(deal.location_id),
              },
              {
                key: 'created',
                label: t('deals.detail.created', 'Created'),
                value: <span className="tabular-nums">{formatDateTime(deal.created_at, zone)}</span>,
              },
              {
                key: 'updated',
                label: t('deals.detail.updated', 'Last updated'),
                value: <span className="tabular-nums">{formatDateTime(deal.updated_at, zone)}</span>,
              },
              {
                key: 'closed',
                label: t('deals.detail.closed', 'Closed'),
                value: deal.closed_at ? (
                  <span className="tabular-nums">{formatDateTime(deal.closed_at, zone)}</span>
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
  const query = useDealRecord(id);
  return <RecordDetail query={query}>{(deal) => <Overview deal={deal} />}</RecordDetail>;
}
