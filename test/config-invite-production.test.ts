// M10-13a (review HIGH-1): production must not start with the invite route silently missing. Before this task composeApi never
// passed `invites` to the server, so POST /v1/memberships/invites answered 404 in production without any warning, and an
// unconfigured mailer swallowed every failure. Written from the approved plan (.orchestration/M10-13/03-plan.md, "Tests" and
// design choice 3: "refuse at start, not warn") BEFORE the code exists. The contract these tests assume:
//   assertApiProductionConfig(env) (src/platform/config) also refuses production without CRM_IDENTITY_HMAC_KEY and
//     CRM_IDENTITY_ENCRYPTION_KEY, naming the setting and never a value (the SMTP and operator-issuer refusals already exist).
//   composeApi(deps) (src/app/compose.ts) THROWS when config.production is true and any of these is missing: config.identity,
//     deps.identity is not needed for the check, deps.mailer absent, or deps.mailer being the loud-failing `unconfiguredMailer`
//     (it counts as missing). The message names what is missing (CRM_IDENTITY_*, the mail sender), never a value. Outside
//     production nothing changes (a development process without keys still starts, without the invite routes).
//   The check is on `config.production`, as assertConfigMailSender does, not on process.env.NODE_ENV.
// NOTE for the builder: src/platform/config/api-production.test.ts builds its "valid production config" cases without identity
// keys; once the keys are required those cases need the two keys added (that file is under src/, outside the test writer's remit).
// Not covered: the real SMTP sender (test/mail-smtp.test.ts), the walkthrough (test/m10-onboarding-walkthrough.test.ts).
// Synthetic data only; keys are made at run time.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { assertApiProductionConfig, type Config, loadConfig } from '../src/platform/config/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { unconfiguredMailer } from '../src/platform/mail/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { OutboxMailer } from './support/identity.ts';

const HMAC = randomBytes(32).toString('base64');
const ENC = randomBytes(32).toString('base64');
const IDENTITY: NodeJS.ProcessEnv = { CRM_IDENTITY_HMAC_KEY: HMAC, CRM_IDENTITY_ENCRYPTION_KEY: ENC };

// a complete, synthetic production environment for assertApiProductionConfig, minus the identity keys
const PRODUCTION: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  CRM_HTTP_TRUST_PROXY_HOPS: '1',
  CRM_OPERATOR_ISSUERS: 'https://ops.example.invalid/realms/prod-sim',
  CRM_SMTP_HOST: 'smtp.example.invalid',
  CRM_SMTP_USER: 'smtp-user-synthetic',
  CRM_SMTP_PASSWORD: randomUUID(),
  CRM_SMTP_FROM: 'no-reply@mail.example.invalid',
  CRM_SERVICE_TOKEN_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  CRM_SERVICE_TOKEN_SIGNING_KEY_KID: 'platform-key-1',
  CRM_SERVICE_TOKEN_ISSUER: 'https://id.example.com/',
  CRM_SERVICE_TOKEN_ENDPOINT_URL: 'https://api.example.com/v1/oauth/token',
  // M12-20-F2: production also needs the erasure key (fixture upkeep; made at run time)
  CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
  // M12-29-F2: and the database settings (synthetic host)
  CRM_DB_HOST: 'db.example.invalid',
  CRM_DB_NAME: 'crm',
  CRM_DB_PASSWORD: randomUUID(),
};

describe('assertApiProductionConfig: the invite configuration (M10-13a)', () => {
  it('refuses production without the identity keys, naming each missing setting and never a value; with both it starts', () => {
    expect(() => assertApiProductionConfig({ ...PRODUCTION, ...IDENTITY }), 'control').not.toThrow();
    expect(() => assertApiProductionConfig(PRODUCTION)).toThrow(/CRM_IDENTITY_HMAC_KEY/);
    for (const [name, other] of [
      ['CRM_IDENTITY_HMAC_KEY', 'CRM_IDENTITY_ENCRYPTION_KEY'],
      ['CRM_IDENTITY_ENCRYPTION_KEY', 'CRM_IDENTITY_HMAC_KEY'],
    ] as const) {
      for (const blank of [undefined, '  ']) {
        const env = { ...PRODUCTION, ...IDENTITY, [name]: blank };
        let message = '';
        try {
          assertApiProductionConfig(env);
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message, `${name} ${JSON.stringify(blank)}`).toContain(name);
        expect(message).not.toContain(env[other] as string);
      }
    }
  });

  it('does not ask for them outside production (development and test processes may run without sign-in)', () => {
    for (const NODE_ENV of ['development', 'test'])
      expect(() => assertApiProductionConfig({ NODE_ENV })).not.toThrow();
  });
});

describe('composeApi: production refuses to run without invites (M10-13a)', () => {
  const clock = new TestClock('2026-12-21T08:00:00Z');
  let t: TestDb;
  const base = (): Config =>
    loadConfig({
      NODE_ENV: 'test',
      CRM_HTTP_PORT: '0',
      ...IDENTITY,
      CRM_WEBAUTHN_ORIGIN: 'https://app.example.invalid',
    } as NodeJS.ProcessEnv);
  const production = (over: Partial<Config> = {}): Config => ({ ...base(), production: true, ...over });
  const logger = createLogger({ clock });
  const log = logger.with({ tenantId: 'platform', correlationId: 'config-invite-production' });

  beforeAll(async () => {
    t = await createTestDb();
  }, 60_000);
  afterAll(async () => {
    await t?.dispose();
  });

  /** composes, and closes whatever was built (so a refusal that never happens does not leave a server open) */
  async function compose(config: Config, mailer?: Parameters<typeof composeApi>[0]['mailer']) {
    let composed: ReturnType<typeof composeApi> | undefined;
    try {
      composed = composeApi({ db: t.db, config, log, logger, clock, ...(mailer ? { mailer } : {}) });
    } finally {
      await composed?.server.shutdown();
    }
  }

  it('production without the identity keys is refused at start, naming them', async () => {
    await expect(compose(production({ identity: undefined }), new OutboxMailer())).rejects.toThrow(
      /CRM_IDENTITY/,
    );
  });

  it('production with the loud-failing mailer or no mailer at all is refused at start (a missing mail sender counts as missing)', async () => {
    await expect(compose(production(), unconfiguredMailer)).rejects.toThrow(/mail/i);
    await expect(compose(production())).rejects.toThrow(/mail/i);
  });

  it('control: production with the keys and a real mailer starts, and a development process without keys still starts', async () => {
    await expect(compose(production(), new OutboxMailer())).resolves.toBeUndefined();
    await expect(compose({ ...base(), identity: undefined })).resolves.toBeUndefined();
  });
});
