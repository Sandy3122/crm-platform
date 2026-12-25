// What the campaign report reads (M16-09, web part). Query keys hold ids and the two month dates only. The groupings are
// the choice fields a business gave a URL value a meaning for; the report is read live under a 10 second limit, one at a
// time per person, so a busy answer (429 or 503) is tried once more by itself.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { type CampaignGroup, type CampaignRowView, type Counts, isBusy } from './campaigns-rules';
import type { MonthRange } from './range';

type S = components['schemas'];

export interface CampaignReportView {
  dataAsOf: string;
  omitted: boolean;
  qualifiedMarked: boolean;
  total: Counts;
  rows: CampaignRowView[];
}

const counts = (c: S['CampaignReportCounts']): Counts => ({
  leads: c.leads,
  qualified: c.qualified,
  booked: c.booked,
  visited: c.visited,
  customers: c.customers,
});

const pick = (r: S['CampaignReportRow']): CampaignRowView => ({
  kind: r.kind,
  optionId: r.option_id,
  label: r.label,
  retired: r.retired,
  ...counts(r),
});

export function useCampaignGroups() {
  return useQuery<CampaignGroup[]>({
    queryKey: ['reports', 'campaign-groups'],
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/reports/campaigns/groups'))).data.map((g) => ({
        field_id: g.field_id,
        label: g.label,
      })),
  });
}

export function useCampaignReport(range: MonthRange, fieldId: string | null, locationId: string | null) {
  return useQuery<CampaignReportView>({
    queryKey: ['reports', 'campaigns', fieldId, range.from, range.to, locationId],
    enabled: fieldId !== null,
    retry: (count, error) => count < 1 && error instanceof ApiError && isBusy(error.status),
    retryDelay: 3000,
    queryFn: async () => {
      const body = await unwrap(
        await api().GET('/v1/reports/campaigns', {
          params: {
            query: {
              field_id: fieldId ?? '',
              from: range.from,
              to: range.to,
              ...(locationId ? { location_id: locationId } : {}),
            },
          },
        }),
      );
      return {
        dataAsOf: body.data_as_of,
        omitted: body.omitted,
        qualifiedMarked: body.qualified_marked,
        total: counts(body.total),
        rows: body.data.map(pick),
      };
    },
  });
}
