// Which addresses a webhook may be sent to (PADR-050: "resolved address checked at every delivery"; M12-12a).
//
// The blocks are the IANA special-purpose address registries, both read on 2026-12-22:
//   IPv4: https://www.iana.org/assignments/iana-ipv4-special-registry (registry last updated 2026-12-08)
//   IPv6: https://www.iana.org/assignments/iana-ipv6-special-registry (registry last updated 2025-10-09)
// EVERY block of the registry is refused, also the few it marks "globally reachable" (AS112, AMT, the anycast service
// addresses, ORCHIDv2): none of them is ever a web server of a customer. IPv4 multicast (224.0.0.0/4) has its own
// registry and is added here. For IPv6 the rule is an allow-list: only 2000::/3, the one block IANA has opened for global
// unicast, minus the special blocks inside it. Loopback, unique-local (cloud metadata), link-local, multicast,
// discard-only, SRv6, the local NAT64 prefix and the IPv4-compatible form are outside 2000::/3 and need no line.
//
// Addresses that carry an IPv4 address inside:
//   - NAT64 (64:ff9b::/96) is unpacked and the IPv4 address inside decides: DNS64 gives this form for ordinary public
//     hosts on an IPv6-only network.
//   - mapped (::ffff:0:0/96), 6to4 (2002::/16) and Teredo (2001::/32) are refused whatever they carry: no public
//     receiver is published under them.
import { isIPv4, isIPv6 } from 'node:net';

const REFUSED_V4 = [
  '0.0.0.0/8', // "this network", 0.0.0.0/32 included
  '10.0.0.0/8', // private use
  '100.64.0.0/10', // shared address space (carrier NAT)
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link local, cloud metadata
  '172.16.0.0/12', // private use
  '192.0.0.0/24', // IETF protocol assignments, with the /29 and the single addresses inside it
  '192.0.2.0/24', // documentation (TEST-NET-1)
  '192.31.196.0/24', // AS112-v4
  '192.52.193.0/24', // AMT
  '192.88.99.0/24', // deprecated 6to4 relay anycast, with 192.88.99.2/32 inside it
  '192.168.0.0/16', // private use
  '192.175.48.0/24', // direct delegation AS112 service
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // documentation (TEST-NET-2)
  '203.0.113.0/24', // documentation (TEST-NET-3)
  '224.0.0.0/4', // multicast (IANA IPv4 multicast registry)
  '240.0.0.0/4', // reserved, with the limited broadcast 255.255.255.255/32
] as const;

const GLOBAL_UNICAST_V6 = '2000::/3';
const NAT64 = '64:ff9b::/96';
const REFUSED_V6 = [
  '2001::/23', // IETF protocol assignments: Teredo, anycast services, benchmarking, AMT, AS112-v6, ORCHID, DET
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4
  '2620:4f:8000::/48', // direct delegation AS112 service
  '3fff::/20', // documentation
] as const;

const v4Number = (a: string): bigint => a.split('.').reduce((n, octet) => (n << 8n) | BigInt(octet), 0n);

/** The 128 bits of an address `isIPv6` has accepted. */
function v6Number(address: string): bigint {
  let text = address;
  const tail = text.slice(text.lastIndexOf(':') + 1);
  if (tail.includes('.')) {
    const n = v4Number(tail);
    text = `${text.slice(0, -tail.length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [head = '', rest] = text.split('::');
  const groups = (s: string) => (s === '' ? [] : s.split(':'));
  const left = groups(head);
  const right = groups(rest ?? '');
  const zeros = Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
}

type Block = { base: bigint; shift: bigint };
function block(cidr: string): Block {
  const [address = '', bits] = cidr.split('/');
  const v4 = isIPv4(address);
  const shift = BigInt((v4 ? 32 : 128) - Number(bits));
  return { base: (v4 ? v4Number(address) : v6Number(address)) >> shift, shift };
}
const inside = (n: bigint, b: Block): boolean => n >> b.shift === b.base;

const refusedV4 = REFUSED_V4.map(block);
const refusedV6 = REFUSED_V6.map(block);
const globalV6 = block(GLOBAL_UNICAST_V6);
const nat64 = block(NAT64);

const isPublicV4 = (n: bigint): boolean => !refusedV4.some((b) => inside(n, b));

/** True only for a global unicast address. Anything that is not a plain address (a zone id, a name) is false. */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return isPublicV4(v4Number(address));
  if (!isIPv6(address) || address.includes('%')) return false;
  const n = v6Number(address);
  if (inside(n, nat64)) return isPublicV4(n & 0xffffffffn);
  return inside(n, globalV6) && !refusedV6.some((b) => inside(n, b));
}
