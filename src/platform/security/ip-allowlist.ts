// The tenant's IP allow-list (PADR-017, owner decision 5): tenant-wide, not per Location. An empty list means
// unrestricted (opt-in). Stored in platform.tenant_ip_allowlist, one row per CIDR block.
// Every write passes through `validateEntry`, so a malformed block never reaches the table and the caller gets field
// codes. The column is the native `cidr` type as a second net: it also refuses a bad block and keys one canonical
// value, so the unique key catches the same block written two ways.
// Error messages carry field codes only, never the address itself.
import type { Clock } from '../clock/index.ts';
import type { Tx } from '../db/index.ts';

export interface IpAllowlistEntry {
  /** canonical form, for example `192.0.2.0/24` or `2001:db8::/32` */
  cidr: string;
  label: string | null;
}

/** The tenant's editable values: the whole list. */
export interface IpAllowlistSettings {
  entries: IpAllowlistEntry[];
}

export interface FieldError {
  field: string;
  code: string;
}

export class IpAllowlistValidationError extends Error {
  readonly errors: FieldError[];
  constructor(errors: FieldError[]) {
    super(`invalid ip allow-list: ${errors.map((e) => `${e.field}:${e.code}`).join(', ')}`);
    this.errors = errors;
  }
}

export const MAX_ENTRIES = 100;
const MAX_LABEL = 100;
const DECIMAL = /^(0|[1-9]\d{0,2})$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/;

function parseIpv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const p of parts) {
    if (!DECIMAL.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

/** Sixteen bytes, or null. Accepts `::` compression once and a dotted IPv4 tail (`::ffff:192.0.2.1`). */
function parseIpv6(text: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const compressed = halves.length === 2;
  const head = toGroups(halves[0] ?? '');
  const tail = compressed ? toGroups(halves[1] ?? '') : [];
  // a dotted IPv4 part may only be the very last group of the address
  const words = (groups: string[], isLast: boolean): number[] | null => {
    const out: number[] = [];
    for (const [i, g] of groups.entries()) {
      if (isLast && i === groups.length - 1 && g.includes('.')) {
        const v4 = parseIpv4(g);
        if (!v4) return null;
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else if (HEX_GROUP.test(g)) out.push(Number.parseInt(g, 16));
      else return null;
    }
    return out;
  };
  const headWords = words(head, !compressed);
  const tailWords = words(tail, true);
  if (!headWords || !tailWords) return null;
  const used = headWords.length + tailWords.length;
  if (compressed ? used > 7 : used !== 8) return null; // `::` stands for at least one zero group
  const values = compressed
    ? [...headWords, ...new Array<number>(8 - used).fill(0), ...tailWords]
    : headWords;
  return values.flatMap((w) => [w >> 8, w & 0xff]);
}

function formatIpv6(bytes: number[]): string {
  const words: number[] = [];
  for (let i = 0; i < 16; i += 2) words.push(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
  // RFC 5952: compress the longest run of two or more zero groups, the first one on a tie
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (words[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = words.map((w) => w.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

/**
 * The canonical form of an IPv4 or IPv6 CIDR block, or an error code: `invalid` when it does not parse, and
 * `host_bits_set` when the address has bits beyond the prefix (192.0.2.5/24: meant /32, or meant 192.0.2.0/24?).
 */
export function canonicalCidr(input: unknown): { cidr: string } | { error: 'invalid' | 'host_bits_set' } {
  if (typeof input !== 'string') return { error: 'invalid' };
  const text = input.trim().toLowerCase();
  const slash = text.indexOf('/');
  if (slash <= 0 || slash !== text.lastIndexOf('/')) return { error: 'invalid' };
  const address = text.slice(0, slash);
  const prefixText = text.slice(slash + 1);
  const isV6 = address.includes(':');
  const bytes = isV6 ? parseIpv6(address) : parseIpv4(address);
  if (!bytes || !DECIMAL.test(prefixText)) return { error: 'invalid' };
  const prefix = Number(prefixText);
  if (prefix > bytes.length * 8) return { error: 'invalid' };
  for (let bit = prefix; bit < bytes.length * 8; bit++) {
    if (((bytes[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) return { error: 'host_bits_set' };
  }
  return { cidr: `${isV6 ? formatIpv6(bytes) : bytes.join('.')}/${prefix}` };
}

function checkEntry(input: unknown, field: string, errors: FieldError[]): IpAllowlistEntry | null {
  const e = (typeof input === 'object' && input !== null ? input : {}) as Partial<IpAllowlistEntry>;
  const parsed = canonicalCidr(e.cidr);
  if ('error' in parsed) errors.push({ field: `${field}cidr`, code: parsed.error });
  let label: string | null = null;
  if (e.label !== undefined && e.label !== null) {
    if (typeof e.label !== 'string' || e.label.trim().length < 1 || e.label.trim().length > MAX_LABEL)
      errors.push({ field: `${field}label`, code: 'invalid' });
    else label = e.label.trim();
  }
  return 'cidr' in parsed ? { cidr: parsed.cidr, label } : null;
}

/** One entry in its exact stored shape, or throws IpAllowlistValidationError listing every problem. */
export function validateEntry(input: unknown): IpAllowlistEntry {
  const errors: FieldError[] = [];
  const entry = checkEntry(input, '', errors);
  if (errors.length > 0 || !entry) throw new IpAllowlistValidationError(errors);
  return entry;
}

/** The whole list in its exact stored shape, or throws IpAllowlistValidationError listing every problem. */
export function validateSettings(input: unknown): IpAllowlistSettings {
  const errors: FieldError[] = [];
  const s = (typeof input === 'object' && input !== null ? input : {}) as Partial<IpAllowlistSettings>;
  if (!Array.isArray(s.entries) || s.entries.length > MAX_ENTRIES) {
    throw new IpAllowlistValidationError([{ field: 'entries', code: 'invalid' }]);
  }
  const entries: IpAllowlistEntry[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of s.entries.entries()) {
    const entry = checkEntry(raw, `entries[${i}].`, errors);
    if (!entry) continue;
    if (seen.has(entry.cidr)) errors.push({ field: `entries[${i}].cidr`, code: 'duplicate' });
    seen.add(entry.cidr);
    entries.push(entry);
  }
  if (errors.length > 0) throw new IpAllowlistValidationError(errors);
  return { entries };
}

/**
 * Adds one block to the current tenant's list, validated first: an invalid block throws before any SQL runs.
 * Returns false when the same block (in canonical form) is already listed; the stored row is left as it is.
 */
export async function addIpAllowlistEntry(tx: Tx, input: unknown, clock: Clock): Promise<boolean> {
  return (await insertIpAllowlistEntry(tx, validateEntry(input), clock)) !== null;
}

/** One stored entry with its id and creation time (the settings screen's row). */
export interface IpAllowlistRow extends IpAllowlistEntry {
  id: string;
  created_at: Date;
}

/**
 * Stores one already validated entry (from `validateEntry`). Returns the stored row, or null when the same block (in
 * canonical form) is already listed; the stored row is then left as it is.
 */
export async function insertIpAllowlistEntry(
  tx: Tx,
  entry: IpAllowlistEntry,
  clock: Clock,
): Promise<IpAllowlistRow | null> {
  const row = await tx
    .insertInto('platform.tenant_ip_allowlist')
    .values({ cidr: entry.cidr, label: entry.label, created_at: clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'cidr']).doNothing())
    .returning(['id', 'cidr', 'label', 'created_at'])
    .executeTakeFirst();
  return row ? { ...row, created_at: new Date(row.created_at) } : null;
}

/** The current tenant's entries with their ids, in the same stable order as `listIpAllowlist`. */
export async function listIpAllowlistRows(tx: Tx): Promise<IpAllowlistRow[]> {
  const rows = await tx
    .selectFrom('platform.tenant_ip_allowlist')
    .select(['id', 'cidr', 'label', 'created_at'])
    .orderBy('cidr')
    .execute();
  return rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
}

/** Removes one entry of the current tenant. False when no such entry is visible (unknown, or another tenant's). */
export async function removeIpAllowlistEntry(tx: Tx, id: string): Promise<boolean> {
  const result = await tx.deleteFrom('platform.tenant_ip_allowlist').where('id', '=', id).executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}

/**
 * The bytes of one client address (no prefix), or null. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`, what a
 * dual-stack listener reports for an IPv4 peer) is read as its IPv4 address, so IPv4 blocks match it.
 */
function addressBytes(input: string): number[] | null {
  const text = input.trim().toLowerCase();
  if (!text.includes(':')) return parseIpv4(text);
  const v6 = parseIpv6(text);
  if (!v6) return null;
  const mapped = v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff;
  return mapped ? v6.slice(12) : v6;
}

function blockBytes(cidr: string): { bytes: number[]; prefix: number } | null {
  const slash = cidr.indexOf('/');
  if (slash <= 0) return null;
  const address = cidr.slice(0, slash).toLowerCase();
  const bytes = address.includes(':') ? parseIpv6(address) : parseIpv4(address);
  const prefixText = cidr.slice(slash + 1);
  if (!bytes || !DECIMAL.test(prefixText)) return null;
  const prefix = Number(prefixText);
  return prefix > bytes.length * 8 ? null : { bytes, prefix };
}

/**
 * Whether one client address lies inside one CIDR block. Different address families never match; an unreadable
 * address or block never matches (the gate fails closed).
 */
export function ipMatchesCidr(address: string, cidr: string): boolean {
  const ip = addressBytes(address);
  const block = blockBytes(cidr);
  if (!ip || !block || ip.length !== block.bytes.length) return false;
  for (let bit = 0; bit < block.prefix; bit++) {
    const mask = 1 << (7 - (bit & 7));
    if (((ip[bit >> 3] ?? 0) & mask) !== ((block.bytes[bit >> 3] ?? 0) & mask)) return false;
  }
  return true;
}

/** Whether a client address may call the API under this list: an empty list allows every address (opt-in). */
export function ipAllowedBy(address: string, entries: readonly Pick<IpAllowlistEntry, 'cidr'>[]): boolean {
  return entries.length === 0 || entries.some((e) => ipMatchesCidr(address, e.cidr));
}

// private (RFC 1918, RFC 4193), loopback and link-local ranges: never a real staff member's internet address
const INTERNAL_BLOCKS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

/**
 * Whether a client address is a private, loopback or link-local one. Behind a load balancer such an address as req.ip
 * means the proxy-hop count is wrong (req.ip is a balancer, not the caller), so the allow-list cannot work.
 */
export function isInternalAddress(address: string): boolean {
  return INTERNAL_BLOCKS.some((cidr) => ipMatchesCidr(address, cidr));
}

/** The current tenant's list, in a stable order. Empty means unrestricted. */
export async function listIpAllowlist(tx: Tx): Promise<IpAllowlistEntry[]> {
  const rows = await tx
    .selectFrom('platform.tenant_ip_allowlist')
    .select(['cidr', 'label'])
    .orderBy('cidr')
    .execute();
  return rows.map((r) => ({ cidr: r.cidr, label: r.label }));
}
