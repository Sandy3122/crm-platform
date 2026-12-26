// M15 C1/C2: the settings of the AWS stores, and the ONE place every process takes its stores from (src/app/stores.ts).
// No network: building a store makes no call. Made-up values only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { devSecretStoreInUse, filesFromConfig, secretStoreFromConfig } from '../src/app/stores.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { AwsSecretStore } from '../src/platform/secrets/aws.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';

const KEY = randomBytes(32).toString('base64');
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ NODE_ENV: 'test', ...extra });
const refusal = (e: NodeJS.ProcessEnv): string => {
  try {
    loadConfig(e);
  } catch (err) {
    return (err as Error).message;
  }
  return 'accepted';
};

describe('the AWS store settings', () => {
  it('without the new settings everything is as before: no AWS store, the local folder and the dev store as set', () => {
    const c = loadConfig(
      env({ FILES_ROOT: '/tmp/crm-files', FILES_ENCRYPTION_KEY: KEY, CRM_DEV_SECRETS_DIR: '/tmp/s' }),
    );
    expect(c.secretStore).toBeUndefined();
    expect(c.files?.root).toBe('/tmp/crm-files');
    expect(c.files?.s3).toBeUndefined();
    expect(secretStoreFromConfig(c)).toBeInstanceOf(LocalFileSecretStore);
    expect(devSecretStoreInUse(c)).toBe(true);
    const none = loadConfig(env({}));
    expect(none.files).toBeUndefined();
    expect(filesFromConfig(none)).toBeUndefined();
    expect(secretStoreFromConfig(none)).toBeUndefined();
  });

  it('production takes the bucket and Secrets Manager, and still refuses FILES_ROOT and CRM_DEV_SECRETS_DIR', () => {
    const aws = {
      NODE_ENV: 'production',
      CRM_AWS_REGION: 'ap-south-1',
      CRM_FILES_S3_BUCKET: 'crm-files-nonprod',
      FILES_ENCRYPTION_KEY: KEY,
      CRM_SECRET_STORE: 'aws',
      CRM_SECRETS_KMS_KEY_ID: 'alias/crm-secrets',
      CRM_DEPLOYMENT_ID: 'deploy-a1',
    };
    const c = loadConfig(aws);
    expect(c.files?.s3).toEqual({
      bucket: 'crm-files-nonprod',
      region: 'ap-south-1',
      deployment: 'deploy-a1',
    });
    expect(c.secretStore).toEqual({
      kind: 'aws',
      region: 'ap-south-1',
      kmsKeyId: 'alias/crm-secrets',
      deployment: 'deploy-a1',
    });
    expect(secretStoreFromConfig(c)).toBeInstanceOf(AwsSecretStore);
    expect(devSecretStoreInUse(c)).toBe(false);
    expect(filesFromConfig(c)).toBeDefined();
    // one store per configuration: every caller in the process gets the same one
    expect(filesFromConfig(c)).toBe(filesFromConfig(c));
    expect(secretStoreFromConfig(c)).toBe(secretStoreFromConfig(c));
    expect(refusal({ NODE_ENV: 'production', FILES_ROOT: '/tmp/f', FILES_ENCRYPTION_KEY: KEY })).toMatch(
      /FILES_ROOT/,
    );
    expect(refusal({ NODE_ENV: 'production', CRM_DEV_SECRETS_DIR: '/tmp/s' })).toMatch(/CRM_DEV_SECRETS_DIR/);
  });

  it.each([
    ['the secret store without a region', { CRM_SECRET_STORE: 'aws' }, /CRM_AWS_REGION/],
    [
      'the bucket without a region',
      { CRM_FILES_S3_BUCKET: 'crm-files', FILES_ENCRYPTION_KEY: KEY },
      /CRM_AWS_REGION/,
    ],
    [
      'a region that is no region',
      { CRM_SECRET_STORE: 'aws', CRM_AWS_REGION: 'Mumbai please' },
      /CRM_AWS_REGION/,
    ],
    ['an unknown secret store', { CRM_SECRET_STORE: 'vault-xyz' }, /CRM_SECRET_STORE/],
    [
      'both secret stores',
      { CRM_SECRET_STORE: 'aws', CRM_AWS_REGION: 'ap-south-1', CRM_DEV_SECRETS_DIR: '/tmp/s' },
      /CRM_DEV_SECRETS_DIR/,
    ],
    [
      'the secret store without its deployment',
      { CRM_SECRET_STORE: 'aws', CRM_AWS_REGION: 'ap-south-1' },
      /CRM_DEPLOYMENT_ID/,
    ],
    [
      'the bucket with a deployment that is no name',
      {
        CRM_FILES_S3_BUCKET: 'crm-files',
        FILES_ENCRYPTION_KEY: KEY,
        CRM_AWS_REGION: 'ap-south-1',
        CRM_DEPLOYMENT_ID: 'bad/../other',
      },
      /CRM_DEPLOYMENT_ID/,
    ],
    ['a KMS key without the AWS store', { CRM_SECRETS_KMS_KEY_ID: 'alias/x' }, /CRM_SECRETS_KMS_KEY_ID/],
    [
      'both files places',
      {
        CRM_FILES_S3_BUCKET: 'crm-files',
        FILES_ROOT: '/tmp/f',
        FILES_ENCRYPTION_KEY: KEY,
        CRM_AWS_REGION: 'ap-south-1',
      },
      /FILES_ROOT/,
    ],
    [
      'the bucket without the files key',
      { CRM_FILES_S3_BUCKET: 'crm-files', CRM_AWS_REGION: 'ap-south-1' },
      /FILES_ENCRYPTION_KEY/,
    ],
    [
      'a bucket name S3 does not allow',
      { CRM_FILES_S3_BUCKET: 'Secret_Bucket.Name', FILES_ENCRYPTION_KEY: KEY, CRM_AWS_REGION: 'ap-south-1' },
      /CRM_FILES_S3_BUCKET/,
    ],
    [
      'a short files key with the bucket',
      {
        CRM_FILES_S3_BUCKET: 'crm-files',
        FILES_ENCRYPTION_KEY: randomBytes(16).toString('base64'),
        CRM_AWS_REGION: 'ap-south-1',
      },
      /FILES_ENCRYPTION_KEY/,
    ],
  ])('refuses %s at start, naming the setting and never its value', (_name, extra, names) => {
    const message = refusal(env(extra as Record<string, string>));
    expect(message).toMatch(names);
    for (const [k, v] of Object.entries(extra))
      if (!['aws'].includes(v) && v.length > 3) expect(message, k).not.toContain(v);
  });
});

describe('one place for the stores', () => {
  const root = join(import.meta.dirname, '..');
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  const USERS = [
    'src/app/main.ts',
    'src/app/worker.ts',
    'src/app/compose.ts',
    'tools/ops/offboard-tenant.ts',
    'tools/ops/restore-tenant.ts',
    'tools/ops/move-connections.ts',
    'tools/ops/secret-orphans.ts',
  ];

  it('the API, the worker and the operator tools take their stores from src/app/stores.ts and build none themselves', () => {
    for (const rel of USERS) {
      const text = read(rel);
      expect(text, rel).toMatch(/from '(\.\/|\.\.\/\.\.\/src\/app\/)stores\.ts'/);
      expect(text, rel).not.toMatch(
        /new (LocalFileSecretStore|AwsSecretStore|S3FilesAdapter|LocalDiskAdapter)\b|createFiles\(/,
      );
    }
  });
});
