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
 * A lead has no name of its own and the list rows carry ids only, so the heading is the record word. What
 * identifies it (the stage, the contact) is in the details below, where the lookups can fail without an error page.
 */
export function LeadHeader() {
  return <RecordHeader title={entityLabel('inquiry', 'one')} />;
}

/** Frame of the History tab: reads the lead first, then renders `children` once it has loaded. */
export function LeadTab({ children }: { children: (lead: Lead) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useLeadRecord(id);
  return (
    <RecordDetail query={query}>
      {(lead) => (
        <RecordPage>
          <LeadHeader />
          {children(lead)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}

export const unknownStage = (): string => t('leads.stage.unknown', 'Unknown stage');
export const unknownReason = (): string => t('leads.lostReason.unknown', 'Unknown reason');

const NO_STAGES: components['schemas']['InquiryStage'][] = [];

/**
 * Every stage (retired ones included): the stage filter's options and the names of the stage ids a row carries.
 * The SAME query as useInquiryStages in records/lookups.ts (same key and function, so one request and one cache
 * entry); that hook returns only name lookups that change on every render, and the filter needs the list. Kit
 * gap: exporting the list from there would remove this copy.
 * Not retried (see `retry`), so a refusal or a failure settles at once. If the call fails, `stages` is empty (the filter is not offered) and `nameOf` returns undefined (the row
 * says "Unknown stage"). `isLoading` is true only while the first answer is awaited.
 */
export function useStages() {
  const query = useQuery({
    queryKey: ['inquiry-stages'],
    retry: false, // the list and the history wait for this call: a failing one must settle at once, not after retries
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/inquiry-stages')).then((r) => r.data),
  });
  const stages = query.data ?? NO_STAGES;
  const nameOf = useMemo(() => {
    const byId = new Map(stages.map((s) => [s.id, s.label]));
    return (stageId: string | null | undefined): string | undefined =>
      stageId ? byId.get(stageId) : undefined;
  }, [stages]);
  return { stages, nameOf, isLoading: query.isPending };
}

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
