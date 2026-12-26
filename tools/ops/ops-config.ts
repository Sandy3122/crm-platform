// The one way an operator command in tools/ops reads its configuration (M12-29-F2). Without CRM_DB_HOST, CRM_DB_NAME and
// CRM_DB_PASSWORD `loadConfig` means localhost, crm_dev and no password, so a command started on a machine with a tunnel or a
// local database of that name would work on the wrong one without a word. In production this refuses a missing or blank
// setting (naming it, never a value) and then says on stderr which host and database the command works on, never the password.
// Development and tests are unchanged. test/ops-config.test.ts checks that every command here uses it.
import {
  assertProductionDatabase,
  type Config,
  isProductionEnv,
  loadConfig,
} from '../../src/platform/config/index.ts';

export function loadOpsConfig(
  env: NodeJS.ProcessEnv = process.env,
  say: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Config {
  assertProductionDatabase(env);
  const config = loadConfig(env);
  if (isProductionEnv(env)) say(`ops: database ${config.db.database} on ${config.db.host}:${config.db.port}`);
  return config;
}
