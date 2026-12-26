// M15 C1: the AWS Secrets Manager store, run through the SecretStore contract and the failures that matter, over a local fake of
// the service (test/support/fake-aws.ts). No AWS account, no call to AWS, made-up keys only; the SDK may read no real credential
// or setting from this machine.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AwsSecretStore,
  DEPLOYMENT_TAG,
  ORPHAN_RECOVERY_DAYS,
  type SECRET_TIMING,
  TENANT_TAG,
} from '../src/platform/secrets/aws.ts';
import { isStored, newSecretRef, SecretError, type SecretRef } from '../src/platform/secrets/index.ts';
import { FAKE_CREDENTIALS, FakeAws } from './support/fake-aws.ts';
import { code, ONE, secretStoreContract, TWO } from './support/secret-store-contract.ts';

let fake: FakeAws;
const FAST = { callMs: 1_500, connectMs: 500, idleMs: 1_000, attempts: 3 };
const D = 'crm-test';
const store = (
  extra: { kmsKeyId?: string; timing?: Partial<typeof SECRET_TIMING>; deployment?: string } = {},
) =>
  new AwsSecretStore({
    region: 'ap-south-1',
    deployment: extra.deployment ?? D,
    endpoint: fake.endpoint,
    credentials: FAKE_CREDENTIALS,
    timing: extra.timing ?? FAST,
    ...(extra.kmsKeyId ? { kmsKeyId: extra.kmsKeyId } : {}),
  });

beforeAll(async () => {
  // nothing of this machine's AWS set-up may be read: no instance metadata, no profile, no shared files
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  process.env.AWS_CONFIG_FILE = '/nonexistent/crm-test-aws-config';
  process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/crm-test-aws-credentials';
  for (const k of [
    'AWS_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_ENDPOINT_URL',
  ])
    delete process.env[k];
  fake = await new FakeAws().start();
});
afterAll(async () => {
  await fake.stop();
});

const fresh = () => {
  fake.secrets.clear();
  fake.gone.clear();
  fake.clearFaults();
  fake.calls.length = 0;
  fake.pageSize = 100;
};

secretStoreContract('AWS Secrets Manager (local fake)', async () => {
  fresh();
  return store();
});

describe('the AWS store: what it sends', () => {
  it('names the secret by its reference and tags the tenant in the same create call, with the KMS key when one is named', async () => {
    fresh();
    const ref = await store({ kmsKeyId: 'alias/crm-secrets' }).put(
      ONE,
      'unite_connection',
      'synthetic-value',
    );
    expect(fake.calls).toEqual(['CreateSecret']); // no TagResource after it: never a moment without the tenant
    const held = fake.secrets.get(ref);
    expect(held?.tags).toEqual([
      { Key: TENANT_TAG, Value: ONE },
      { Key: DEPLOYMENT_TAG, Value: D },
    ]);
    expect(held?.kmsKeyId).toBe('alias/crm-secrets');
  });

  it('remove of a reference that holds nothing is not_found, though a forced delete would answer success', async () => {
    fresh();
    expect(await code(() => store().remove(newSecretRef('webhook_key')))).toBe('not_found');
    expect(fake.calls).toEqual(['DescribeSecret']);
  });

  it('a secret that waits for its deletion reads as not there', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'unite_connection', 'v');
    (fake.secrets.get(ref) as { deleted: boolean }).deleted = true;
    expect(await isStored(s, ref)).toBe(false);
    expect(await code(() => s.rotate(ref, 'w'))).toBe('not_found');
    expect(await code(() => s.putAt(ONE, ref, 'w'))).toBe('invalid');
  });

  it('an InvalidRequestException from DescribeSecret is an error, never "gone": nothing is deleted', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'unite_connection', 'v');
    fake.fail('DescribeSecret', 1, { status: 400, code: 'InvalidRequestException' });
    expect(await code(() => s.remove(ref))).toBe('unavailable');
    expect(fake.count('DeleteSecret')).toBe(0);
    // and a read that answers it, of a secret that is there, is an error too
    fake.fail('GetSecretValue', 1, { status: 400, code: 'InvalidRequestException' });
    expect(await code(() => s.reveal(ref))).toBe('unavailable');
    expect(await s.reveal(ref)).toBe('v');
  });
});

describe("another deployment's secrets in the same account (a restored copy, a recovery test)", () => {
  it('are never read, changed, listed or removed, and say so by their own code, never not_found', async () => {
    fresh();
    const theirs = await store({ deployment: 'crm-other' }).put(ONE, 'unite_connection', 'their-value');
    const s = store();
    const ours = await s.put(ONE, 'unite_connection', 'our-value');
    expect(await code(() => s.reveal(theirs))).toBe('secret_of_other_deployment');
    expect(await code(() => s.rotate(theirs, 'changed'))).toBe('secret_of_other_deployment');
    expect(await code(() => s.remove(theirs))).toBe('secret_of_other_deployment');
    expect(await code(() => isStored(s, theirs))).toBe('secret_of_other_deployment');
    expect(await s.removeRecoverable(ONE, theirs)).toBe(false);
    expect((await s.listOwn(ONE)).map((x) => x.ref)).toEqual([ours]);
    expect(await s.removeAllOf(ONE)).toBe(1);
    const held = fake.secrets.get(theirs);
    expect(held?.value).toBe('their-value');
    expect(held?.deleted).toBe(false);
    expect(fake.secrets.has(ours)).toBe(false);
  });
});

describe("another business's secret, when the caller names its business", () => {
  it('answers secret_of_other_business for reveal, rotate and remove, and stays', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'gallabox_keys', 'one-value');
    expect(await code(() => s.reveal(ref, TWO))).toBe('secret_of_other_business');
    expect(await code(() => s.rotate(ref, 'changed', TWO))).toBe('secret_of_other_business');
    expect(await code(() => s.remove(ref, TWO))).toBe('secret_of_other_business');
    expect(await s.reveal(ref, ONE)).toBe('one-value');
    await s.remove(ref, ONE);
    expect(fake.secrets.has(ref)).toBe(false);
  });
});

describe('the recoverable removal (the operator command only)', () => {
  it('sends a recovery window of 7 days, checks the tenant first, and leaves a normal removal immediate', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'gallabox_keys', 'v');
    expect(await s.removeRecoverable(TWO, ref)).toBe(false); // not that tenant's
    expect(fake.secrets.get(ref)?.deleted).toBe(false);
    expect(await s.removeRecoverable(ONE, ref)).toBe(true);
    expect(ORPHAN_RECOVERY_DAYS).toBe(7);
    expect(fake.secrets.get(ref)).toMatchObject({ deleted: true, recoveryDays: 7 });
    expect(await isStored(s, ref)).toBe(false);
    const other = await s.put(ONE, 'gallabox_keys', 'w');
    await s.remove(other);
    expect(fake.secrets.has(other)).toBe(false); // forced, no window
  });
});

describe('the AWS store when AWS is slow, hangs or throttles', () => {
  it('a slow answer within the deadline is fine', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'unite_connection', 'slow-but-there');
    fake.fail('GetSecretValue', 1, 300);
    expect(await s.reveal(ref)).toBe('slow-but-there');
  });

  it('a hanging service ends at the one deadline, retries included, as unavailable and never as "not there"', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'unite_connection', 'v');
    fake.fail('GetSecretValue', 10, 'hang');
    const began = performance.now();
    expect(await code(() => s.reveal(ref))).toBe('unavailable');
    const took = performance.now() - began;
    expect(took).toBeGreaterThanOrEqual(FAST.callMs - 50);
    expect(took).toBeLessThan(FAST.callMs + 1_000);
    fake.fail('GetSecretValue', 10, 'hang');
    expect(await code(() => isStored(s, ref))).toBe('unavailable');
  });

  it('throttling is retried a few times; beyond that it is unavailable', async () => {
    fresh();
    const s = store({ timing: { ...FAST, callMs: 5_000 } });
    const ref = await s.put(ONE, 'unite_connection', 'after-throttling');
    fake.fail('GetSecretValue', 2, { status: 400, code: 'ThrottlingException' });
    expect(await s.reveal(ref)).toBe('after-throttling');
    expect(fake.count('GetSecretValue')).toBe(3);
    fake.fail('GetSecretValue', 3, { status: 400, code: 'ThrottlingException' });
    expect(await code(() => s.reveal(ref))).toBe('unavailable');
    expect(fake.count('GetSecretValue')).toBe(6); // 3 tries, no more
  });

  it('a service error is unavailable, also for remove: never not_found', async () => {
    fresh();
    const s = store();
    const ref = await s.put(ONE, 'unite_connection', 'v');
    fake.fail('DescribeSecret', 3, { status: 500, code: 'InternalServiceError' });
    expect(await code(() => s.remove(ref))).toBe('unavailable');
    expect(await s.reveal(ref)).toBe('v');
  });
});

describe('removeAllOf on AWS: every page, the whole tag, already gone is fine', () => {
  it('reads every page before it deletes; a page that fails is an error and nothing is deleted', async () => {
    fresh();
    fake.pageSize = 2;
    const s = store();
    for (let i = 0; i < 5; i++) await s.put(ONE, 'unite_connection', `v${i}`);
    fake.fail('ListSecrets', 3, { status: 500, code: 'InternalServiceError' }, 1); // page 2 fails, every retry too
    expect(await code(() => s.removeAllOf(ONE))).toBe('unavailable');
    expect(fake.secrets.size).toBe(5);
    expect(fake.count('DeleteSecret')).toBe(0);
    // the operator's "run delete again" then takes all, over three pages
    expect(await s.removeAllOf(ONE)).toBe(5);
    expect(fake.secrets.size).toBe(0);
  });

  it("only the tenant's own whole tag counts: a tag value or key that only starts alike, and another tenant, stay", async () => {
    fresh();
    const s = store();
    const mine = [await s.put(ONE, 'unite_connection', 'a'), await s.put(ONE, 'webhook_key', 'b')];
    const theirs = await s.put(TWO, 'unite_connection', 'c');
    const lookalikes = {
      [newSecretRef('unite_connection')]: [{ Key: TENANT_TAG, Value: `${ONE}0` }],
      [newSecretRef('unite_connection')]: [{ Key: `${TENANT_TAG}-old`, Value: ONE }],
      [newSecretRef('unite_connection')]: [
        { Key: `${TENANT_TAG}-old`, Value: ONE.slice(0, -1) },
        { Key: 'other', Value: ONE },
      ],
    };
    for (const [name, tags] of Object.entries(lookalikes))
      fake.secrets.set(name, { name, value: 'x', tags, kmsKeyId: undefined, deleted: false });
    // a secret that is not a reference of ours, with the right tag, stays too
    fake.secrets.set('platform/erasure-key', {
      name: 'platform/erasure-key',
      value: 'x',
      tags: [{ Key: TENANT_TAG, Value: ONE }],
      kmsKeyId: undefined,
      deleted: false,
    });
    expect(await s.removeAllOf(ONE)).toBe(2);
    for (const ref of mine) expect(fake.secrets.has(ref)).toBe(false);
    expect(await s.reveal(theirs)).toBe('c');
    for (const name of Object.keys(lookalikes)) expect(fake.secrets.has(name)).toBe(true);
    expect(fake.secrets.has('platform/erasure-key')).toBe(true);
  });

  it('a secret the list still shows but that is already gone is not counted, so a second run answers 0', async () => {
    fresh();
    const s = store();
    const [a, b] = [await s.put(ONE, 'unite_connection', 'a'), await s.put(ONE, 'unite_connection', 'b')];
    await s.remove(a);
    fake.staleList = true; // the list "might not reflect changes from the last five minutes"
    expect(await s.removeAllOf(ONE)).toBe(1);
    expect(fake.secrets.has(b)).toBe(false);
    expect(await s.removeAllOf(ONE)).toBe(0);
  });
});

describe('nothing of a secret leaves in an error', () => {
  it('no value, reference or tenant id in the message, the cause or the error as JSON', async () => {
    fresh();
    const s = store();
    const value = 'synthetic-secret-value-0420';
    const ref = await s.put(ONE, 'unite_connection', value);
    const errors: unknown[] = [];
    fake.fail('GetSecretValue', 3, { status: 500, code: 'InternalServiceError' });
    errors.push(await s.reveal(ref).catch((e: unknown) => e));
    fake.fail('PutSecretValue', 10, 'hang');
    errors.push(await s.rotate(ref, value).catch((e: unknown) => e));
    fake.fail('ListSecrets', 3, { status: 500, code: 'InternalServiceError' });
    errors.push(await s.removeAllOf(ONE).catch((e: unknown) => e));
    errors.push(await s.putAt(ONE, ref, value).catch((e: unknown) => e));
    for (const e of errors) {
      expect(e).toBeInstanceOf(SecretError);
      const text = `${String(e)} ${(e as Error).stack ?? ''} ${JSON.stringify(e)} ${String((e as Error).cause ?? '')}`;
      for (const secretish of [value, ref, ONE]) expect(text).not.toContain(secretish);
      expect((e as Error).cause).toBeUndefined();
    }
    expect(errors.map((e) => (e as SecretError).code)).toEqual([
      'unavailable',
      'unavailable',
      'unavailable',
      'invalid',
    ]);
  });

  it('a malformed reference is refused before any call', async () => {
    fresh();
    expect(await code(() => store().reveal('../../x' as SecretRef))).toBe('not_found');
    expect(fake.calls).toEqual([]);
  });
});
