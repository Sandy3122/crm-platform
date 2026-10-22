// Trace helper: spans whose attribute names come from an allow-list and whose values are numbers or
// short codes (PADR-059 A). A sink receives finished spans; the vendor exporter attaches there later.

import { type Clock, systemClock } from '../clock/index.ts';
import { CODE_VALUE, TRACE_ATTRIBUTES, type TraceAttributeName } from './fields.ts';

export type SpanAttributes = Partial<Record<TraceAttributeName, string | number>>;

export interface FinishedSpan {
  name: string;
  correlationId: string;
  startedAt: Date;
  durationMs: number;
  attributes: Record<string, string | number>;
}

export interface Span {
  set(name: TraceAttributeName, value: string | number): void;
  end(): FinishedSpan;
}

export class Tracer {
  readonly #sink: (s: FinishedSpan) => void;
  readonly #clock: Clock;
  constructor(sink: (s: FinishedSpan) => void, clock: Clock = systemClock) {
    this.#sink = sink;
    this.#clock = clock;
  }

  start(name: string, correlationId: string, attrs: SpanAttributes = {}): Span {
    if (!CODE_VALUE.test(name)) throw new Error(`span name "${name}" must be a short code`);
    const startedAt = this.#clock.now();
    const attributes: Record<string, string | number> = {};
    const set = (n: string, v: string | number): void => {
      if (!(TRACE_ATTRIBUTES as readonly string[]).includes(n)) return; // not allowed: dropped
      if (typeof v === 'number' ? !Number.isFinite(v) : !CODE_VALUE.test(v) && !/^[0-9a-f-]{36}$/i.test(v)) {
        attributes[n] = 'invalid';
        return;
      }
      attributes[n] = v;
    };
    for (const [n, v] of Object.entries(attrs)) if (v !== undefined) set(n, v);
    return {
      set: (n, v) => set(n, v),
      end: () => {
        const done: FinishedSpan = {
          name,
          correlationId,
          startedAt,
          durationMs: this.#clock.now().getTime() - startedAt.getTime(),
          attributes,
        };
        this.#sink(done);
        return done;
      },
    };
  }
}
