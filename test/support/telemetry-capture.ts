// Writes what tests produce on each telemetry channel to a directory, so the privacy scan
// (tools/checks/privacy-scan.ts, proof A11) can read it after the run. Append-only JSON lines.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FinishedSpan, MetricSnapshot } from '../../src/platform/log/index.ts';

export const CAPTURE_DIR = resolve(process.env.TELEMETRY_CAPTURE_DIR ?? 'test-output/telemetry');

function append(file: string, line: string): void {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  appendFileSync(join(CAPTURE_DIR, file), `${line.replace(/\r?\n/g, ' ')}\n`);
}

/** One logger output line. Error-level lines also count as error reports. */
export function recordLog(line: string): void {
  append('app-log.jsonl', line);
  if (/"level":\s*"error"/.test(line)) append('errors.jsonl', line);
}

export function recordMetrics(snapshot: MetricSnapshot[]): void {
  for (const m of snapshot) append('metrics.jsonl', JSON.stringify(m));
}

export function recordSpan(span: FinishedSpan): void {
  append('traces.jsonl', JSON.stringify(span));
}
