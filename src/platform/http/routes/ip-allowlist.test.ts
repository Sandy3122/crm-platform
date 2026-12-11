// The `security.caller_ip_internal` warning (isolation audit of the IP allow-list recovery, MEDIUM-1): it must also
// fire in production with CRM_HTTP_TRUST_PROXY_HOPS left at 0, where req.ip is the load balancer's private address for
// every caller. Synthetic addresses only (RFC 1918 and RFC 5737 documentation ranges).
import { describe, expect, it } from 'vitest';
import { callerIpLooksMisconfigured } from './ip-allowlist.ts';

describe('callerIpLooksMisconfigured', () => {
  it('warns in production with hops 0 and a private req.ip; not for a public one or on a developer machine', () => {
    expect(callerIpLooksMisconfigured('10.0.12.7', 0, true)).toBe(true);
    expect(callerIpLooksMisconfigured('10.0.12.7', 1, false)).toBe(true);
    expect(callerIpLooksMisconfigured('192.0.2.10', 0, true)).toBe(false);
    expect(callerIpLooksMisconfigured('127.0.0.1', 0, false)).toBe(false);
  });
});
