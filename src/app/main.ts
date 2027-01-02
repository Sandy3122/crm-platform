// Composition root for the API process: builds the API (`compose.ts`), starts it, then stops it cleanly on SIGTERM or
// SIGINT (rolling deploys send SIGTERM).

import { systemClock } from '../platform/clock/index.ts';
import { assertApiProductionConfig, loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../platform/identity/index.ts';
import type { InviteService } from '../platform/identity/invite.ts';
import { createLogger, MetricsRegistry } from '../platform/log/index.ts';
import { fingerprintKeys } from '../platform/retention/index.ts';
import { composeApi } from './compose.ts';
import { erasureKeyStartCheck } from './erasure-key-check.ts';
import { configuredRecordedMailer } from './mailer.ts';
import { opsBusinessPorts } from './ops-businesses.ts';
import { createSignupService, signupCapAlert, signupSettings } from './signup.ts';
import { devSecretStoreInUse, secretDeploymentRefusal, secretStoreFromConfig } from './stores.ts';
import { messagingConfigWarnings } from './template-ports.ts';

const config = loadConfig();
// fail at start, not silently per request: an unset proxy-hop count breaks the IP allow-list for every caller
assertApiProductionConfig();
const logger = createLogger({ clock: systemClock });
const log = logger.with({ tenantId: 'platform', correlationId: 'api-process' });
const db = new Database(config.db);

// Person sign-in (PADR-071) is served only when its keys are configured. Mail goes out over SMTP with TLS required
// (PADR-094, CRM_SMTP_*; production refuses to start without it); in development CRM_DEV_MAIL_FILE writes the code to a
// local file, and with neither set the mailer is the loud-failing one (outside production only).
// M17-21: every send noted for the operator console's delivery counts (never the address)
const recorded = configuredRecordedMailer(config, db, systemClock, (code) =>
  log.error('mail.delivery_record_failed', { error_code: code }),
);
const mailer = recorded.mailer;
const identity = config.identity
  ? createEmailCodeProvider({
      db,
      clock: systemClock,
      keys: config.identity,
      mailer,
      // an event code only: never the address or the code
      onMailFailure: (mailCode) =>
        log.error('identity.mail_failed', { error_code: 'mail_failed', cause_code: mailCode }),
    })
  : undefined;
// M11-15 (PADR-021): self-serve signup, served with the same keys and mailer as sign-in (a listed country without a
// locale pack stops the start). Failures are event codes and ids only, never the address or the clinic name.
const signup = config.identity
  ? createSignupService({
      db,
      clock: systemClock,
      mailer,
      keys: config.identity,
      settings: signupSettings(config),
      onMailFailure: (mailCode) =>
        log.error('signup.mail_failed', { error_code: 'mail_failed', cause_code: mailCode }),
      onCapReached: signupCapAlert(log, new MetricsRegistry(), systemClock),
      onProvisionFailure: (tenantId) =>
        log.error('signup.provision_failed', {
          error_code: 'provision_failed',
          ref_type: 'tenant',
          ref_id: tenantId,
        }),
    })
  : undefined;
if (config.devMailFile) log.warn('app.dev_mail_enabled'); // so it is visible in the log that this is a dev process

// Integration credentials (PADR-079 decision 10): AWS Secrets Manager, or the local-file store in development only (the
// config refuses it elsewhere), from the one shared place; without one adding a Unite connection answers 503.
const secrets = secretStoreFromConfig(config);
if (devSecretStoreInUse(config)) log.warn('app.dev_secrets_enabled');
// M15: the secrets in use must carry this deployment's id (src/app/secret-store-check.ts); else nothing would be found
const deploymentRefusal = await secretDeploymentRefusal(config, db, logger);
if (deploymentRefusal) {
  log.error('secrets.deployment_wrong', { reason_code: 'deployment_id_mismatch' });
  await db.close().catch(() => undefined);
  throw new Error(deploymentRefusal);
}

// WhatsApp needs the webhook address, the receiver and the secret store together: a half-set configuration is loud
for (const code of messagingConfigWarnings({
  publicBaseUrl: config.http.publicBaseUrl,
  webhookParkKey: config.http.webhookParkKey,
  secrets: secrets !== undefined,
}))
  log.warn('messaging.config_incomplete', { reason_code: code });

const { server } = composeApi({
  db,
  config,
  log,
  logger,
  clock: systemClock,
  ...(identity ? { identity } : {}),
  ...(signup ? { signup } : {}),
  // M17-07: the operator console makes businesses with the commands' own functions
  ...(config.identity
    ? {
        opsBusinesses: (invites: InviteService) =>
          opsBusinessPorts({ db, keys: config.identity as IdentityKeys, clock: systemClock, invites }),
      }
    : {}),
  ...(secrets ? { secrets } : {}),
  mailer,
  // the delivery notes still held are written after the last request and before the database closes
  onDrained: recorded.flush,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
// M12-20-F2 (review M3): the erasure key against the businesses' erasures, before the API takes a request. In production a key
// that fits no business, or a dropped key version, stops the start (src/app/erasure-key-check.ts); the old copies keep running
if (config.retention.fingerprintRootKey) {
  const key = await erasureKeyStartCheck(db, fingerprintKeys(config.retention.fingerprintRootKey), logger);
  if (key.refuse && config.production) {
    await db.close().catch(() => undefined);
    throw new Error(key.refuse);
  }
  if (key.refuse) log.warn('retention.erasure_key_unfit', { reason_code: 'fingerprint_key_wrong' });
}
await server.listen();
