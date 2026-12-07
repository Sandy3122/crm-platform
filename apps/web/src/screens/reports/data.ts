// Reads of the Reports screen: the funnel, the funnel by source, the Inquiries behind one funnel cell, and (M7-14)
// outcomes, the referral report, the queues and workflow runs. Query keys
// hold the two month dates and ids only. Rows are cut down to the known fields on the way in (rows.ts), so a
// `revenue` key in an answer never reaches a component.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import { useCursorList } from '@/records/hooks';
import type { MonthRange } from './range';
import { type FunnelRowView, pickFunnelRow, pickSourceRow, type SourceRowView, type Step } from './rows';
import {
  type AttributionRowView,
  type LostRowView,
  mergeLostRows,
  mergeOriginRows,
  type OriginRowView,
  pickAttributionRow,
  pickLostRow,
  pickOriginRow,
} from './rows-ads';
import {
  type AdjustmentView,
  isKnownQueue,
  type KnownQueue,
  type OutcomeRowView,
  orderQueues,
  pickAdjustment,
  pickOutcomeRow,
  pickQueue,
  pickReferralRow,
  pickWorkflowRow,
  type ReferralRowView,
  type WorkflowRowView,
} from './rows-more';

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

export function useOutcomeReport(range: MonthRange) {
  return useQuery<ReportData<OutcomeRowView>>({
    queryKey: ['reports', 'outcomes', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/outcomes', { params: { query: range } }));
      return { dataAsOf: body.data_as_of, rows: body.data.map((r) => pickOutcomeRow(r)) };
    },
  });
}

export interface ReferralData {
  month: string;
  closed: boolean;
  dataAsOf: string | null;
  rows: ReferralRowView[];
  adjustments: AdjustmentView[];
}

export function useReferralReport(month: string) {
  return useQuery<ReferralData>({
    queryKey: ['reports', 'referrals', month],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/referrals', { params: { query: { month } } }));
      return {
        month: body.month,
        closed: body.closed === true,
        dataAsOf: body.data_as_of,
        rows: body.data.map((r) => pickReferralRow(r)),
        adjustments: (body.adjustments ?? []).flatMap((a) => pickAdjustment(a) ?? []),
      };
    },
  });
}

export interface QueuesData {
  /** the moment of the read */
  dataAsOf: string;
  queues: KnownQueue[];
}

export function useQueuesReport() {
  return useQuery<QueuesData>({
    queryKey: ['reports', 'queues'],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/queues'));
      return {
        dataAsOf: body.data_as_of,
        queues: orderQueues(body.data.map((r) => pickQueue(r))).filter(isKnownQueue),
      };
    },
  });
}

export interface WorkflowData {
  dataAsOf: string;
  truncated: boolean;
  retainedFrom: string;
  rows: WorkflowRowView[];
}

export function useWorkflowReport(range: MonthRange) {
  return useQuery<WorkflowData>({
    queryKey: ['reports', 'workflows', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/workflows', { params: { query: range } }));
      return {
        dataAsOf: body.data_as_of,
        truncated: body.truncated === true,
        retainedFrom: body.retained_from,
        rows: body.data.map((r) => pickWorkflowRow(r)),
      };
    },
  });
}

/* ---- M7-18: where leads came from (ads), lost leads, what was done and who started it ---- */

/** The ads report: rows plus whether Meta could be asked for the ad names this time. */
export type AttributionReportData = ReportData<AttributionRowView> & { adNamesUnavailable: boolean };

export function useAttributionReport(range: MonthRange) {
  return useQuery<AttributionReportData>({
    queryKey: ['reports', 'attribution', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/attribution', { params: { query: range } }));
      return {
        dataAsOf: body.data_as_of,
        rows: body.data.map((r) => pickAttributionRow(r)),
        adNamesUnavailable: body.ad_names_unavailable === true,
      };
    },
  });
}

export function useLostReasonsReport(range: MonthRange) {
  return useQuery<ReportData<LostRowView>>({
    queryKey: ['reports', 'lost-reasons', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(await api().GET('/v1/reports/lost-reasons', { params: { query: range } }));
      return { dataAsOf: body.data_as_of, rows: mergeLostRows(body.data.map((r) => pickLostRow(r))) };
    },
  });
}

export function useActivityByOriginReport(range: MonthRange) {
  return useQuery<ReportData<OriginRowView>>({
    queryKey: ['reports', 'activity-by-origin', range.from, range.to],
    queryFn: async () => {
      const body = await unwrap(
        await api().GET('/v1/reports/activity-by-origin', { params: { query: range } }),
      );
      return { dataAsOf: body.data_as_of, rows: mergeOriginRows(body.data.map((r) => pickOriginRow(r))) };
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
