// M15 C2: the S3 place for files, run through the files contract (beside the local disk) and the failures that matter, over a
// local fake of S3 (test/support/fake-aws.ts). No AWS account, no call to AWS, made-up keys only.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFiles, FilesError } from '../src/platform/files/index.ts';
import { type FILES_TIMING, S3FilesAdapter } from '../src/platform/files/s3.ts';
import { FAKE_CREDENTIALS, FakeAws } from './support/fake-aws.ts';
import { filesContract } from './support/files-contract.ts';

let fake: FakeAws;
let dir: string;
const PART = 256 * 1024; // S3 wants 5 MiB but for the last part; the fake does not, so the tests stay small
const FAST = { callMs: 1_500, partMs: 1_500, headMs: 1_500, connectMs: 500, idleMs: 800, attempts: 3 };
const D = 'crm-test'; // the deployment: every object name starts with it
const adapter = (timing: Partial<typeof FILES_TIMING> = FAST, deployment = D) =>
  new S3FilesAdapter({
    bucket: 'crm-files-test',
    region: 'ap-south-1',
    deployment,
    endpoint: fake.endpoint,
    credentials: FAKE_CREDENTIALS,
    timing,
    partBytes: PART,
  });
const key = randomBytes(32);
const s3Files = (timing?: Partial<typeof FILES_TIMING>) =>
  createFiles({ adapter: adapter(timing), encryptionKey: key });

beforeAll(async () => {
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
  dir = mkdtempSync(join(tmpdir(), 'crm-files-contract-'));
});
afterAll(async () => {
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

const fresh = () => {
  fake.clearFaults();
  fake.calls.length = 0;
  fake.pageSize = 1_000;
};
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: unknown) =>
      e instanceof FilesError ? `${e.code}${e.errno ? `:${e.errno}` : ''}` : `other: ${String(e)}`,
  );

filesContract('local disk', async () => createFiles({ dir, encryptionKey: key }), 4 * PART);
filesContract(
  'S3 (local fake)',
  async () => {
    fresh();
    return s3Files();
  },
  4 * PART,
);

describe('S3: how a file is written', () => {
  it('a file up to one part is one PutObject; a larger one a multipart upload, completed, with nothing left open', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    await f.put(t, 'small.json', Buffer.from('synthetic'));
    expect(fake.calls).toEqual(['PutObject']);
    fake.calls.length = 0;
    const big = randomBytes(3 * PART + 1000);
    await f.put(t, 'big.bin', big);
    expect(fake.calls[0]).toBe('CreateMultipartUpload');
    expect(fake.count('UploadPart')).toBe(4);
    expect(fake.calls.at(-1)).toBe('CompleteMultipartUpload');
    expect(fake.uploads.size).toBe(0);
    expect((await f.get(t, 'big.bin')).equals(big)).toBe(true);
  });

  it('a part that keeps failing aborts the upload: an error, no object and no open upload', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    fake.fail('UploadPart', 3, { status: 500, code: 'InternalError' }, 1);
    expect(await codeOf(f.put(t, 'big.bin', randomBytes(3 * PART)))).toBe('storage');
    expect(fake.count('AbortMultipartUpload')).toBe(1);
    expect(fake.uploads.size).toBe(0);
    expect(await codeOf(f.get(t, 'big.bin'))).toBe('not_found');
  });

  it('throttling is retried a few times', async () => {
    fresh();
    const f = s3Files({ ...FAST, partMs: 5_000 });
    const t = randomUUID();
    fake.fail('PutObject', 2, { status: 503, code: 'SlowDown' });
    await f.put(t, 'a.json', Buffer.from('after throttling'));
    expect(fake.count('PutObject')).toBe(3);
    expect((await f.get(t, 'a.json')).toString()).toBe('after throttling');
  });
});

describe('S3: a timeout or a failure is never "not found"', () => {
  it('a hanging read ends at its deadline, retries included, as a storage error (ETIMEDOUT)', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    await f.put(t, 'a.json', Buffer.from('x'));
    fake.fail('GetObject', 10, 'hang');
    const began = performance.now();
    expect(await codeOf(f.get(t, 'a.json'))).toBe('storage:ETIMEDOUT');
    expect(performance.now() - began).toBeLessThan(FAST.headMs + 1_000);
  });

  it('a large body that stops moving is cut by the idle limit, as a storage error', async () => {
    fresh();
    const f = s3Files({ ...FAST, headMs: 5_000 });
    const t = randomUUID();
    await f.put(t, 'big.bin', randomBytes(2 * PART));
    fake.stallGets = 3;
    const began = performance.now();
    expect(await codeOf(f.get(t, 'big.bin'))).toMatch(/^storage/);
    expect(performance.now() - began).toBeLessThan(5_000);
  });

  it('a service error on a read, a list or a removal is a storage error', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    await f.put(t, 'a.json', Buffer.from('x'));
    fake.fail('GetObject', 3, { status: 500, code: 'InternalError' });
    expect(await codeOf(f.get(t, 'a.json'))).toBe('storage');
    fake.fail('ListObjectsV2', 3, { status: 500, code: 'InternalError' });
    expect(await codeOf(f.list(t))).toBe('storage');
    fake.fail('GetObject', 1, { status: 403, code: 'AccessDenied' });
    expect(await codeOf(f.get(t, 'a.json'))).toBe('storage');
    expect((await f.get(t, 'a.json')).toString()).toBe('x');
  });
});

describe('S3: removing leaves no old version behind', () => {
  it('delete removes every version of exactly that name, and nothing of a name that only starts alike', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    await f.put(t, 'k/a.json', Buffer.from('1'));
    await f.put(t, 'k/a.json', Buffer.from('2'));
    await f.put(t, 'k/a.json.bak', Buffer.from('kept'));
    expect(fake.versionsUnder(`${D}/${t}/k/a.json`)).toBe(3);
    await f.delete(t, 'k/a.json');
    expect(fake.objects.has(`${D}/${t}/k/a.json`)).toBe(false);
    expect((await f.get(t, 'k/a.json.bak')).toString()).toBe('kept');
  });

  it('deleteAll takes every version, delete marker and unfinished upload of the tenant, over many pages; others stay', async () => {
    fresh();
    fake.pageSize = 2;
    const f = s3Files();
    const t = randomUUID();
    const neighbour = `${t.slice(0, -1)}${t.endsWith('0') ? '1' : '0'}`; // differs in the last character only
    for (let i = 0; i < 5; i++) {
      await f.put(t, `exports/x/f${i}.jsonl`, Buffer.from(`v1-${i}`));
      await f.put(t, `exports/x/f${i}.jsonl`, Buffer.from(`v2-${i}`));
    }
    fake.objects.set(`${D}/${t}/exports/old.jsonl`, [{ versionId: 'dm1', body: null }]); // a delete marker
    fake.addUnfinishedUpload(`${D}/${t}/exports/y/contacts.jsonl`);
    fake.addUnfinishedUpload(`${D}/${t}/exports/y/deals.jsonl`);
    fake.addUnfinishedUpload(`${D}/${t}/exports/y/tasks.jsonl`);
    await f.put(neighbour, 'exports/x/f0.jsonl', Buffer.from('neighbour'));
    fake.addUnfinishedUpload(`${D}/${neighbour}/exports/z/contacts.jsonl`);

    expect(await f.deleteAll(t)).toBe(5);
    expect(fake.versionsUnder(`${D}/${t}/`)).toBe(0);
    expect([...fake.uploads.values()].map((u) => u.key)).toEqual([
      `${D}/${neighbour}/exports/z/contacts.jsonl`,
    ]);
    expect((await f.get(neighbour, 'exports/x/f0.jsonl')).toString()).toBe('neighbour');
    expect(await f.deleteAll(t)).toBe(0);
  });

  it('a page that fails half way is an error, never "nothing there"; the next run takes the rest', async () => {
    fresh();
    fake.pageSize = 2;
    const f = s3Files();
    const t = randomUUID();
    for (let i = 0; i < 6; i++) await f.put(t, `f${i}.json`, Buffer.from(String(i)));
    fake.fail('ListObjectVersions', 3, { status: 500, code: 'InternalError' }, 1);
    expect(await codeOf(f.deleteAll(t))).toBe('storage');
    expect(fake.versionsUnder(`${D}/${t}/`)).toBeGreaterThan(0);
    expect(await f.deleteAll(t)).toBeGreaterThan(0);
    expect(fake.versionsUnder(`${D}/${t}/`)).toBe(0);
  });

  it("another deployment's files in the same bucket are never listed, read or removed", async () => {
    fresh();
    const t = randomUUID();
    const ours = createFiles({ adapter: adapter(FAST), encryptionKey: key });
    const theirs = createFiles({ adapter: adapter(FAST, 'crm-other'), encryptionKey: key });
    await theirs.put(t, 'exports/x/a.jsonl', Buffer.from('theirs'));
    await ours.put(t, 'exports/x/b.jsonl', Buffer.from('ours'));
    expect(fake.versionsUnder(`crm-other/${t}/`)).toBe(1);
    expect(await codeOf(ours.get(t, 'exports/x/a.jsonl'))).toBe('not_found');
    expect(await ours.deleteAll(t)).toBe(1);
    expect(fake.versionsUnder(`${D}/${t}/`)).toBe(0);
    expect((await theirs.get(t, 'exports/x/a.jsonl')).toString()).toBe('theirs');
  });

  it('a version that is already gone is fine; any other refused deletion is an error', async () => {
    fresh();
    const a = adapter();
    const t = randomUUID();
    await a.write(
      `${t}/a.json`,
      (async function* () {
        yield Buffer.from('x');
      })(),
    );
    await a.removeTenant(t);
    await a.removeTenant(t); // nothing there: no error
    expect(await codeOf(a.removeTenant(''))).toBe('invalid_tenant');
    expect(await codeOf(a.removeTenant(t.slice(0, 8)))).toBe('invalid_tenant');
  });
});

describe('S3: nothing of a file leaves in an error', () => {
  it('no tenant id, key or byte in the message, the cause or the error as JSON', async () => {
    fresh();
    const f = s3Files();
    const t = randomUUID();
    const content = Buffer.from('SYNTHETIC-CONTENT-MARKER');
    await f.put(t, 'exports/secret-name/contacts.jsonl', content);
    const errors: unknown[] = [];
    fake.fail('GetObject', 3, { status: 500, code: 'InternalError' });
    errors.push(await f.get(t, 'exports/secret-name/contacts.jsonl').catch((e: unknown) => e));
    fake.fail('GetObject', 10, 'hang');
    errors.push(await f.get(t, 'exports/secret-name/contacts.jsonl').catch((e: unknown) => e));
    fake.fail('ListObjectVersions', 3, { status: 500, code: 'InternalError' });
    errors.push(await f.delete(t, 'exports/secret-name/contacts.jsonl').catch((e: unknown) => e));
    fake.fail('PutObject', 3, { status: 500, code: 'InternalError' });
    errors.push(await f.put(t, 'exports/secret-name/x.jsonl', content).catch((e: unknown) => e));
    for (const e of errors) {
      expect(e).toBeInstanceOf(FilesError);
      const text = `${String(e)} ${(e as Error).stack ?? ''} ${JSON.stringify(e)}`;
      for (const s of [t, 'secret-name', 'SYNTHETIC-CONTENT-MARKER']) expect(text).not.toContain(s);
      expect((e as Error).cause).toBeUndefined();
    }
  });
});
