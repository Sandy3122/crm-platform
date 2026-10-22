import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { recordLog, recordMetrics, recordSpan } from '../../../test/support/telemetry-capture.ts';
import { TestClock } from '../clock/index.ts';
import { createLogger, type FinishedSpan, MetricsRegistry, redact, Tracer } from './index.ts';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _e, cb) {
      const line = String(chunk).trim();
      lines.push(line);
      recordLog(line); // what the logger actually wrote is scanned for personal data after the run (A11)
      cb();
    },
  });
  return { lines, destination };
}
const ctx = {
  tenantId: '0190f3a2-0000-7000-8000-000000000001',
  correlationId: '0190f3a2-0000-7000-8000-0000000000aa',
};

describe('redaction', () => {
  it.each([
    ['call +971 50 123 4567 now', '[phone]'],
    ['reach 98765-43210 please', '[phone]'],
    ['mail asha.k@example.com', '[email]'],
    ['Authorization: Bearer abcdef123456.xyz', '[token]'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl', '[token]'],
    ['0123456789abcdef0123456789abcdef', '[token]'],
  ])('%s', (input, label) => {
    const out = redact(input);
    expect(out).toContain(label);
    expect(out).not.toMatch(/example\.com|50 123|98765|abcdef123456|eyJhbGci/);
  });
  it('keeps identifiers readable', () => {
    expect(redact(ctx.tenantId)).toBe(ctx.tenantId);
  });
});

describe('logger', () => {
  it('writes JSON with event code, tenant_id, correlation_id and clock time', () => {
    const { lines, destination } = capture();
    const log = createLogger({ destination, clock: new TestClock('2026-01-05T09:00:00Z') }).with(ctx);
    log.info('work.item_done', { work_kind: 'reminder.send', attempt: 1, duration_ms: 12 });
    const l = JSON.parse(lines[0] as string);
    expect(l).toMatchObject({
      level: 'info',
      event: 'work.item_done',
      tenant_id: ctx.tenantId,
      correlation_id: ctx.correlationId,
      work_kind: 'reminder.send',
      attempt: 1,
      time: '2026-01-05T09:00:00.000Z',
    });
  });

  it('drops fields that are not on the allow-list or have the wrong type, and says so', () => {
    const { lines, destination } = capture();
    const log = createLogger({ destination }).with(ctx);
    const bad = { patient_name: 'Asha Rao', attempt: 'two' } as never;
    log.warn('work.item_failed', bad);
    const text = lines[0] as string;
    expect(text).not.toContain('Asha Rao');
    expect(JSON.parse(text).dropped_fields).toEqual(['patient_name', 'attempt:type']);
  });

  it('redacts personal data that reaches an allowed field', () => {
    const { lines, destination } = capture();
    createLogger({ destination }).with(ctx).error('http.failed', { error_code: 'bad 0501234567 asha@x.com' });
    expect(lines[0]).not.toMatch(/0501234567|asha@x\.com/);
  });

  it('refuses free text as an event code', () => {
    const { lines, destination } = capture();
    createLogger({ destination })
      .with(ctx)
      .info('Patient Asha booked' as never);
    expect(JSON.parse(lines[0] as string).event).toBe('log.invalid_event_code');
    expect(lines[0]).not.toContain('Asha');
  });

  it('does not accept unknown fields at compile time', () => {
    const log = createLogger({ destination: capture().destination }).with(ctx);
    // @ts-expect-error free-text field names do not exist
    log.info('a.b', { message: 'hello' });
  });
});

describe('metrics', () => {
  it('rejects label names off the allow-list when the metric is defined', () => {
    const m = new MetricsRegistry();
    expect(() => m.counter('x_total', ['patient_name' as never])).toThrow(/not allowed/);
  });
  it('replaces label values that are not short codes', () => {
    const m = new MetricsRegistry();
    m.counter('x_total', ['kind']).inc({ kind: 'Asha Rao +971501234567' });
    m.counter('y_total', ['kind']).inc({ kind: 'reminder.send' });
    const snap = m.snapshot();
    recordMetrics(snap);
    expect(JSON.stringify(snap)).not.toMatch(/Asha|971/);
    expect(snap[0]?.series[0]?.labels).toBe('kind=invalid');
    expect(snap[1]?.series[0]).toEqual({ labels: 'kind=reminder.send', value: 1 });
  });
  it('histograms count into cumulative buckets', () => {
    const m = new MetricsRegistry();
    m.histogram('lat_ms', [10, 100]).observe(50);
    recordMetrics(m.snapshot());
    expect(m.snapshot()[0]?.series[0]).toMatchObject({
      count: 1,
      sum: 50,
      buckets: { '10': 0, '100': 1, '+Inf': 1 },
    });
  });
});

describe('traces', () => {
  it('keeps allow-listed attributes and drops or masks the rest', () => {
    const done: FinishedSpan[] = [];
    const clock = new TestClock();
    const span = new Tracer((s) => done.push(s), clock).start('work.process', ctx.correlationId, {
      pool: 'a',
      route: '/v1/patients/Asha Rao',
    });
    (span.set as (n: string, v: string) => void)('patient_name', 'Asha Rao');
    clock.advance(25);
    span.end();
    if (done[0]) recordSpan(done[0]);
    expect(done[0]?.attributes).toEqual({ pool: 'a', route: 'invalid' });
    expect(done[0]?.durationMs).toBe(25);
  });
});
