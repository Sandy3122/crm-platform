// The S3 place for the encrypted bytes (M15 C2): an S3FilesAdapter behind FilesAdapter (adapter.ts). The files helper (index.ts)
// has already checked the tenant and the key and encrypted the bytes; this file only moves opaque ciphertext under the object
// name `<deployment>/<tenantId>/<key>`, in one private bucket. The deployment (CRM_DEPLOYMENT_ID) comes first, so a restored copy
// or a recovery test pointed at the same bucket never lists, reads or removes production's files: every name it makes, lists
// and deletes starts with its own deployment. One bucket per environment stays the rule (docs/runbooks/deploy-release.md).
//
//  * write: one PutObject for a file up to one part, else a multipart upload of PART_BYTES parts, one part in memory at a time
//    (8 MiB; S3 wants at least 5 MiB but for the last). Both are atomic: a reader sees the old object or the new one. A failed
//    multipart upload is aborted, so no part is left behind; what an abort could not reach goes with `removeTenant`.
//  * read: GetObject. A missing object is FilesError('not_found'), and nothing else is: a timeout, a refusal or any other
//    failure is FilesError('storage'), ETIMEDOUT for a timeout. Only the time to the first byte has a deadline; the body then
//    goes by the idle limit, so a large file may take as long as it keeps moving.
//  * remove: every version of exactly that name (and its delete markers), so a removed file does not stay as an old version in
//    a versioned bucket (the end date of export files, M12-20-F4, must not depend on the bucket's lifecycle alone). Removing
//    a missing object is not an error.
//  * list: ListObjectsV2 with the prefix, every page. The prefix always starts with `<tenantId>/` and a tenant id is a whole
//    UUID, so another tenant's names can never match.
//  * removeTenant: every unfinished multipart upload under `<tenantId>/` is aborted, then every version and delete marker there
//    is deleted, page by page. A page or a deletion that fails is an error, never "nothing there".
//  * One hard deadline per call (../deadline.ts) covering every retry, short connection limits, few retries.
//  * No error, cause or log carries an object name, a tenant id or a byte: every failure becomes a FilesError with a code only,
//    and the SDK's own logger is silenced.
//
// Read in the installed SDK (3.1197.0) types on 2026-12-26; NOT tried against AWS. [CHECK] in the AWS documentation before use:
//  - the role needs s3:ListBucket on the bucket, or GetObject of a missing object answers 403 instead of 404 (then a missing
//    export file would read as a storage error, which is safe but wrong);
//  - multipart with CRC32: CreateMultipartUpload names the algorithm, each part sends its checksum, the completion lists them;
//  - ListObjectVersions on a bucket that is not versioned (versions with id "null"), and DeleteObjects with those ids;
//  - the IAM policy: s3:PutObject, GetObject, DeleteObject, DeleteObjectVersion, ListBucket, ListBucketVersions,
//    ListBucketMultipartUploads, AbortMultipartUpload on this bucket only, and the KMS key of the bucket's default encryption.
import {
  AbortMultipartUploadCommand,
  type CompletedPart,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type ObjectIdentifier,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { DeadlineExceeded, withDeadline } from '../deadline.ts';
import { isUuid } from '../ids.ts';
import type { FilesAdapter } from './adapter.ts';
import { asFilesError, FilesError } from './errors.ts';

/** Limits of the calls. A whole export file may take long; each call does not. */
export const FILES_TIMING = {
  /** a small call (a list page, a deletion, starting, finishing or aborting an upload), every retry included */
  callMs: 30_000,
  /** one part, or a whole small file, every retry included */
  partMs: 300_000,
  /** a read until its first byte; the body then goes by the idle limit */
  headMs: 30_000,
  /** to open a connection */
  connectMs: 3_000,
  /** a connection that moves nothing for this long is closed (also while a large body streams) */
  idleMs: 30_000,
  /** tries in all (the first and two retries) */
  attempts: 3,
};

export const PART_BYTES = 8 * 1024 * 1024;
/** S3's limit of parts in one upload */
const MAX_PARTS = 10_000;
/** pages of 1,000 names: far beyond any tenant, and it stops a store that never ends its list */
const MAX_PAGES = 100_000;

export interface S3FilesAdapterOptions {
  bucket: string;
  region: string;
  /** CRM_DEPLOYMENT_ID (letters, digits, dashes): the first part of every object name */
  deployment: string;
  /** tests only: a local stand-in for the service (path-style addresses) */
  endpoint?: string | undefined;
  /** tests only: made-up keys. Absent = the SDK's default chain (the task role on ECS) */
  credentials?: { accessKeyId: string; secretAccessKey: string } | undefined;
  /** tests only: shorter limits and smaller parts */
  timing?: Partial<typeof FILES_TIMING> | undefined;
  partBytes?: number | undefined;
}

const SILENT = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

const nameOf = (e: unknown): string | undefined => {
  const n = (e as { name?: unknown } | null)?.name;
  return typeof n === 'string' ? n : undefined;
};

/** Any failure as a FilesError with a code only; a timeout is ETIMEDOUT, never not-found. */
function storage(e: unknown): FilesError {
  if (e instanceof FilesError) return e;
  if (e instanceof DeadlineExceeded || nameOf(e) === 'TimeoutError')
    return new FilesError('storage', 'ETIMEDOUT');
  return asFilesError(e);
}

/** The body in parts of exactly `size` bytes, the last one shorter. An empty body gives no part. */
async function* inParts(body: AsyncIterable<Buffer | Uint8Array>, size: number): AsyncGenerator<Buffer> {
  let held: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    let chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
    while (chunk.length > 0) {
      const take = Math.min(size - n, chunk.length);
      held.push(chunk.subarray(0, take));
      n += take;
      chunk = chunk.subarray(take);
      if (n === size) {
        yield Buffer.concat(held, n);
        held = [];
        n = 0;
      }
    }
  }
  if (n > 0) yield Buffer.concat(held, n);
}

export class S3FilesAdapter implements FilesAdapter {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #timing: typeof FILES_TIMING;
  readonly #partBytes: number;
  /** `<deployment>/`, before every name */
  readonly #root: string;

  constructor(options: S3FilesAdapterOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(options.deployment)) throw new FilesError('storage');
    this.#root = `${options.deployment}/`;
    this.#bucket = options.bucket;
    this.#timing = { ...FILES_TIMING, ...options.timing };
    this.#partBytes = options.partBytes ?? PART_BYTES;
    const t = this.#timing;
    this.#client = new S3Client({
      region: options.region,
      maxAttempts: t.attempts,
      retryMode: 'standard',
      logger: SILENT,
      requestHandler: { connectionTimeout: t.connectMs, socketTimeout: t.idleMs, logger: SILENT },
      ...(options.endpoint ? { endpoint: options.endpoint, forcePathStyle: true } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
    });
  }

  #call<T>(ms: number, send: (abortSignal: AbortSignal) => Promise<T>): Promise<T> {
    return withDeadline(ms, send);
  }

  async write(name: string, body: AsyncIterable<Buffer>): Promise<void> {
    const Bucket = this.#bucket;
    const parts = inParts(body, this.#partBytes)[Symbol.asyncIterator]();
    try {
      const first = await parts.next();
      const second = first.done ? first : await parts.next();
      if (first.done || second.done) {
        const whole = first.done ? Buffer.alloc(0) : first.value;
        await this.#call(this.#timing.partMs, (abortSignal) =>
          this.#client.send(new PutObjectCommand({ Bucket, Key: this.#root + name, Body: whole }), {
            abortSignal,
          }),
        );
        return;
      }
      const started = await this.#call(this.#timing.callMs, (abortSignal) =>
        this.#client.send(
          new CreateMultipartUploadCommand({ Bucket, Key: this.#root + name, ChecksumAlgorithm: 'CRC32' }),
          {
            abortSignal,
          },
        ),
      );
      const UploadId = started.UploadId;
      if (!UploadId) throw new FilesError('storage');
      try {
        const done: CompletedPart[] = [];
        const upload = async (part: Buffer): Promise<void> => {
          const PartNumber = done.length + 1;
          if (PartNumber > MAX_PARTS) throw new FilesError('storage', 'EFBIG');
          const out = await this.#call(this.#timing.partMs, (abortSignal) =>
            this.#client.send(
              new UploadPartCommand({
                Bucket,
                Key: this.#root + name,
                UploadId,
                PartNumber,
                Body: part,
                ChecksumAlgorithm: 'CRC32',
              }),
              { abortSignal },
            ),
          );
          if (!out.ETag) throw new FilesError('storage');
          done.push({
            PartNumber,
            ETag: out.ETag,
            ...(out.ChecksumCRC32 ? { ChecksumCRC32: out.ChecksumCRC32 } : {}),
          });
        };
        await upload(first.value);
        await upload(second.value);
        for (let next = await parts.next(); !next.done; next = await parts.next()) await upload(next.value);
        await this.#call(this.#timing.callMs, (abortSignal) =>
          this.#client.send(
            new CompleteMultipartUploadCommand({
              Bucket,
              Key: this.#root + name,
              UploadId,
              MultipartUpload: { Parts: done },
            }),
            { abortSignal },
          ),
        );
      } catch (e) {
        await this.#abort(this.#root + name, UploadId).catch(() => undefined); // removeTenant reaches what this could not
        throw e;
      }
    } catch (e) {
      throw storage(e);
    } finally {
      await parts.return(undefined).catch(() => undefined); // a failed write lets go of its source
    }
  }

  async #abort(Key: string, UploadId: string): Promise<void> {
    try {
      await this.#call(this.#timing.callMs, (abortSignal) =>
        this.#client.send(new AbortMultipartUploadCommand({ Bucket: this.#bucket, Key, UploadId }), {
          abortSignal,
        }),
      );
    } catch (e) {
      if (nameOf(e) === 'NoSuchUpload') return; // finished or aborted meanwhile
      throw e;
    }
  }

  async *read(name: string): AsyncGenerator<Buffer> {
    let body: (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined;
    try {
      const out = await this.#call(this.#timing.headMs, (abortSignal) =>
        this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: this.#root + name }), {
          abortSignal,
        }),
      );
      body = out.Body as unknown as typeof body;
    } catch (e) {
      if (nameOf(e) === 'NoSuchKey') throw new FilesError('not_found');
      throw storage(e);
    }
    if (!body) throw new FilesError('storage');
    try {
      for await (const chunk of body) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    } catch (e) {
      throw storage(e);
    } finally {
      body.destroy?.(); // a reader that stops early must not hold the connection
    }
  }

  /** Every version and delete marker under `prefix`, page by page: `each` gets one page at a time. Answers how many it saw. */
  async #eachVersionPage(
    prefix: string,
    each: (page: ObjectIdentifier[]) => Promise<number>,
  ): Promise<number> {
    let seen = 0;
    let KeyMarker: string | undefined;
    let VersionIdMarker: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new FilesError('storage');
      const out = await this.#call(this.#timing.callMs, (abortSignal) =>
        this.#client.send(
          new ListObjectVersionsCommand({
            Bucket: this.#bucket,
            Prefix: prefix,
            ...(KeyMarker !== undefined ? { KeyMarker } : {}),
            ...(VersionIdMarker !== undefined ? { VersionIdMarker } : {}),
          }),
          { abortSignal },
        ),
      );
      const found: ObjectIdentifier[] = [];
      for (const v of [...(out.Versions ?? []), ...(out.DeleteMarkers ?? [])])
        if (v.Key?.startsWith(prefix))
          found.push({ Key: v.Key, ...(v.VersionId ? { VersionId: v.VersionId } : {}) });
      if (found.length > 0) seen += await each(found);
      if (!out.IsTruncated) return seen;
      if (out.NextKeyMarker === undefined) throw new FilesError('storage'); // a list that says "more" and gives no place
      KeyMarker = out.NextKeyMarker;
      VersionIdMarker = out.NextVersionIdMarker;
    }
  }

  /**
   * Deletes under `prefix` what `pick` keeps, page by page, and lists again until a whole pass finds nothing (a list that ran
   * beside its own deletions is never trusted to have seen everything). A pass that finds something again and again is an error.
   */
  async #deleteAllVersions(prefix: string, pick: (v: ObjectIdentifier) => boolean): Promise<void> {
    for (let pass = 0; pass < 5; pass++) {
      const found = await this.#eachVersionPage(prefix, async (page) => {
        const mine = page.filter(pick);
        await this.#deleteVersions(mine);
        return mine.length;
      });
      if (found === 0) return;
    }
    throw new FilesError('storage');
  }

  /** Deletes the versions, at most 1,000 a call; any one that fails (other than already gone) fails the call. */
  async #deleteVersions(objects: ObjectIdentifier[]): Promise<void> {
    for (let i = 0; i < objects.length; i += 1_000) {
      const batch = objects.slice(i, i + 1_000);
      const out = await this.#call(this.#timing.callMs, (abortSignal) =>
        this.#client.send(
          new DeleteObjectsCommand({ Bucket: this.#bucket, Delete: { Objects: batch, Quiet: true } }),
          { abortSignal },
        ),
      );
      const failed = (out.Errors ?? []).filter((x) => x.Code !== 'NoSuchVersion' && x.Code !== 'NoSuchKey');
      if (failed.length > 0) throw new FilesError('storage');
    }
  }

  async remove(name: string): Promise<void> {
    try {
      const key = this.#root + name;
      await this.#deleteAllVersions(key, (v) => v.Key === key);
    } catch (e) {
      throw storage(e);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let ContinuationToken: string | undefined;
    try {
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new FilesError('storage');
        const r = await this.#call(this.#timing.callMs, (abortSignal) =>
          this.#client.send(
            new ListObjectsV2Command({
              Bucket: this.#bucket,
              Prefix: this.#root + prefix,
              ...(ContinuationToken ? { ContinuationToken } : {}),
            }),
            { abortSignal },
          ),
        );
        for (const o of r.Contents ?? [])
          if (o.Key?.startsWith(this.#root + prefix)) out.push(o.Key.slice(this.#root.length));
        if (!r.IsTruncated) return out;
        if (!r.NextContinuationToken) throw new FilesError('storage');
        ContinuationToken = r.NextContinuationToken;
      }
    } catch (e) {
      throw storage(e);
    }
  }

  async removeTenant(tenantId: string): Promise<void> {
    // a whole tenant id only: an empty or shortened one could stand for the start of every tenant's names
    if (!isUuid(tenantId)) throw new FilesError('invalid_tenant');
    const prefix = `${this.#root}${tenantId}/`;
    try {
      // 1. unfinished uploads first: one that completes meanwhile becomes a version that step 2 finds
      let KeyMarker: string | undefined;
      let UploadIdMarker: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new FilesError('storage');
        const out = await this.#call(this.#timing.callMs, (abortSignal) =>
          this.#client.send(
            new ListMultipartUploadsCommand({
              Bucket: this.#bucket,
              Prefix: prefix,
              ...(KeyMarker !== undefined ? { KeyMarker } : {}),
              ...(UploadIdMarker !== undefined ? { UploadIdMarker } : {}),
            }),
            { abortSignal },
          ),
        );
        for (const u of out.Uploads ?? [])
          if (u.Key?.startsWith(prefix) && u.UploadId) await this.#abort(u.Key, u.UploadId);
        if (!out.IsTruncated) break;
        if (out.NextKeyMarker === undefined) throw new FilesError('storage');
        KeyMarker = out.NextKeyMarker;
        UploadIdMarker = out.NextUploadIdMarker;
      }
      // 2. every version and delete marker
      await this.#deleteAllVersions(prefix, () => true);
    } catch (e) {
      throw storage(e);
    }
  }
}
