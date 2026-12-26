// The ONE place that turns the configuration into the deployment's files helper and secret store (M15 C1/C2). The API
// (main.ts, compose.ts), the worker (worker.ts) and the operator tools (offboard-tenant, restore-tenant, move-connections) all
// take theirs from here, so they can never use different stores: an offboarding that looked in another store than the one
// the API wrote to would answer "0 removed" and nobody would notice.
//
//  * Files: the S3 bucket (CRM_FILES_S3_BUCKET) or the local folder (FILES_ROOT, development and tests only), with
//    FILES_ENCRYPTION_KEY; neither = no files helper, as before.
//  * Secrets: AWS Secrets Manager (CRM_SECRET_STORE=aws) or the local file store (CRM_DEV_SECRETS_DIR, development and tests
//    only); neither = no secret store, as before.
// The configuration has already refused a wrong or half-set combination (src/platform/config). One instance per process and
// configuration: asking twice gives the same store, so a process holds one AWS client of each kind.
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import { createFiles, type Files } from '../platform/files/index.ts';
import { S3FilesAdapter } from '../platform/files/s3.ts';
import type { Logger } from '../platform/log/index.ts';
import { AwsSecretStore } from '../platform/secrets/aws.ts';
import { LocalFileSecretStore, type SecretStore } from '../platform/secrets/index.ts';
import { secretStoreStartCheck } from './secret-store-check.ts';

const filesMade = new WeakMap<object, Files>();
const secretsMade = new WeakMap<object, SecretStore>();

/** The deployment's files helper; undefined when no files place is configured. */
export function filesFromConfig(config: Pick<Config, 'files'>): Files | undefined {
  const f = config.files;
  if (!f) return undefined;
  let made = filesMade.get(f);
  if (!made) {
    made = f.s3
      ? createFiles({
          adapter: new S3FilesAdapter({
            bucket: f.s3.bucket,
            region: f.s3.region,
            deployment: f.s3.deployment,
          }),
          encryptionKey: f.encryptionKey,
        })
      : createFiles({ dir: f.root, encryptionKey: f.encryptionKey });
    filesMade.set(f, made);
  }
  return made;
}

/** The deployment's secret store; undefined when none is configured. */
export function secretStoreFromConfig(
  config: Pick<Config, 'secretStore' | 'devSecrets'>,
): SecretStore | undefined {
  const key = config.secretStore ?? config.devSecrets;
  if (!key) return undefined;
  let made = secretsMade.get(key);
  if (!made) {
    if (config.secretStore) {
      made = new AwsSecretStore({
        region: config.secretStore.region,
        kmsKeyId: config.secretStore.kmsKeyId,
        deployment: config.secretStore.deployment,
      });
    } else if (config.devSecrets) {
      made = new LocalFileSecretStore(config.devSecrets.dir, { NODE_ENV: config.devSecrets.nodeEnv });
    } else return undefined;
    secretsMade.set(key, made);
  }
  return made;
}

/** Whether the secret store is the development file store (the API and the worker say so in their log). */
export function devSecretStoreInUse(config: Pick<Config, 'secretStore' | 'devSecrets'>): boolean {
  return !config.secretStore && config.devSecrets !== undefined;
}

/**
 * M15 re-audit: the start check of the API, the worker and every operations command that uses the secret store
 * (src/app/secret-store-check.ts). A reason to refuse (names the setting), or undefined. Only with the AWS store.
 */
export async function secretDeploymentRefusal(
  config: Config,
  db: Database,
  logger: Logger,
): Promise<string | undefined> {
  const store = secretStoreFromConfig(config);
  if (!(store instanceof AwsSecretStore)) return undefined;
  return (await secretStoreStartCheck(db, store, logger)).refuse;
}
