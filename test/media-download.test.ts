// M15-S111 (isolation review 2027-01-01): the media download (createMediaDownloader) keeps the webhook egress rules: a public
// https address on 443 only, every DNS answer public, no user name in the link, no redirect followed, and the size cap by the
// declared length and by the bytes that come. The server is real, local and uses a throw-away certificate; a test seam puts it
// behind a public address, so the address check itself is never switched off. Synthetic data only.
// Run: npx vitest run test/media-download.test.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMediaDownloader, type HostResolver } from '../src/platform/egress/index.ts';

const HOST = 'media.example.com';
const PUBLIC = '93.184.215.14';
const LINK = `https://${HOST}/signed/photo-s111?sig=synthetic`;
const MAX = 64;

let dir: string;
const pem = (name: string) => readFileSync(join(dir, name), 'utf8');
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'crm-media-dl-'));
  execFileSync(
    'openssl',
    [
      ...'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1'.split(' '),
      '-subj',
      `/CN=${HOST}`,
      '-addext',
      `subjectAltName=DNS:${HOST}`,
      '-keyout',
      join(dir, 'good.key'),
      '-out',
      join(dir, 'good.crt'),
    ],
    { stdio: 'ignore' },
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server: Server = createHttps({ key: pem('good.key'), cert: pem('good.crt') }, handler);
  const sockets = new Set<Socket>();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('error', () => {});
  });
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const dnsGives =
  (v4: string[]): (() => HostResolver) =>
  () => ({
    resolve4: () => Promise.resolve(v4),
    resolve6: () => Promise.reject(Object.assign(new Error('dns'), { code: 'ENODATA' })),
    cancel: () => {},
  });

/** The downloader with the public address leading to `port` here; `dialled` lists what it connected to. */
function downloaderTo(port: number, v4 = [PUBLIC]) {
  const dialled: string[] = [];
  const download = createMediaDownloader({
    testSeams: {
      resolver: dnsGives(v4),
      dial: (address) => {
        dialled.push(address);
        return { host: '127.0.0.1', port };
      },
      ca: pem('good.crt'),
      timeoutMs: 3_000,
    },
  });
  return { dialled, get: (url = LINK) => download.get(url, { maxBytes: MAX }) };
}

describe('the media download', () => {
  it('fetches a public https link: the bytes and the declared type', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end('synthetic-jpeg');
    });
    const { get, dialled } = downloaderTo(port);
    const r = await get();
    expect(r).toMatchObject({ kind: 'ok', status: 200, contentType: 'image/jpeg' });
    expect(r.kind === 'ok' && r.body.toString()).toBe('synthetic-jpeg');
    expect(dialled).toEqual([PUBLIC]);
  });

  it.each([
    ['plain http', `http://${HOST}/signed/x`],
    ['another port', `https://${HOST}:8443/signed/x`],
    ['a user name in the link', `https://user:secret@${HOST}/signed/x`],
    ['an address instead of a name', 'https://10.0.0.1/signed/x'],
    ['not a link', 'not a link'],
  ])('refuses %s before any connection', async (_what, url) => {
    const { get, dialled } = downloaderTo(1);
    await expect(get(url)).rejects.toMatchObject({ code: 'address_invalid' });
    expect(dialled).toEqual([]);
  });

  it('refuses a name that leads to a private address, without connecting', async () => {
    const { get, dialled } = downloaderTo(1, ['10.0.0.1']);
    await expect(get()).rejects.toMatchObject({ code: 'address_refused' });
    expect(dialled).toEqual([]);
  });

  it('does not follow a redirect: the status is the answer', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data' });
      res.end();
    });
    expect(await downloaderTo(port).get()).toEqual({ kind: 'status', status: 302 });
  });

  it('stops at the cap by the declared length', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MAX + 1) });
      res.end(Buffer.alloc(MAX + 1));
    });
    expect(await downloaderTo(port).get()).toEqual({ kind: 'too_big' });
  });

  it('stops at the cap by the bytes that come when no length is declared', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(MAX));
      res.end(Buffer.alloc(8));
    });
    expect(await downloaderTo(port).get()).toEqual({ kind: 'too_big' });
  });
});
