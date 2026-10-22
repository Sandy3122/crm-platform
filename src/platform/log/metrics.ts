// Metric helper: counters and histograms whose label names come from an allow-list and whose label
// values are short codes (PADR-059 A). Export to a vendor is a later decision; `snapshot()` is the seam.
import { CODE_VALUE, METRIC_LABELS, type MetricLabelName } from './fields.ts';

export type Labels = Partial<Record<MetricLabelName, string>>;

function assertLabelNames(metric: string, names: readonly string[]): void {
  for (const n of names)
    if (!(METRIC_LABELS as readonly string[]).includes(n))
      throw new Error(`metric ${metric}: label "${n}" is not allowed`);
}

function seriesKey(labelNames: readonly string[], labels: Labels): string {
  return labelNames
    .map((n) => {
      const v = (labels as Record<string, string | undefined>)[n];
      return `${n}=${v !== undefined && CODE_VALUE.test(v) ? v : 'invalid'}`;
    })
    .join(',');
}

export interface Counter {
  inc(labels?: Labels, by?: number): void;
}
export interface Histogram {
  observe(value: number, labels?: Labels): void;
}
export interface Gauge {
  set(value: number, labels?: Labels): void;
}

export interface MetricSnapshot {
  name: string;
  type: 'counter' | 'histogram' | 'gauge';
  series: {
    labels: string;
    value?: number;
    count?: number;
    sum?: number;
    buckets?: Record<string, number>;
  }[];
}

export class MetricsRegistry {
  readonly #metrics = new Map<string, MetricSnapshot & { labelNames: readonly string[] }>();

  #define(name: string, type: MetricSnapshot['type'], labelNames: readonly MetricLabelName[]) {
    assertLabelNames(name, labelNames);
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`metric name "${name}" must be lower_snake`);
    if (this.#metrics.has(name)) throw new Error(`metric ${name} defined twice`);
    const m = { name, type, series: [], labelNames };
    this.#metrics.set(name, m);
    return m;
  }

  #series(m: { series: MetricSnapshot['series']; labelNames: readonly string[] }, labels: Labels) {
    const key = seriesKey(m.labelNames, labels);
    let s = m.series.find((x) => x.labels === key);
    if (!s) {
      s = { labels: key };
      m.series.push(s);
    }
    return s;
  }

  counter(name: string, labelNames: readonly MetricLabelName[] = []): Counter {
    const m = this.#define(name, 'counter', labelNames);
    return {
      inc: (labels = {}, by = 1) => {
        const s = this.#series(m, labels);
        s.value = (s.value ?? 0) + by;
      },
    };
  }

  gauge(name: string, labelNames: readonly MetricLabelName[] = []): Gauge {
    const m = this.#define(name, 'gauge', labelNames);
    return {
      set: (value, labels = {}) => {
        this.#series(m, labels).value = value;
      },
    };
  }

  histogram(name: string, bounds: readonly number[], labelNames: readonly MetricLabelName[] = []): Histogram {
    const m = this.#define(name, 'histogram', labelNames);
    return {
      observe: (value, labels = {}) => {
        const s = this.#series(m, labels);
        s.count = (s.count ?? 0) + 1;
        s.sum = (s.sum ?? 0) + value;
        const buckets: Record<string, number> =
          s.buckets ?? Object.fromEntries([...bounds.map((b) => [String(b), 0]), ['+Inf', 0]]);
        s.buckets = buckets;
        for (const b of [...bounds.map(String), '+Inf'])
          if (b === '+Inf' || value <= Number(b)) buckets[b] = (buckets[b] ?? 0) + 1;
      },
    };
  }

  snapshot(): MetricSnapshot[] {
    return [...this.#metrics.values()].map(({ labelNames: _l, ...m }) => structuredClone(m));
  }
}
