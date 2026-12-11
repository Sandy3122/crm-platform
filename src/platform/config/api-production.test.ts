// The API refuses to start in production without an explicit proxy-hop count (independent review of M9-07/08/09, H3):
// unset, req.ip is the load balancer's address for every caller and the IP allow-list fails silently.
import { describe, expect, it } from 'vitest';
import { assertApiProductionConfig } from './index.ts';

describe('assertApiProductionConfig', () => {
  it('refuses production when CRM_HTTP_TRUST_PROXY_HOPS is unset or empty', () => {
    expect(() => assertApiProductionConfig({ NODE_ENV: 'production' })).toThrow(/CRM_HTTP_TRUST_PROXY_HOPS/);
    expect(() =>
      assertApiProductionConfig({ NODE_ENV: 'production', CRM_HTTP_TRUST_PROXY_HOPS: ' ' }),
    ).toThrow(/CRM_HTTP_TRUST_PROXY_HOPS/);
  });

  it('accepts any explicit value in production (0 included), and an unset value outside production', () => {
    expect(() =>
      assertApiProductionConfig({ NODE_ENV: 'production', CRM_HTTP_TRUST_PROXY_HOPS: '0' }),
    ).not.toThrow();
    expect(() =>
      assertApiProductionConfig({ NODE_ENV: 'production', CRM_HTTP_TRUST_PROXY_HOPS: '1' }),
    ).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
});
