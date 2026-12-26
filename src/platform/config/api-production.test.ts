import { randomBytes, randomUUID } from 'node:crypto';
// The API refuses to start in production without an explicit proxy-hop count (independent review of M9-07/08/09, H3):
// unset, req.ip is the load balancer's address for every caller and the IP allow-list fails silently.
import { describe, expect, it } from 'vitest';
import { assertApiProductionConfig, loadConfig } from './index.ts';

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

// M10-13a-mail (PADR-094): production also needs the SMTP sender's settings, or no sign-in code or invite is ever delivered;
// the "valid production config" cases carry a complete, synthetic set (never a real host or password).
const SMTP_SETTINGS: NodeJS.ProcessEnv = {
  CRM_SMTP_HOST: 'smtp.example.invalid',
  CRM_SMTP_USER: 'smtp-user-synthetic',
  CRM_SMTP_PASSWORD: randomUUID(), // synthetic, made at run time (secret scanners)
  CRM_SMTP_FROM: 'no-reply@mail.example.invalid',
};

// M10-13a: production also needs the identity keys (sign-in and invites); the valid cases carry a pair made at run time.
// M12-20-F2: and the erasure key; it travels with them here so every valid case keeps it (fixture upkeep)
const IDENTITY_KEYS: NodeJS.ProcessEnv = {
  CRM_IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  CRM_IDENTITY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
  // M12-29-F2: and the database settings (synthetic host)
  CRM_DB_HOST: 'db.example.invalid',
  CRM_DB_NAME: 'crm',
  CRM_DB_PASSWORD: randomUUID(),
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
        CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS,
        ...SMTP_SETTINGS,
        ...IDENTITY_KEYS,
        ...SERVICE_TOKEN_SETTINGS,
      }),
    ).not.toThrow();
    expect(() =>
      assertApiProductionConfig({
        NODE_ENV: 'production',
        CRM_HTTP_TRUST_PROXY_HOPS: '1',
        CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS,
        ...SMTP_SETTINGS,
        ...IDENTITY_KEYS,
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
    ...SMTP_SETTINGS,
    ...IDENTITY_KEYS,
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

  // M17-03 (05f section 50): the operator console's own sign-in (issuer crm-ops, fixed in code) is enough on its own
  it('accepts production with the operator console address and no list; a malformed address is refused', () => {
    expect(() =>
      assertApiProductionConfig({ ...PRODUCTION, CRM_OPS_HOST: 'ops.crm.example.invalid' }),
    ).not.toThrow();
    for (const bad of [
      'https://ops.crm.example.invalid',
      'OPS.crm.example.invalid',
      'ops.crm.example.invalid/path',
    ])
      expect(() => assertApiProductionConfig({ ...PRODUCTION, CRM_OPS_HOST: bad }), bad).toThrow(
        /CRM_OPS_HOST/,
      );
    // crm-ops is never accepted in the https list (it is fixed in code, with its operator row)
    expect(() => assertApiProductionConfig({ ...PRODUCTION, CRM_OPERATOR_ISSUERS: 'crm-ops' })).toThrow(
      /CRM_OPERATOR_ISSUERS/,
    );
  });
});

// M10-13a-mail (PADR-094): without an SMTP sender production sends no e-mail, so nobody can sign in, silently (the failure
// is only logged). Production refuses to start without the settings; a half-set group is refused everywhere, naming the
// settings and never a value, like the identity keys.
describe('SMTP settings (M10-13a-mail)', () => {
  const PRODUCTION: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    CRM_HTTP_TRUST_PROXY_HOPS: '1',
    CRM_OPERATOR_ISSUERS: OPERATOR_ISSUERS,
    ...SERVICE_TOKEN_SETTINGS,
  };
  const REQUIRED = ['CRM_SMTP_HOST', 'CRM_SMTP_USER', 'CRM_SMTP_PASSWORD', 'CRM_SMTP_FROM'] as const;

  it('refuses production without any CRM_SMTP_* setting, naming the settings', () => {
    expect(() => assertApiProductionConfig(PRODUCTION)).toThrow(/CRM_SMTP_HOST/);
    expect(() =>
      assertApiProductionConfig({ ...PRODUCTION, ...SMTP_SETTINGS, ...IDENTITY_KEYS }),
    ).not.toThrow();
  });

  it.each(REQUIRED)('refuses production when only %s is missing or blank, naming it and no value', (name) => {
    for (const value of [undefined, '  ']) {
      const env: NodeJS.ProcessEnv = { ...PRODUCTION, ...SMTP_SETTINGS, ...IDENTITY_KEYS, [name]: value };
      let message = '';
      try {
        assertApiProductionConfig(env);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, `${name}=${JSON.stringify(value)}`).toMatch(new RegExp(name));
      expect(message).not.toContain('smtp-pw-synthetic');
    }
  });

  it.each(REQUIRED)(
    'refuses a partial set (everything but %s) in every environment, naming settings, never a value',
    (name) => {
      for (const NODE_ENV of ['production', 'development', 'test']) {
        const { [name]: _gone, ...partial } = SMTP_SETTINGS;
        void _gone;
        let message = '';
        try {
          loadConfig({ ...PRODUCTION, NODE_ENV, ...partial });
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message, `${NODE_ENV} without ${name}`).toMatch(/CRM_SMTP_/);
        expect(message).not.toContain('smtp-pw-synthetic');
        expect(message).not.toContain('smtp-user-synthetic');
        expect(message).not.toContain('example.invalid');
      }
    },
  );

  it('refuses a sender address that is not an address, naming CRM_SMTP_FROM and never the value', () => {
    let message = '';
    try {
      loadConfig({
        ...PRODUCTION,
        ...SMTP_SETTINGS,
        ...IDENTITY_KEYS,
        CRM_SMTP_FROM: 'leaky-not-an-address',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/CRM_SMTP_FROM/);
    expect(message).not.toContain('leaky');
  });

  it('reads a complete set: port 587 means required STARTTLS, port 465 implicit TLS, no setting means no sender', () => {
    expect(loadConfig({ ...PRODUCTION, ...SMTP_SETTINGS, ...IDENTITY_KEYS }).smtp).toMatchObject({
      host: 'smtp.example.invalid',
      port: 587,
      user: 'smtp-user-synthetic',
      from: 'no-reply@mail.example.invalid',
      tls: 'starttls',
    });
    expect(
      loadConfig({ ...PRODUCTION, ...SMTP_SETTINGS, ...IDENTITY_KEYS, CRM_SMTP_PORT: '465' }).smtp,
    ).toMatchObject({
      port: 465,
      tls: 'implicit',
    });
    expect(loadConfig({ NODE_ENV: 'test' }).smtp).toBeUndefined();
  });
});
