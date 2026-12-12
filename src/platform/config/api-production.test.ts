// The API refuses to start in production without an explicit proxy-hop count (independent review of M9-07/08/09, H3):
// unset, req.ip is the load balancer's address for every caller and the IP allow-list fails silently.
import { describe, expect, it } from 'vitest';
import { assertApiProductionConfig } from './index.ts';

// M10-05 (PADR-092) also requires the service-token settings in production; a complete, synthetic set is added here
// so this file's own "valid production config" cases stay valid. The settings' own dedicated tests are
// test/config-service-token-production.test.ts.
const SERVICE_TOKEN_SETTINGS: NodeJS.ProcessEnv = {
  CRM_SERVICE_TOKEN_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  CRM_SERVICE_TOKEN_SIGNING_KEY_KID: 'platform-key-1',
  CRM_SERVICE_TOKEN_ISSUER: 'https://id.example.com/',
  CRM_SERVICE_TOKEN_ENDPOINT_URL: 'https://api.example.com/v1/oauth/token',
};

describe('assertApiProductionConfig', () => {
  it('refuses production when CRM_HTTP_TRUST_PROXY_HOPS is unset or empty', () => {
    expect(() => assertApiProductionConfig({ NODE_ENV: 'production', ...SERVICE_TOKEN_SETTINGS })).toThrow(
      /CRM_HTTP_TRUST_PROXY_HOPS/,
    );
    expect(() =>
      assertApiProductionConfig({
        NODE_ENV: 'production',
        CRM_HTTP_TRUST_PROXY_HOPS: ' ',
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).toThrow(/CRM_HTTP_TRUST_PROXY_HOPS/);
  });

  it('accepts any explicit value in production (0 included), and an unset value outside production', () => {
    expect(() =>
      assertApiProductionConfig({
        NODE_ENV: 'production',
        CRM_HTTP_TRUST_PROXY_HOPS: '0',
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).not.toThrow();
    expect(() =>
      assertApiProductionConfig({
        NODE_ENV: 'production',
        CRM_HTTP_TRUST_PROXY_HOPS: '1',
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
});
