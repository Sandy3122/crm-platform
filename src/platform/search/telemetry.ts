// Search telemetry (M8-08; PADR-053, 059 A): per query kind the latency, the timeouts and the size of the result, as a
// range. Labels come from the fixed lists below and nothing else: never a word, a name, a number or any text the
// caller typed (A7, A11). A value outside a list is dropped to `other`, so a mistake can never put search text in a
// metric even when it happens to look like a short code.
import type { Clock } from '../clock/index.ts';
import type { MetricsRegistry } from '../log/index.ts';

// `held` is its own kind (M8-12 review, low): the held-records search is the one path that reaches held
// Contacts, and a slow or timing-out held search must be visible without being mixed into ordinary name
// searches. It is a fixed code like the others, so no caller's text can reach a label through it.
export const SEARCH_QUERY_KINDS = ['name', 'phone', 'ref', 'text', 'filter', 'suggest', 'held'] as const;
export type SearchQueryKind = (typeof SEARCH_QUERY_KINDS)[number];

/** Result-count ranges: 0, 1-9, 10-49, 50 (a full page; there are no totals). */
export const RESULT_RANGES = ['0', '1-9', '10-49', '50'] as const;
export type ResultRange = (typeof RESULT_RANGES)[number];

export const SEARCH_OUTCOMES = ['ok', 'timeout', 'error'] as const;
export type SearchOutcome = (typeof SEARCH_OUTCOMES)[number];

const LATENCY_BOUNDS_MS = [10, 50, 100, 300, 1_000, 5_000] as const;

/** The only way a label value is chosen: a member of its list, or `other`. */
export function allowedLabel(list: readonly string[], value: string): string {
  return list.includes(value) ? value : 'other';
}

export function resultRange(count: number): ResultRange {
  if (count <= 0) return '0';
  if (count < 10) return '1-9';
  if (count < 50) return '10-49';
  return '50';
}

export interface SearchTelemetry {
  /** One finished query: its kind, how long it took, how many candidates it returned. */
  done(kind: SearchQueryKind, ms: number, count: number): void;
  /** One query that failed: `timeout` for the statement timeout, `error` otherwise. */
  failed(kind: SearchQueryKind, ms: number, outcome: 'timeout' | 'error'): void;
  /** One page that stopped at the batch cap before the candidates ran out (its cursor is null): a count per kind. */
  capped(kind: SearchQueryKind): void;
  /** the platform clock the latency is read with */
  readonly clock: Clock;
}

/** Defines the search metrics once on the registry (a name may be defined only once); share the result. */
export function searchTelemetry(metrics: MetricsRegistry, clock: Clock): SearchTelemetry {
  const latency = metrics.histogram('search_latency_ms', LATENCY_BOUNDS_MS, ['kind', 'outcome']);
  const timeouts = metrics.counter('search_timeout_total', ['kind']);
  const capped = metrics.counter('search_page_cap_total', ['kind']);
  const results = metrics.counter('search_results_total', ['kind', 'result']);
  const kindOf = (k: string) => allowedLabel(SEARCH_QUERY_KINDS, k);
  return {
    clock,
    done(kind, ms, count) {
      latency.observe(Math.max(0, ms), { kind: kindOf(kind), outcome: 'ok' });
      results.inc({ kind: kindOf(kind), result: allowedLabel(RESULT_RANGES, resultRange(count)) });
    },
    failed(kind, ms, outcome) {
      const o = allowedLabel(SEARCH_OUTCOMES, outcome);
      latency.observe(Math.max(0, ms), { kind: kindOf(kind), outcome: o });
      if (o === 'timeout') timeouts.inc({ kind: kindOf(kind) });
    },
    capped(kind) {
      capped.inc({ kind: kindOf(kind) });
    },
  };
}
