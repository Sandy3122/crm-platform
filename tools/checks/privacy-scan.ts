// Telemetry privacy scan (proof A11; PADR-057 A6 and C, PADR-059 A, 05e §2.7 fix 4).
// After the test run, reads what the run wrote to each telemetry channel and fails if any line holds a phone
// number, an e-mail address, a synthetic patient name, message text or search text. Findings name the
// channel, line and kind only, never the matched value (the scan output is itself a log).
//
// Channels and where they come from:
//   app-log, metrics, traces, errors  JSON lines in the capture directory, written by tests through
//                                     test/support/telemetry-capture.ts (required)
//   postgres                          PostgreSQL server log (`PG_LOG_FILE`, or <dir>/postgres.log)
//   keycloak                          Keycloak event export (`<dir>/keycloak.jsonl`)
// A channel with no file is reported as NOT COVERED. `PRIVACY_SCAN_REQUIRE` (comma list) makes more
// channels mandatory, for example `postgres` in CI. A11 is PASS only when every channel is covered.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SYNTHETIC, type SyntheticSet } from './synthetic-pii.ts';

export const CHANNELS = ['app-log', 'metrics', 'traces', 'errors', 'postgres', 'keycloak'] as const;
export type Channel = (typeof CHANNELS)[number];
export const DEFAULT_REQUIRED: readonly Channel[] = ['app-log', 'metrics', 'traces', 'errors'];

export type FindingKind = 'email' | 'phone' | 'name' | 'message' | 'search';
export interface Finding {
  channel: Channel;
  line: number;
  kind: FindingKind;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
// identifiers and timestamps are allowed to contain digits; remove them before looking for phone numbers
const ALLOWED_DIGITS: RegExp[] = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  /\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z| ?UTC|[+-]\d\d(?::?\d\d)?)?/g,
  /\[\d+\]/g, // PostgreSQL process id prefix
  /\blsn[= ]\s*[0-9A-F]+\/[0-9A-F]+/gi, // PostgreSQL write-ahead-log position, for example lsn=0/97544750
];
const PHONE = /(?<![A-Za-z0-9.])\+?\d[\d\s().-]{5,}\d(?![A-Za-z0-9])/g;

// The server's start-up line carries version numbers (PostgreSQL 18.6, gcc 14.2.0) and no data.
const STARTUP_BANNER = /\bLOG:\s+starting PostgreSQL \d+\.\d+ /;

function digitCount(s: string): number {
  return s.replace(/\D/g, '').length;
}

function hasPhone(text: string): boolean {
  let t = text;
  for (const re of ALLOWED_DIGITS) t = t.replace(re, ' ');
  for (const m of t.matchAll(PHONE)) if (digitCount(m[0]) >= 7) return true;
  return false;
}

function includesAny(haystack: string, needles: readonly string[]): boolean {
  const h = haystack.toLowerCase();
  return needles.some((n) => h.includes(n.toLowerCase()));
}

/** What is wrong with one line of one channel (every kind found, once each). */
function nameParts(names: readonly string[]): string[] {
  const parts = names
    .flatMap((n) => n.split(/[\s-]+/))
    .filter((p) => p.length >= 4 && p.toLowerCase() !== 'test');
  return [...new Set(parts)];
}

function urlDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text; // a stray % is not an escape: scan the text as it is
  }
}

export function scanLine(raw: string, deny: SyntheticSet = SYNTHETIC): FindingKind[] {
  const kinds: FindingKind[] = [];
  const line = urlDecoded(raw);
  if (EMAIL.test(line) || includesAny(line, deny.emails)) kinds.push('email');
  if (hasPhone(line) || includesAny(line, deny.phones)) kinds.push('phone');
  if (includesAny(line, deny.names) || includesAny(line, nameParts(deny.names))) kinds.push('name');
  if (includesAny(line, deny.messages)) kinds.push('message');
  if (includesAny(line, deny.searches)) kinds.push('search');
  return kinds;
}

/** Every string in a JSON value (keys and string values). Bare numbers are skipped: timestamps and durations
 *  are digits too, and the logger's allow-lists already reject non-code values (see src/platform/log). */
function jsonStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) jsonStrings(x, out);
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      jsonStrings(x, out);
    }
  return out;
}

function kindsOfLine(line: string, deny: SyntheticSet): FindingKind[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return scanLine(line, deny); // not JSON (PostgreSQL log): scan the whole line
  }
  return [...new Set(jsonStrings(parsed).flatMap((str) => scanLine(str, deny)))];
}

export function scanText(channel: Channel, text: string, deny: SyntheticSet = SYNTHETIC): Finding[] {
  const out: Finding[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    if (channel === 'postgres' && STARTUP_BANNER.test(line)) return;
    for (const kind of kindsOfLine(line, deny)) out.push({ channel, line: i + 1, kind });
  });
  return out;
}

export interface ScanOptions {
  dir: string;
  required?: readonly Channel[];
  /** explicit PostgreSQL log file; falls back to <dir>/postgres.log */
  pgLogFile?: string;
  deny?: SyntheticSet;
}

export interface ScanResult {
  findings: Finding[];
  covered: Channel[];
  notCovered: Channel[];
  /** required channels with no data, and similar setup problems */
  problems: string[];
}

function channelFile(channel: Channel, o: ScanOptions): string {
  if (channel === 'postgres') return o.pgLogFile ?? join(o.dir, 'postgres.log');
  if (channel === 'keycloak') return join(o.dir, 'keycloak.jsonl');
  return join(o.dir, `${channel}.jsonl`);
}

export function scanCapture(o: ScanOptions): ScanResult {
  const required = o.required ?? DEFAULT_REQUIRED;
  const result: ScanResult = { findings: [], covered: [], notCovered: [], problems: [] };
  for (const channel of CHANNELS) {
    const file = channelFile(channel, o);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!text.trim()) {
      result.notCovered.push(channel);
      if (required.includes(channel)) result.problems.push(`${channel}: nothing was captured (${file})`);
      continue;
    }
    result.covered.push(channel);
    result.findings.push(...scanText(channel, text, o.deny));
  }
  return result;
}

export function parseRequired(value: string | undefined): readonly Channel[] {
  if (!value) return DEFAULT_REQUIRED;
  const extra = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = extra.filter((c) => !(CHANNELS as readonly string[]).includes(c));
  if (bad.length) throw new Error(`PRIVACY_SCAN_REQUIRE: unknown channel(s) ${bad.join(', ')}`);
  return [...new Set([...DEFAULT_REQUIRED, ...(extra as Channel[])])];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = resolve(process.env.TELEMETRY_CAPTURE_DIR ?? 'test-output/telemetry');
  const pgLogFile = process.env.PG_LOG_FILE;
  const res = scanCapture({
    dir,
    ...(pgLogFile ? { pgLogFile } : {}),
    required: parseRequired(process.env.PRIVACY_SCAN_REQUIRE),
  });
  for (const f of res.findings) console.log(`FAIL  ${f.channel}:${f.line}  ${f.kind}`);
  for (const p of res.problems) console.log(`FAIL  ${p}`);
  console.log(`privacy-scan: covered ${res.covered.join(', ') || 'none'}`);
  if (res.notCovered.length) console.log(`privacy-scan: NOT COVERED ${res.notCovered.join(', ')}`);
  const bad = res.findings.length + res.problems.length;
  console.log(bad ? `privacy-scan: ${bad} problem(s)` : 'privacy-scan: OK');
  process.exitCode = bad ? 1 : 0;
}
