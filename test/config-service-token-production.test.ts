import { randomBytes, randomUUID } from 'node:crypto';
// M10-05 (PADR-092): the API refuses to start in production without the platform's service-token key, its kid, the issuer
// and the token endpoint URL (without them no partner can authenticate, and a per-process key would differ between API
// copies). Each setting is tested missing on its own, so a check that covered only one of the four would fail. The
// pattern is src/platform/config/api-production.test.ts. Synthetic values only.
import { describe, expect, it } from 'vitest';
import { assertApiProductionConfig } from '../src/platform/config/index.ts';

const COMPLETE: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  CRM_HTTP_TRUST_PROXY_HOPS: '1',
  // M10-14: production also needs the operator issuers (fixture upkeep so this file's "valid" config stays valid)
  CRM_OPERATOR_ISSUERS: 'https://ops.example.invalid/realms/prod-sim',
  // M10-13a-mail: production also needs the SMTP sender's settings (fixture upkeep, same reason)
  CRM_SMTP_HOST: 'smtp.example.invalid',
  CRM_SMTP_USER: 'smtp-user-synthetic',
  CRM_SMTP_PASSWORD: randomUUID(), // synthetic, made at run time (secret scanners)
  CRM_SMTP_FROM: 'no-reply@mail.example.invalid',
  // M10-13a: production also needs the identity keys (made at run time)
  CRM_IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  CRM_IDENTITY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  // M12-20-F2: production also needs the erasure key (fixture upkeep, same reason; made at run time)
  CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
  // M12-29-F2: and the database settings (synthetic host)
  CRM_DB_HOST: 'db.example.invalid',
  CRM_DB_NAME: 'crm',
  CRM_DB_PASSWORD: randomUUID(),
  CRM_SERVICE_TOKEN_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  CRM_SERVICE_TOKEN_SIGNING_KEY_KID: 'platform-key-1',
  CRM_SERVICE_TOKEN_ISSUER: 'https://id.example.com/',
  CRM_SERVICE_TOKEN_ENDPOINT_URL: 'https://api.example.com/v1/oauth/token',
};

describe('assertApiProductionConfig: the service-token settings', () => {
  it('accepts production with all four set', () => {
    expect(() => assertApiProductionConfig(COMPLETE)).not.toThrow();
  });

  it.each([
    'CRM_SERVICE_TOKEN_SIGNING_KEY',
    'CRM_SERVICE_TOKEN_SIGNING_KEY_KID',
    'CRM_SERVICE_TOKEN_ISSUER',
    'CRM_SERVICE_TOKEN_ENDPOINT_URL',
  ])('refuses production when %s is missing or blank, naming it', (name) => {
    const { [name]: _gone, ...missing } = COMPLETE;
    void _gone;
    expect(() => assertApiProductionConfig(missing)).toThrow(new RegExp(name));
    expect(() => assertApiProductionConfig({ ...COMPLETE, [name]: '  ' })).toThrow(new RegExp(name));
  });

  it('never puts a value in the message, and does not ask for them outside production', () => {
    const { CRM_SERVICE_TOKEN_ISSUER: _i, ...missing } = COMPLETE;
    void _i;
    try {
      assertApiProductionConfig(missing);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('platform-key-1');
      expect(String((e as Error).message)).not.toContain('"d"');
    }
    for (const env of ['development', 'test'])
      expect(() => assertApiProductionConfig({ NODE_ENV: env })).not.toThrow();
  });
});
