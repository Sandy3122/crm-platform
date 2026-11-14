// Composition root for the API process: builds the API (`compose.ts`), starts it, then stops it cleanly on SIGTERM or
// SIGINT (rolling deploys send SIGTERM).

import { systemClock } from '../platform/clock/index.ts';
import { loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { createEmailCodeProvider } from '../platform/identity/index.ts';
import { createLogger } from '../platform/log/index.ts';
import { unconfiguredMailer } from '../platform/mail/index.ts';
import { composeApi } from './compose.ts';
import { createDevFileMailer } from './dev-mail.ts';

const config = loadConfig();
const logger = createLogger({ clock: systemClock });
const log = logger.with({ tenantId: 'platform', correlationId: 'api-process' });
const db = new Database(config.db);

// Person sign-in (PADR-071) is served only when its keys are configured. Until the real mail sender exists (first
// deployment) the mailer is the loud-failing one; in development CRM_DEV_MAIL_FILE writes the code to a local file.
const identity = config.identity
  ? createEmailCodeProvider({
      db,
      clock: systemClock,
      keys: config.identity,
      mailer: config.devMailFile ? createDevFileMailer(config.devMailFile) : unconfiguredMailer,
      // an event code only: never the address or the code
      onMailFailure: () => log.error('identity.mail_failed', { error_code: 'mail_failed' }),
    })
  : undefined;
if (config.devMailFile) log.warn('app.dev_mail_enabled'); // so it is visible in the log that this is a dev process

const { server } = composeApi({
  db,
  config,
  log,
  logger,
  clock: systemClock,
  ...(identity ? { identity } : {}),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
await server.listen();
