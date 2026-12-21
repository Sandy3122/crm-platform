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

// M10-14 (review HIGH-3): production also needs a valid CRM_OPERATOR_ISSUERS; the "valid production config" cases carry it
const OPERATOR_ISSUERS = 'https://ops.example.invalid/realms/prod-sim';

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
        CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS,
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).not.toThrow();
    expect(() =>
      assertApiProductionConfig({
        NODE_ENV: 'production',
        CRM_HTTP_TRUST_PROXY_HOPS: '1',
        CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS,
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertApiProductionConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
});

// M10-14 (review HIGH-3): unset, production means NOBODY may reset a lost second factor, which fails silently. The API
// refuses to start instead, and a malformed value stops the start too (it used to throw only on first use).
describe('assertApiProductionConfig: CRM_OPERATOR_ISSUERS (M10-14)', () => {
  const PRODUCTION: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    CRM_HTTP_TRUST_PROXY_HOPS: '1',
    ...SERVICE_TOKEN_SETTINGS,
  };

  it('refuses production when CRM_OPERATOR_ISSUERS is unset, empty or only blanks and commas, naming it', () => {
    expect(() => assertApiProductionConfig(PRODUCTION)).toThrow(/CRM_OPERATOR_ISSUERS/);
    for (const blank of ['', '  ', ' , ,'])
      expect(
        () => assertApiProductionConfig({ ...PRODUCTION, CRM_OPERATOR_ISSUERS: blank }),
        JSON.stringify(blank),
      ).toThrow(/CRM_OPERATOR_ISSUERS/);
  });

  it('refuses a malformed value at start, naming the setting and never the value', () => {
    for (const bad of [
      'http://ops.example.invalid/realms/leaky-realm',
      'not a url leaky-realm',
      'https://user:leaky-pw@ops.example.invalid/realms/prod-sim',
      `${OPERATOR_ISSUERS},http://ops.example.invalid/realms/leaky-realm`,
    ]) {
      let message = '';
      try {
        assertApiProductionConfig({ ...PRODUCTION, CRM_OPERATOR_ISSUERS: bad });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, bad).toMatch(/CRM_OPERATOR_ISSUERS/);
      expect(message, bad).not.toContain('leaky');
    }
  });

  it('accepts one or several https issuers in production, and an unset value in development and test (the dev fallback)', () => {
    expect(() =>
      assertApiProductionConfig({ ...PRODUCTION, CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS }),
    ).not.toThrow();
    expect(() =>
      assertApiProductionConfig({
        ...PRODUCTION,
        CRM_OPERATOR_ISSUERS: `${OPERATOR_ISSUERS}, https://ops2.example.invalid/realms/prod-sim`,
      }),
    ).not.toThrow();
    for (const env of ['development', 'test'])
      expect(() => assertApiProductionConfig({ NODE_ENV: env })).not.toThrow();
  });
});
