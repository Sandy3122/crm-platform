// /deals/:id/parties: the Contacts and Companies on a Deal. The API's row is `{ contact_id | company_id, role,
// visibility }`: there is NO name, so a row cannot say who the party is. It shows the role as words with the record
// word (Contact or Company) under it (role first, like a Company's Contacts), and links to that record's own screen. API gap: when the row carries a display
// name, show it as `primary`. No per-row read (it would be up to a page of requests). `visibility` is a rule about
// what the party may see, not something to show here. The list is not paged. Read-only: adding and removing
// parties is M1-18c.
import { Users } from 'lucide-react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { codeLabel } from '@/lib/code-label';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { lower, t } from '@/records/t';
import { DealTab } from './shared';

type Party = components['schemas']['DealParty'];

/** Where a party's own screen is; a row with neither id has no target and is not listed. */
function partyPath(party: Party): string | undefined {
  if (party.contact_id) return recordPath('contact', party.contact_id);
  if (party.company_id) return recordPath('company', party.company_id);
  return undefined;
}

function PartiesOfDeal({ dealId }: { dealId: string }) {
  const list = useCursorList<Party>({
    key: ['deals', dealId, 'parties'],
    // the list is not paged: no cursor is sent
    fetcher: () => api().GET('/v1/deals/{id}/parties', { params: { path: { id: dealId } } }),
  });
  const rows = list.rows.filter((p) => partyPath(p) !== undefined);
  const deal = lower(entityLabel('deal', 'one'));
  return (
    <RelatedList
      title={t('deals.parties.title', 'Parties')}
      list={{ ...list, rows }}
      rowKey={(p) => p.id}
      to={(p) => partyPath(p) ?? ''}
      primary={(p) => codeLabel(p.role)}
      secondary={(p) => (p.contact_id ? entityLabel('contact', 'one') : entityLabel('company', 'one'))}
      paged={false}
      empty={
        <EmptyPlace
          icon={Users}
          iconName="Users"
          title={t('deals.parties.empty.title', 'No parties on this {deal} yet', { deal })}
          description={t(
            'deals.parties.empty.description',
            '{contacts} and {companies} involved in this {deal} appear here with their roles.',
            {
              contacts: entityLabel('contact', 'many'),
              companies: lower(entityLabel('company', 'many')),
              deal,
            },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <DealTab>{(deal) => <PartiesOfDeal dealId={deal.id} />}</DealTab>;
}
