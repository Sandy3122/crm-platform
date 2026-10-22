// Proof A11 mutation cases (PADR-057 A6, 05e §2.7 fix 4): the privacy scan must fail when each kind of
// personal data is planted in each channel, and must pass on clean telemetry.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHANNELS,
  type Channel,
  DEFAULT_REQUIRED,
  type FindingKind,
  parseRequired,
  scanCapture,
  scanText,
} from '../tools/checks/privacy-scan.ts';
import { SYNTHETIC } from '../tools/checks/synthetic-pii.ts';

const PLANTED: Record<FindingKind, string> = {
  email: SYNTHETIC.emails[0] as string,
  phone: SYNTHETIC.phones[0] as string,
  name: SYNTHETIC.names[0] as string,
  message: SYNTHETIC.messages[0] as string,
  search: SYNTHETIC.searches[0] as string,
};
const KINDS = Object.keys(PLANTED) as FindingKind[];

const CLEAN: Record<Channel, string> = {
  'app-log': JSON.stringify({
    level: 'info',
    time: '2026-01-05T09:00:00.000Z',
    event: 'work.item_done',
    tenant_id: '0190f3a2-0000-7000-8000-000000000001',
    correlation_id: '0190f3a2-0000-7000-8000-0000000000aa',
    attempt: 1,
    duration_ms: 1767603600123,
  }),
  metrics: JSON.stringify({ name: 'work_outcome_total', series: [{ labels: 'kind=reminder.send', value: 3 }] }),
  traces: JSON.stringify({ name: 'work.process', startedAt: '2026-01-05T09:00:00.000Z', durationMs: 25 }),
  errors: JSON.stringify({ level: 'error', event: 'http.failed', error_code: 'bad_request' }),
  postgres: '2026-01-05 09:00:00.123 UTC [4321] ERROR:  duplicate key value violates unique constraint',
  keycloak: JSON.stringify({ type: 'LOGIN', userId: '0190f3a2-0000-7000-8000-000000000001', ipAddress: '[redacted]' }),
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function capture(files: Partial<Record<Channel, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'privacy-scan-'));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [c, text] of Object.entries(files)) {
    const name = c === 'postgres' ? 'postgres.log' : `${c === 'keycloak' ? 'keycloak' : c}.jsonl`;
    writeFileSync(join(dir, name), `${text}\n`);
  }
  return dir;
}

describe('privacy scan: planted personal data is found in every channel', () => {
  for (const channel of CHANNELS) {
    for (const kind of KINDS) {
      it(`${kind} in ${channel}`, () => {
        const dir = capture({ ...CLEAN, [channel]: `${CLEAN[channel]}\n{"x":"seen ${PLANTED[kind]} here"}` });
        const res = scanCapture({ dir, required: CHANNELS });
        expect(res.findings.some((f) => f.channel === channel && f.kind === kind)).toBe(true);
      });
    }
  }
});

describe('privacy scan: clean telemetry and setup problems', () => {
  it('passes when every channel is clean (UUIDs, timestamps, pids and epoch numbers are not phones)', () => {
    const res = scanCapture({ dir: capture(CLEAN), required: CHANNELS });
    expect(res.findings).toEqual([]);
    expect(res.problems).toEqual([]);
    expect(res.notCovered).toEqual([]);
  });
  it('detects a phone number in other formats and an e-mail with an unknown name', () => {
    expect(scanText('app-log', 'call 0501234567 now').map((f) => f.kind)).toContain('phone');
    expect(scanText('app-log', 'call (040) 2345-6789').map((f) => f.kind)).toContain('phone');
    expect(scanText('app-log', 'who: someone.else@example.org').map((f) => f.kind)).toContain('email');
  });
  it('matches names and text regardless of case', () => {
    expect(scanText('traces', 'ASHA RAO').map((f) => f.kind)).toContain('name');
  });
  it('fails when a required channel has nothing (an empty capture must not pass)', () => {
    const res = scanCapture({ dir: capture({}) });
    expect(res.problems.length).toBe(DEFAULT_REQUIRED.length);
  });
  it('reports channels without data as not covered, and fails only when they are required', () => {
    const files = { 'app-log': CLEAN['app-log'], metrics: CLEAN.metrics, traces: CLEAN.traces, errors: CLEAN.errors };
    const optional = scanCapture({ dir: capture(files) });
    expect(optional.problems).toEqual([]);
    expect(optional.notCovered).toEqual(['postgres', 'keycloak']);
    const required = scanCapture({ dir: capture(files), required: parseRequired('postgres') });
    expect(required.problems.some((p) => p.startsWith('postgres:'))).toBe(true);
  });
  it('never prints the matched value', () => {
    const f = scanText('app-log', `leak ${PLANTED.name}`);
    expect(JSON.stringify(f)).not.toContain('Asha');
  });
  it('rejects an unknown channel in PRIVACY_SCAN_REQUIRE', () => {
    expect(() => parseRequired('nonsense')).toThrow(/unknown channel/);
  });
});
