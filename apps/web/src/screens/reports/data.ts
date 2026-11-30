// Reads of the Reports screen: the funnel, the funnel by source and the Inquiries behind one funnel cell. Query keys
// hold the two month dates and ids only. Rows are cut down to the known fields on the way in (rows.ts), so a
// `revenue` key in an answer never reaches a component.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import { useCursorList } from '@/records/hooks';
import type { MonthRange } from './range';
import { type FunnelRowView, pickFunnelRow, pickSourceRow, type SourceRowView, type Step } from './rows';

export interface ReportData<T> {
  /** the oldest recompute shown; null when nothing is computed yet */
  dataAsOf: string | null;
  rows: T[];
}

export function useFunnelReport(range: MonthRange) {
  return useQuery<ReportData<FunnelRowView>>({
    queryKey: ['reports', 'funnel', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/funnel', { params: { query: range } }));
      return { dataAsOf: body.data_as_of, rows: body.data.map((r) => pickFunnelRow(r)) };
    },
  });
}

export function useSourceReport(range: MonthRange) {
  return useQuery<ReportData<SourceRowView>>({
    queryKey: ['reports', 'funnel-by-source', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(
        await api().GET('/v1/reports/funnel-by-source', { params: { query: range } }),
      );
      return { dataAsOf: body.data_as_of, rows: body.data.map((r) => pickSourceRow(r)) };
    },
  });
}

export interface CellRef {
  locationId: string;
  period: string;
  step: Step;
}

/** The Inquiries of one cell, in pages. The answer is the normal Inquiry list (the same record rules apply). */
export function useCellInquiries(cell: CellRef) {
  return useCursorList({
    key: ['reports', 'cell', cell.locationId, cell.period, cell.step],
    fetcher: (cursor) =>
      api().GET('/v1/reports/funnel/cells', {
        params: {
          query: {
            location_id: cell.locationId,
            period: cell.period,
            step: cell.step,
            limit: 20,
            ...(cursor ? { cursor } : {}),
          },
        },
      }),
  });
}
