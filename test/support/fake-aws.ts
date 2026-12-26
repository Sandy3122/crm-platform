// A local stand-in for AWS Secrets Manager (JSON 1.1) and S3 (REST XML, path-style), on 127.0.0.1, for the M15 C1/C2 adapter
// tests. Never a real AWS address, never real keys. Only what the adapters use, with the behaviour that matters to them:
//  * Secrets Manager: ListSecrets filters match the START of a value, tag key and tag value each on any tag (so a secret of
//    another tenant whose tag only starts alike is listed, as AWS may do), pages of `pageSize`; a forced delete of a missing
//    secret answers success, as AWS documents.
//  * S3: every put is a new version, a deletion by version removes that version only, multipart uploads, pages of `pageSize`.
//  * Faults, per operation: `fail(op, times, how)` with how = a status and error code, 'hang' (never answers) or a delay in ms.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Fault = { status: number; code: string } | 'hang' | number;

interface FakeSecret {
  name: string;
  value: string;
  tags: { Key: string; Value: string }[];
  kmsKeyId: string | undefined;
  deleted: boolean;
  /** when it was made (the fake's `now`); absent for a secret a test put in by hand */
  createdAt?: Date;
  /** the recovery window of a delete without force (the secret is then marked for deletion, as on AWS) */
  recoveryDays?: number;
}
interface FakeVersion {
  versionId: string;
  body: Buffer | null; // null = a delete marker
}
interface FakeUpload {
  key: string;
  parts: Map<number, Buffer>;
}

export const FAKE_CREDENTIALS = {
  accessKeyId: 'none',
  secretAccessKey: randomUUID(),
};

export class FakeAws {
  readonly #server: Server;
  readonly secrets = new Map<string, FakeSecret>();
  readonly objects = new Map<string, FakeVersion[]>();
  readonly uploads = new Map<string, FakeUpload>();
  /** every operation the fake received, in order */
  readonly calls: string[] = [];
  pageSize = 100;
  readonly #faults = new Map<string, (Fault | null)[]>();
  /** secrets deleted, still listed while `staleList` is on (a list "might not reflect changes from the last five minutes") */
  readonly gone = new Map<string, FakeSecret>();
  staleList = false;
  /** the time the fake stamps on a new secret (a test with its own clock sets it) */
  now: () => Date = () => new Date();
  /** the next this-many GetObject answers send half the body and then nothing */
  stallGets = 0;
  readonly #hanging = new Set<ServerResponse>();
  endpoint = '';

  constructor() {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const r of this.#hanging) r.destroy();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** After `skip` calls that go through, the next `times` calls of `op` fail as `how`. */
  fail(op: string, times: number, how: Fault, skip = 0): void {
    const list = this.#faults.get(op) ?? [];
    for (let i = 0; i < skip; i++) list.push(null);
    for (let i = 0; i < times; i++) list.push(how);
    this.#faults.set(op, list);
  }

  clearFaults(): void {
    this.#faults.clear();
    this.staleList = false;
    this.stallGets = 0;
    for (const r of this.#hanging) r.destroy();
    this.#hanging.clear();
  }

  count(op: string): number {
    return this.calls.filter((c) => c === op).length;
  }

  /** Answers true when a fault took the call over. */
  async #fault(op: string, res: ServerResponse, kind: 'json' | 'xml'): Promise<boolean> {
    const f = this.#faults.get(op)?.shift();
    if (f === undefined || f === null) return false;
    if (f === 'hang') {
      this.#hanging.add(res);
      return true;
    }
    if (typeof f === 'number') {
      await new Promise((r) => setTimeout(r, f));
      return false;
    }
    if (kind === 'json') jsonError(res, f.status, f.code);
    else xmlError(res, f.status, f.code);
    return true;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const raw = await readBody(req);
    const target = req.headers['x-amz-target'];
    if (typeof target === 'string' && target.startsWith('secretsmanager.')) {
      const op = target.slice('secretsmanager.'.length);
      this.calls.push(op);
      if (await this.#fault(op, res, 'json')) return;
      return this.#secrets(op, JSON.parse(raw.toString('utf8') || '{}'), res);
    }
    const body = decodeAwsChunked(req, raw);
    const url = new URL(req.url ?? '/', 'http://fake');
    const [, , ...keyParts] = url.pathname.split('/');
    const key = keyParts.map(decodeURIComponent).join('/');
    const q = url.searchParams;
    const op = s3Op(req.method ?? 'GET', key, q);
    this.calls.push(op);
    if (await this.#fault(op, res, 'xml')) return;
    return this.#s3(op, key, q, body, req, res);
  }

  // ---- Secrets Manager -------------------------------------------------------------------------------------------------
  #secrets(op: string, input: Record<string, unknown>, res: ServerResponse): unknown {
    const live = (id: unknown) => {
      const s = this.secrets.get(String(id));
      return s && !s.deleted ? s : undefined;
    };
    switch (op) {
      case 'CreateSecret': {
        const name = String(input.Name);
        const old = this.secrets.get(name);
        if (old?.deleted) return jsonError(res, 400, 'InvalidRequestException');
        if (old) return jsonError(res, 400, 'ResourceExistsException');
        this.secrets.set(name, {
          name,
          value: String(input.SecretString),
          tags: (input.Tags as FakeSecret['tags']) ?? [],
          kmsKeyId: input.KmsKeyId as string | undefined,
          deleted: false,
          createdAt: this.now(),
        });
        return json(res, {
          ARN: `arn:aws:secretsmanager:ap-south-1:000000000000:secret:${name}-AbCdEf`,
          Name: name,
        });
      }
      case 'GetSecretValue': {
        const s = this.secrets.get(String(input.SecretId));
        if (s?.deleted) return jsonError(res, 400, 'InvalidRequestException');
        if (!s) return jsonError(res, 400, 'ResourceNotFoundException');
        return json(res, { Name: s.name, SecretString: s.value });
      }
      case 'PutSecretValue': {
        const s = this.secrets.get(String(input.SecretId));
        if (s?.deleted) return jsonError(res, 400, 'InvalidRequestException');
        if (!s) return jsonError(res, 400, 'ResourceNotFoundException');
        s.value = String(input.SecretString);
        return json(res, { Name: s.name });
      }
      case 'DescribeSecret': {
        const s = this.secrets.get(String(input.SecretId));
        if (!s) return jsonError(res, 400, 'ResourceNotFoundException');
        return json(res, {
          Name: s.name,
          Tags: s.tags,
          ...(s.deleted ? { DeletedDate: 1_800_000_000 } : {}),
        });
      }
      case 'DeleteSecret': {
        const s = live(input.SecretId);
        // a forced delete of a missing secret does not answer ResourceNotFoundException (SDK type DeleteSecretRequest)
        if (s && input.ForceDeleteWithoutRecovery !== true) {
          // with a recovery window: marked for deletion, restorable for that many days
          s.deleted = true;
          s.recoveryDays = Number(input.RecoveryWindowInDays ?? 30);
        } else if (s) {
          this.secrets.delete(s.name);
          this.gone.set(s.name, s);
        }
        return json(res, { Name: String(input.SecretId) });
      }
      case 'ListSecrets': {
        const filters = (input.Filters as { Key: string; Values: string[] }[]) ?? [];
        const starts = (v: string, values: string[]) => values.some((x) => v.startsWith(x));
        const all = [...this.secrets.values(), ...(this.staleList ? this.gone.values() : [])]
          .filter((s) => !s.deleted)
          .filter((s) =>
            filters.every((f) =>
              f.Key === 'tag-key'
                ? s.tags.some((t) => starts(t.Key, f.Values))
                : f.Key === 'tag-value'
                  ? s.tags.some((t) => starts(t.Value, f.Values))
                  : f.Key === 'name'
                    ? starts(s.name, f.Values)
                    : true,
            ),
          )
          .sort((a, b) => a.name.localeCompare(b.name));
        const from = input.NextToken ? Number(input.NextToken) : 0;
        const size = Math.min(this.pageSize, Number(input.MaxResults ?? 100));
        const page = all.slice(from, from + size);
        const next = from + size < all.length ? String(from + size) : undefined;
        return json(res, {
          SecretList: page.map((s) => ({
            Name: s.name,
            Tags: s.tags,
            ...(s.createdAt ? { CreatedDate: s.createdAt.getTime() / 1000 } : {}),
          })),
          ...(next ? { NextToken: next } : {}),
        });
      }
      default:
        return jsonError(res, 400, 'InvalidRequestException');
    }
  }

  // ---- S3 --------------------------------------------------------------------------------------------------------------
  /** Test helper: the latest body of a key, or undefined (missing or a delete marker on top). */
  latest(key: string): Buffer | undefined {
    const v = this.objects.get(key);
    return v?.[v.length - 1]?.body ?? undefined;
  }

  /** Test helper: every version and delete marker under a prefix. */
  versionsUnder(prefix: string): number {
    return [...this.objects].filter(([k]) => k.startsWith(prefix)).reduce((n, [, v]) => n + v.length, 0);
  }

  #s3(
    op: string,
    key: string,
    q: URLSearchParams,
    body: Buffer,
    req: IncomingMessage,
    res: ServerResponse,
  ): unknown {
    const versionId = () => randomUUID().replaceAll('-', '');
    switch (op) {
      case 'PutObject': {
        const v = this.objects.get(key) ?? [];
        v.push({ versionId: versionId(), body });
        this.objects.set(key, v);
        return void res.writeHead(200, { etag: '"etag-put"', ...echoChecksum(req) }).end();
      }
      case 'CreateMultipartUpload': {
        const id = randomUUID();
        this.uploads.set(id, { key, parts: new Map() });
        return xml(
          res,
          `<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${esc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      case 'UploadPart': {
        const u = this.uploads.get(q.get('uploadId') ?? '');
        if (!u) return xmlError(res, 404, 'NoSuchUpload');
        const n = Number(q.get('partNumber'));
        u.parts.set(n, body);
        return void res.writeHead(200, { etag: `"etag-${n}"`, ...echoChecksum(req) }).end();
      }
      case 'CompleteMultipartUpload': {
        const id = q.get('uploadId') ?? '';
        const u = this.uploads.get(id);
        if (!u) return xmlError(res, 404, 'NoSuchUpload');
        const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) =>
          Number(m[1]),
        );
        const whole = Buffer.concat(numbers.map((n) => u.parts.get(n) ?? Buffer.alloc(0)));
        this.uploads.delete(id);
        const v = this.objects.get(key) ?? [];
        v.push({ versionId: versionId(), body: whole });
        this.objects.set(key, v);
        return xml(
          res,
          `<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>${esc(key)}</Key><ETag>"etag-mpu"</ETag></CompleteMultipartUploadResult>`,
        );
      }
      case 'AbortMultipartUpload': {
        if (!this.uploads.delete(q.get('uploadId') ?? '')) return xmlError(res, 404, 'NoSuchUpload');
        return void res.writeHead(204).end();
      }
      case 'GetObject': {
        const b = this.latest(key);
        if (!b) return xmlError(res, 404, 'NoSuchKey');
        if (this.stallGets > 0) {
          this.stallGets--;
          res.writeHead(200, { 'content-length': String(b.length) });
          res.write(b.subarray(0, Math.floor(b.length / 2)));
          this.#hanging.add(res);
          return;
        }
        return void res.writeHead(200, { 'content-length': String(b.length) }).end(b);
      }
      case 'ListObjectsV2': {
        const prefix = q.get('prefix') ?? '';
        const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && this.latest(k)).sort();
        const from = Number(q.get('continuation-token') ?? 0);
        const page = keys.slice(from, from + this.pageSize);
        const more = from + this.pageSize < keys.length;
        return xml(
          res,
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${page.map((k) => `<Contents><Key>${esc(k)}</Key></Contents>`).join('')}${more ? `<NextContinuationToken>${from + this.pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`,
        );
      }
      case 'ListObjectVersions': {
        const prefix = q.get('prefix') ?? '';
        const all = [...this.objects]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([k, vs]) => vs.map((v) => ({ k, v })));
        const markerKey = q.get('key-marker');
        const markerVersion = q.get('version-id-marker');
        let from = 0;
        if (markerKey !== null) {
          const at = all.findIndex((e) => e.k === markerKey && e.v.versionId === markerVersion);
          from = at >= 0 ? at + 1 : all.findIndex((e) => e.k > markerKey);
          if (from < 0) from = all.length;
        }
        const page = all.slice(from, from + this.pageSize);
        const more = from + this.pageSize < all.length;
        const last = page[page.length - 1];
        const entries = page
          .map(({ k, v }) =>
            v.body === null
              ? `<DeleteMarker><Key>${esc(k)}</Key><VersionId>${v.versionId}</VersionId></DeleteMarker>`
              : `<Version><Key>${esc(k)}</Key><VersionId>${v.versionId}</VersionId><Size>${v.body.length}</Size></Version>`,
          )
          .join('');
        return xml(
          res,
          `<ListVersionsResult><IsTruncated>${more}</IsTruncated>${entries}${more && last ? `<NextKeyMarker>${esc(last.k)}</NextKeyMarker><NextVersionIdMarker>${last.v.versionId}</NextVersionIdMarker>` : ''}</ListVersionsResult>`,
        );
      }
      case 'DeleteObjects': {
        const text = body.toString('utf8');
        const errors: string[] = [];
        for (const m of text.matchAll(/<Object>([\s\S]*?)<\/Object>/g)) {
          const k = unesc(/<Key>([\s\S]*?)<\/Key>/.exec(m[1] ?? '')?.[1] ?? '');
          const vid = /<VersionId>([\s\S]*?)<\/VersionId>/.exec(m[1] ?? '')?.[1];
          const vs = this.objects.get(k);
          const i = vs?.findIndex((v) => v.versionId === vid) ?? -1;
          if (!vs || i < 0) {
            errors.push(`<Error><Key>${esc(k)}</Key><Code>NoSuchVersion</Code></Error>`);
            continue;
          }
          vs.splice(i, 1);
          if (vs.length === 0) this.objects.delete(k);
        }
        return xml(res, `<DeleteResult>${errors.join('')}</DeleteResult>`);
      }
      case 'ListMultipartUploads': {
        const prefix = q.get('prefix') ?? '';
        const all = [...this.uploads]
          .filter(([, u]) => u.key.startsWith(prefix))
          .sort(([a, ua], [b, ub]) => ua.key.localeCompare(ub.key) || a.localeCompare(b));
        const mk = q.get('key-marker');
        const mu = q.get('upload-id-marker');
        let from = 0;
        if (mk !== null) from = all.findIndex(([id, u]) => u.key === mk && id === mu) + 1;
        const page = all.slice(from, from + this.pageSize);
        const more = from + this.pageSize < all.length;
        const last = page[page.length - 1];
        return xml(
          res,
          `<ListMultipartUploadsResult><IsTruncated>${more}</IsTruncated>${page.map(([id, u]) => `<Upload><Key>${esc(u.key)}</Key><UploadId>${id}</UploadId></Upload>`).join('')}${more && last ? `<NextKeyMarker>${esc(last[1].key)}</NextKeyMarker><NextUploadIdMarker>${last[0]}</NextUploadIdMarker>` : ''}</ListMultipartUploadsResult>`,
        );
      }
      default:
        return xmlError(res, 400, 'NotImplemented');
    }
  }

  /** Test helper: an unfinished upload, as a worker that died half way leaves it. */
  addUnfinishedUpload(key: string): string {
    const id = randomUUID();
    this.uploads.set(id, { key, parts: new Map([[1, Buffer.from('half')]]) });
    return id;
  }
}

function s3Op(method: string, key: string, q: URLSearchParams): string {
  if (key === '') {
    if (method === 'GET' && q.has('versions')) return 'ListObjectVersions';
    if (method === 'GET' && q.has('uploads')) return 'ListMultipartUploads';
    if (method === 'GET' && q.get('list-type') === '2') return 'ListObjectsV2';
    if (method === 'POST' && q.has('delete')) return 'DeleteObjects';
    return `bucket:${method}`;
  }
  if (method === 'POST' && q.has('uploads')) return 'CreateMultipartUpload';
  if (method === 'PUT' && q.has('uploadId')) return 'UploadPart';
  if (method === 'POST' && q.has('uploadId')) return 'CompleteMultipartUpload';
  if (method === 'DELETE' && q.has('uploadId')) return 'AbortMultipartUpload';
  if (method === 'PUT') return 'PutObject';
  if (method === 'GET') return 'GetObject';
  return `object:${method}`;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** The SDK may frame a body as aws-chunked (with a trailing checksum): give back the bytes. */
function decodeAwsChunked(req: IncomingMessage, raw: Buffer): Buffer {
  if (!String(req.headers['content-encoding'] ?? '').includes('aws-chunked')) return raw;
  const out: Buffer[] = [];
  let at = 0;
  for (;;) {
    const eol = raw.indexOf('\r\n', at);
    if (eol < 0) break;
    const size = Number.parseInt(raw.subarray(at, eol).toString('latin1').split(';')[0] ?? '0', 16);
    if (!size) break;
    out.push(raw.subarray(eol + 2, eol + 2 + size));
    at = eol + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function echoChecksum(req: IncomingMessage): Record<string, string> {
  const c = req.headers['x-amz-checksum-crc32'];
  return typeof c === 'string' ? { 'x-amz-checksum-crc32': c } : {};
}

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const unesc = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

function json(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify(body));
}
function jsonError(res: ServerResponse, status: number, code: string): void {
  res
    .writeHead(status, { 'content-type': 'application/x-amz-json-1.1' })
    .end(JSON.stringify({ __type: code, message: `fake ${code}` }));
}
function xml(res: ServerResponse, body: string): void {
  res
    .writeHead(200, { 'content-type': 'application/xml' })
    .end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
}
function xmlError(res: ServerResponse, status: number, code: string): void {
  res
    .writeHead(status, { 'content-type': 'application/xml' })
    .end(
      `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>fake ${code}</Message></Error>`,
    );
}
