// Pieces shared by the Lead screens (API name: inquiry; UI word via entityLabel('inquiry')). Same folder
// conventions as screens/contact/shared.tsx. Message ids: `leads.<screen>.<part>`.
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { useParams } from 'react-router';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordHeader, RecordPage } from '@/components/patterns/record-page';
import { codeLabel } from '@/lib/code-label';
import { entityLabel } from '@/nav/labels';
import { useContactName } from '@/records/contact-name';
import { statusVariant } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { useRecord } from '@/records/hooks';
import { RecordDetail } from '@/records/record-states';
import { t } from '@/records/t';

export type Lead = components['schemas']['Inquiry'];
export type StageChange = components['schemas']['InquiryStageChange'];

/**
 * The lead in the address (`:id`), read through useRecord. The API never answers 301 for an Inquiry (only
 * Contacts can be merged), so the merge branch of useRecord never fires here.
 */
export function useLeadRecord(id: string) {
  return useRecord<Lead>({
    apiResource: 'inquiries',
    entity: 'inquiry',
    id,
    fetcher: (leadId) => api().GET('/v1/inquiries/{id}', { params: { path: { id: leadId } } }),
  });
}

/**
 * A lead has no name of its own, so the heading says whose it is: the record word and the contact's name
 * ("Lead · Test Contact One"), with the outcome as a badge beside it (the details below do not repeat it). The name
 * is page content only (never the document title or the address). While the name loads, or if the contact read is
 * refused, the heading is the record word alone. The stage is in the details, where a refused stages lookup can
 * say "Unknown stage" without a header flashing it.
 */
export function LeadHeader({ lead }: { lead: Lead }) {
  const name = useContactName(lead.contact_id);
  const word = entityLabel('inquiry', 'one');
  return (
    <RecordHeader
      title={name ? t('leads.header.title', '{lead} · {name}', { lead: word, name }) : word}
      status={{ label: outcomeWord(lead.outcome), variant: statusVariant(lead.outcome) }}
    />
  );
}

/** Frame of the History tab: reads the lead first, then renders `children` once it has loaded. */
export function LeadTab({ children }: { children: (lead: Lead) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useLeadRecord(id);
  return (
    <RecordDetail query={query}>
      {(lead) => (
        <RecordPage>
          <LeadHeader lead={lead} />
          {children(lead)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}

export const unknownReason = (): string => t('leads.lostReason.unknown', 'Unknown reason');

/**
 * GET /v1/inquiry-lost-reasons, only when `enabled` (a lead or a move that has a lost reason), so a screen with
 * none never makes the call. Needs `inquiries.view`; if it is refused or fails, `nameOf` returns undefined and the
 * screen says "Unknown reason". No retry: a refusal is final. Key `['inquiry-lost-reasons']`, in memory only.
 */
export function useLostReasons(enabled: boolean) {
  const query = useQuery({
    queryKey: ['inquiry-lost-reasons'],
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/inquiry-lost-reasons')).then((r) => r.data),
  });
  const byId = useMemo(() => new Map((query.data ?? []).map((r) => [r.id, r.label])), [query.data]);
  return {
    /** true only while the call is in flight */
    isLoading: enabled && query.isPending,
    nameOf: (reasonId: string | null | undefined): string | undefined =>
      reasonId ? byId.get(reasonId) : undefined,
  };
}

/** The source categories the API can send (enum of the Inquiry's first touch), in the words a person uses. */
export function sourceLabel(category: string): string {
  switch (category) {
    case 'meta_ads':
      return t('leads.source.meta_ads', 'Meta Ads');
    case 'whatsapp_ad':
      return t('leads.source.whatsapp_ad', 'WhatsApp ad');
    case 'google_ads':
      return t('leads.source.google_ads', 'Google Ads');
    case 'website':
      return t('leads.source.website', 'Website');
    case 'referral':
      return t('leads.source.referral', 'Referral');
    case 'walk_in':
      return t('leads.source.walk_in', 'Walk-in');
    case 'phone':
      return t('leads.source.phone', 'Phone');
    case 'organic_social':
      return t('leads.source.organic_social', 'Organic social');
    case 'other':
      return t('leads.source.other', 'Other');
    case 'unknown':
      return t('leads.source.unknown', 'Unknown');
    default:
      return codeLabel(category); // a category added to the API later still reads as words
  }
}
