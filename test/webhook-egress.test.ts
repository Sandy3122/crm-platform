// M12-12a: the one way out to a webhook address (PADR-050). The servers are real, local and use a throw-away certificate;
// a test seam puts them behind a public address, so the address check itself is never switched off.
import { execFile, execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { type AddressInfo, createServer as createTcp, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import {
  createWebhookEgress,
  type EgressTestSeams,
  type HostResolver,
  isPublicAddress,
  signWebhook,
} from '../src/platform/egress/index.ts';

const HOST = 'receiver.example.com';
const PUBLIC = '93.184.215.14';
const URL_OK = `https://${HOST}/hooks/path-marker?token=query-marker`;
const BODY = Buffer.from('{"note":"body-marker"}');
const KEY = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const clock = new TestClock();
const HEADERS = signWebhook({ id: 'msg_1', endpointId: 'ep_1', timestamp: clock.now(), body: BODY }, [KEY]);

let dir: string;
const pem = (name: string) => readFileSync(join(dir, name), 'utf8');
function certificate(name: string, host: string) {
  const args = 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1'.split(' ');
  const files = ['-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`)];
  execFileSync(
    'openssl',
    [...args, '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, ...files],
    { stdio: 'ignore' },
  );
}
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'crm-egress-test-'));
  certificate('good', HOST);
  certificate('other', 'other.example.com');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function listen(server: Server): Promise<number> {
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
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const receiver = (handler: Handler, cert = 'good') =>
  listen(createHttps({ key: pem(`${cert}.key`), cert: pem(`${cert}.crt`) }, handler));

/** A DNS that gives these answers, one per lookup; the last one stays. */
function dns(...answers: { v4?: string[]; v6?: string[]; error?: string }[]) {
  const state = { lookups: 0 };
  const resolver = (): HostResolver => {
    const a = answers[Math.min(state.lookups++, answers.length - 1)] ?? {};
    const give = (list: string[] | undefined) =>
      list && !a.error
        ? Promise.resolve(list)
        : Promise.reject(Object.assign(new Error('dns'), { code: a.error ?? 'ENODATA' }));
    return { resolve4: () => give(a.v4), resolve6: () => give(a.v6), cancel: () => {} };
  };
  return { state, resolver };
}

/** The helper with every public address leading to `port` here; `dialled` lists the addresses it connected to. */
function egressTo(port: number, seams: EgressTestSeams = {}) {
  const dialled: string[] = [];
  const egress = createWebhookEgress({
    clock,
    testSeams: {
      resolver: dns({ v4: [PUBLIC] }).resolver,
      dial: (address) => {
        dialled.push(address);
        return { host: '127.0.0.1', port };
      },
      ca: `${pem('good.crt')}\n${pem('other.crt')}`,
      ...seams,
    },
  });
  return {
    dialled,
    post: (url = URL_OK, signal?: AbortSignal) => egress.post({ url, headers: HEADERS, body: BODY }, signal),
    egress,
  };
}

describe('the address rule', () => {
  // one or more per block of the IANA registries read on 2026-12-22, first and last addresses where a block is wide
  it.each([
    ['0.0.0.0/8', '0.0.0.0', '0.255.255.255'],
    ['10.0.0.0/8', '10.0.0.1', '10.255.255.255'],
    ['100.64.0.0/10', '100.64.0.1', '100.127.255.255'],
    ['127.0.0.0/8', '127.0.0.1', '127.255.255.254'],
    ['169.254.0.0/16, metadata', '169.254.169.254', '169.254.0.1'],
    ['172.16.0.0/12', '172.16.0.1', '172.31.255.255'],
    ['192.0.0.0/24 and the blocks in it', '192.0.0.1', '192.0.0.8', '192.0.0.9', '192.0.0.10', '192.0.0.170'],
    ['192.0.2.0/24', '192.0.2.1'],
    ['192.31.196.0/24', '192.31.196.1'],
    ['192.52.193.0/24', '192.52.193.1'],
    ['192.88.99.0/24', '192.88.99.1', '192.88.99.2'],
    ['192.168.0.0/16', '192.168.0.1', '192.168.255.255'],
    ['192.175.48.0/24', '192.175.48.1'],
    ['198.18.0.0/15', '198.18.0.1', '198.19.255.255'],
    ['198.51.100.0/24', '198.51.100.1'],
    ['203.0.113.0/24', '203.0.113.1'],
    ['multicast', '224.0.0.1', '239.255.255.255'],
    ['240.0.0.0/4 and broadcast', '240.0.0.1', '255.255.255.255'],
    ['::1/128 and ::/128', '::1', '::'],
    ['64:ff9b:1::/48', '64:ff9b:1::808:808'],
    ['100::/64 and 100:0:0:1::/64', '100::1', '100:0:0:1::1'],
    ['2001::/23', '2001:1::1', '2001:1::2', '2001:1::3', '2001:1ff:ffff::1'],
    ['2001::/32, Teredo', '2001::1', '2001:0:808:808::1'],
    ['2001:2::/48', '2001:2::1'],
    ['2001:3::/32', '2001:3::1'],
    ['2001:4:112::/48', '2001:4:112::1'],
    ['2001:10::/28', '2001:10::1'],
    ['2001:20::/28', '2001:20::1'],
    ['2001:30::/28', '2001:30::1'],
    ['2001:db8::/32', '2001:db8::1'],
    ['2620:4f:8000::/48', '2620:4f:8000::1'],
    ['3fff::/20', '3fff::1', '3fff:fff::1'],
    ['5f00::/16', '5f00::1'],
    ['fc00::/7, metadata', 'fc00::1', 'fd00:ec2::254'],
    ['fe80::/10', 'fe80::1', 'fe80::1%en0', 'febf::1'],
    ['multicast v6', 'ff02::1'],
    ['mapped', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '::ffff:0:0', '::ffff:8.8.8.8'],
    ['IPv4-compatible', '::127.0.0.1', '::10.0.0.1'],
    ['NAT64 with a private address', '64:ff9b::127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1'],
    ['6to4', '2002:7f00:1::', '2002:a00:1::1', '2002:808:808::1'],
    ['not an address', '', 'localhost', '8.8.8.8.8', '08.8.8.8'],
  ])('refuses %s', (_name, ...addresses) => {
    for (const a of addresses) expect(isPublicAddress(a), a).toBe(false);
  });

  it('passes public addresses, right next to the blocks too', () => {
    for (const a of [
      ...['8.8.8.8', PUBLIC, '1.0.0.0', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0'],
      ...['172.15.255.255', '172.32.0.0', '192.0.1.1', '198.17.255.255', '198.20.0.0', '223.255.255.255'],
      ...['2606:4700:4700::1111', '2001:200::1', '2001:4860:4860::8888', '2003::1', '2620:4f:8001::1'],
      ...['3ffe::1', '3fff:1000::1', '64:ff9b::8.8.8.8', '64:ff9b::808:808'],
    ])
      expect(isPublicAddress(a), a).toBe(true);
  });

  it('refuses anything but https on 443 with a host name, before any lookup', async () => {
    const d = dns({ v4: [PUBLIC] });
    const { egress, post, dialled } = egressTo(1, { resolver: d.resolver });
    for (const url of [
      ...['http://a.example.com/', 'https://a.example.com:8443/', 'ftp://a.example.com/', 'nonsense', ''],
      ...['https://user@a.example.com/', 'https://user:pw@a.example.com/', 'https://a.example.com/#part'],
      ...['https://8.8.8.8/', 'https://[2606:4700::1111]/', 'https://0x7f.1/', 'https://2130706433/'],
      ...['https://localhost/', 'https://intranet/', 'https://a.example.com./', 'http://localhost:4010/'],
      `https://a.example.com/${'x'.repeat(2048)}`,
    ]) {
      await expect(post(url), url).rejects.toMatchObject({ code: 'address_invalid' });
      await expect(egress.check(url), url).rejects.toMatchObject({ code: 'address_invalid' });
    }
    expect(d.state.lookups).toBe(0);
    expect(dialled).toEqual([]);
  });
});

describe('the DNS answer', () => {
  it('one private answer among public ones refuses the request, in either family', async () => {
    for (const answer of [
      { v4: [PUBLIC, '10.0.0.5'] },
      { v4: [PUBLIC], v6: ['2606:4700::1111', 'fd00:ec2::254'] },
      { v4: ['127.0.0.1'] },
    ]) {
      const { post, egress, dialled } = egressTo(1, { resolver: dns(answer).resolver });
      await expect(post()).rejects.toMatchObject({ code: 'address_refused' });
      await expect(egress.check(URL_OK)).rejects.toMatchObject({ code: 'address_refused' });
      expect(dialled).toEqual([]);
    }
  });

  it('a name with no answer, or with one family unknown, is refused', async () => {
    const unknownV6: HostResolver = {
      resolve4: () => Promise.resolve([PUBLIC]),
      resolve6: () => Promise.reject(Object.assign(new Error('x'), { code: 'ESERVFAIL' })),
      cancel: () => {},
    };
    for (const resolver of [dns({}).resolver, dns({ error: 'ESERVFAIL' }).resolver, () => unknownV6])
      await expect(egressTo(1, { resolver }).post()).rejects.toMatchObject({ code: 'dns_failed' });
  });

  it('public when checked, private at the next lookup: one lookup per request, and the private one is never reached', async () => {
    const port = await receiver((_req, res) => res.end());
    const d = dns({ v4: [PUBLIC] }, { v4: ['127.0.0.1'] });
    const { post, dialled } = egressTo(port, { resolver: d.resolver });
    expect((await post()).status).toBe(200);
    expect([d.state.lookups, dialled]).toEqual([1, [PUBLIC]]);
    // a second request does not reuse the first connection to skip the check
    await expect(post()).rejects.toMatchObject({ code: 'address_refused' });
    expect([d.state.lookups, dialled]).toEqual([2, [PUBLIC]]);
  });
});

describe('the request', () => {
  it('sends exactly the signed bytes and headers to the checked address, and reports status and Retry-After', async () => {
    const got: { url?: string; headers?: IncomingMessage['headers']; body?: string } = {};
    let retryAfter = '120';
    const port = await receiver((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        Object.assign(got, { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.writeHead(503, { 'retry-after': retryAfter }).end('receiver words');
      });
    });
    const { post } = egressTo(port);
    expect(await post()).toEqual({ status: 503, retryAfterSeconds: 120 });
    expect(got.url).toBe('/hooks/path-marker?token=query-marker');
    expect(got.body).toBe(BODY.toString());
    expect(got.headers).toMatchObject({ host: HOST, connection: 'close', ...HEADERS });
    retryAfter = new Date(clock.now().getTime() + 90_000).toUTCString();
    expect((await post()).retryAfterSeconds).toBe(90);
    // clock: Monday 2026-01-05 09:00:00; the two old date forms of RFC 9110 5.6.7, the cap, the past, and nonsense
    for (const [value, seconds] of [
      ['Monday, 05-Jan-26 09:02:00 GMT', 120],
      ['Mon Jan  5 09:03:00 2026', 180],
      ['Sunday, 06-Nov-94 08:49:37 GMT', 0],
      ['Sun Nov  6 08:49:37 1994', 0],
      ['Mon, 05 Jan 2099 09:00:00 GMT', 259_200],
      ['99999999999999999999', 259_200],
      ['soon', undefined],
      ['Mon, 05 Foo 2026 09:00:00 GMT', undefined],
      ['-5', undefined],
    ] as const) {
      retryAfter = value;
      expect((await post()).retryAfterSeconds, value).toBe(seconds);
    }
  });

  it('tries the next checked address when one is dead', async () => {
    const port = await receiver((_req, res) => res.end());
    const { post } = egressTo(port, {
      resolver: dns({ v4: ['8.8.4.4'], v6: ['2606:4700::1111'] }).resolver,
      dial: (a) => ({ host: '127.0.0.1', port: a === '8.8.4.4' ? 1 : port }),
    });
    expect((await post()).status).toBe(200);
  });

  it('a certificate for another host name, or from an unknown authority, fails before anything is sent', async () => {
    let requests = 0;
    const count: Handler = (_req, res) => {
      requests++;
      res.end();
    };
    const other = await receiver(count, 'other');
    await expect(egressTo(other).post()).rejects.toMatchObject({ code: 'tls_failed' });
    const good = await receiver(count);
    await expect(egressTo(good, { ca: pem('other.crt') }).post()).rejects.toMatchObject({
      code: 'tls_failed',
    });
    expect(requests).toBe(0);
  });

  it('an input Node refuses at once still gives a fixed code only', async () => {
    const port = await receiver((_req, res) => res.end());
    const bad = { ...HEADERS, 'webhook-id': 'secret-marker\r\nx: y' };
    const throwing = () => {
      throw new Error('secret-marker');
    };
    const errors = [
      await egressTo(port)
        .egress.post({ url: URL_OK, headers: bad, body: BODY })
        .catch((e: unknown) => e),
      await egressTo(port, { dial: throwing })
        .post()
        .catch((e: unknown) => e),
      await egressTo(port, { dial: () => ({ host: '127.0.0.1', port: 99_999 }) })
        .post()
        .catch((e: unknown) => e),
      await egressTo(port, { resolver: () => ({ ...dns({}).resolver(), resolve4: throwing }) })
        .post()
        .catch((e: unknown) => e),
    ];
    expect(errors.map((e) => (e as { code: string }).code)).toEqual([
      ...['request_invalid', 'connect_failed', 'connect_failed', 'dns_failed'],
    ]);
    expect(inspect(errors, { depth: 9, showHidden: true })).not.toMatch(/secret-marker|99999/);
  });

  it("the caller's signal stops it in every phase, with its own code", async () => {
    const silentTcp = await listen(createTcp(() => {}));
    const silent = await receiver(() => {});
    const never = (): HostResolver => ({
      resolve4: () => new Promise(() => {}),
      resolve6: () => new Promise(() => {}),
      cancel: () => {},
    });
    for (const { post } of [egressTo(1, { resolver: never }), egressTo(silentTcp), egressTo(silent)]) {
      const from = performance.now();
      await expect(post(URL_OK, AbortSignal.timeout(100))).rejects.toMatchObject({ code: 'aborted' });
      expect(performance.now() - from).toBeLessThan(5000);
    }
    const { post, dialled } = egressTo(silent);
    await expect(post(URL_OK, AbortSignal.abort())).rejects.toMatchObject({ code: 'aborted' });
    expect(dialled).toEqual([]);
  });

  it('does not follow a redirect to a private address', async () => {
    let reached = 0;
    const inner = await listen(
      createHttp((_req, res) => {
        reached++;
        res.end();
      }),
    );
    const port = await receiver((_req, res) =>
      res.writeHead(307, { location: `http://127.0.0.1:${inner}/` }).end(),
    );
    const { post, dialled } = egressTo(port);
    expect((await post()).status).toBe(307);
    expect([reached, dialled]).toEqual([0, [PUBLIC]]);
  });

  it('takes a final status even when the connection then breaks, and never a 1xx as an answer', async () => {
    const broken = await receiver((_req, res) => {
      res.writeHead(200, { 'content-length': '100' }).write('part');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    expect((await egressTo(broken).post()).status).toBe(200);
    for (const head of ['', 'Connection: Upgrade\r\nUpgrade: x\r\n']) {
      const switching = await receiver((req) => req.socket.end(`HTTP/1.1 101 Switching\r\n${head}\r\n`));
      await expect(egressTo(switching).post()).rejects.toMatchObject({ code: 'no_answer' });
    }
  });

  it('stops reading a large answer', async () => {
    let sent = 0;
    const port = await receiver((_req, res) => {
      const more = () => {
        while (!res.destroyed && res.write(Buffer.alloc(16_384))) sent += 16_384;
      };
      res.on('drain', more);
      res.on('error', () => {});
      more();
    });
    expect((await egressTo(port).post()).status).toBe(200);
    expect(sent).toBeLessThan(20_000_000);
  });

  it('proxy and TLS variables of the environment change nothing', async () => {
    const proxied: string[] = [];
    const proxy = createHttp((req, res) => {
      proxied.push(req.url ?? '');
      res.end();
    });
    proxy.on('connect', (req, socket) => {
      proxied.push(req.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
    let requests = 0;
    const count: Handler = (_req, res) => {
      requests++;
      res.end();
    };
    const [good, other] = [await receiver(count), await receiver(count, 'other')];
    // its own process: node reads these variables once, at the start
    const script = `
      const { createWebhookEgress } = await import(process.env.T_MODULE);
      const post = (port) => createWebhookEgress({ clock: { now: () => new Date() }, testSeams: {
        resolver: () => ({ resolve4: async () => ['${PUBLIC}'], resolve6: async () => [], cancel() {} }),
        dial: () => ({ host: '127.0.0.1', port }), ca: process.env.T_CA,
      } }).post({ url: '${URL_OK}', headers: ${JSON.stringify(HEADERS)}, body: Buffer.from('{}') });
      await fetch('http://control.example.com/').catch(() => {}); // the proxy setting is live in this process
      const ok = (await post(${good})).status;
      const wrong = await post(${other}).catch((e) => e.code);
      process.stdout.write(JSON.stringify([ok, wrong]));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        T_MODULE: new URL('../src/platform/egress/index.ts', import.meta.url).href,
        T_CA: `${pem('good.crt')}\n${pem('other.crt')}`,
        NODE_USE_ENV_PROXY: '1',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        ...{ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl },
        ...{ http_proxy: proxyUrl, https_proxy: proxyUrl },
      },
    });
    expect(JSON.parse(stdout)).toEqual([200, 'tls_failed']);
    expect(requests).toBe(1);
    expect(proxied).toEqual(['control.example.com:80']);
  });

  it('an error holds a fixed code only: no address, path, query, body, signature or key', async () => {
    const hangUp = await receiver((req) => req.socket.destroy());
    const errors = [
      await egressTo(hangUp)
        .post()
        .catch((e: unknown) => e),
      await egressTo(1)
        .post()
        .catch((e: unknown) => e),
      await egressTo(1, { resolver: dns({ v4: ['10.0.0.5'] }).resolver })
        .post()
        .catch((e: unknown) => e),
      await egressTo(1)
        .post('https://10.0.0.5/path-marker')
        .catch((e: unknown) => e),
    ];
    expect(errors.map((e) => (e as { code: string }).code)).toEqual([
      ...['no_answer', 'connect_failed', 'address_refused', 'address_invalid'],
    ]);
    const text = errors.map((e) => inspect(e, { depth: 9, showHidden: true })).join('\n');
    for (const secret of [HOST, 'path-marker', 'query-marker', 'body-marker', '10.0.0.5', PUBLIC, 'v1,', KEY])
      expect(text).not.toContain(secret);
  });
});

describe('the deadline: 15 seconds for everything, DNS included', () => {
  // the real, unshortened limit; the cases run at the same time, so this costs 15 seconds once
  it('cuts a slow DNS answer, a slow TLS start, a slow answer and a slow body', async () => {
    const silentDns = createSocket('udp4');
    silentDns.bind(0, '127.0.0.1');
    await once(silentDns, 'listening');
    cleanups.push(() => silentDns.close());
    const slowResolver = () => {
      const r = new Resolver(); // node's own resolver, asking a server that never answers
      r.setServers([`127.0.0.1:${silentDns.address().port}`]);
      return r;
    };
    const slowConnect = await listen(createTcp(() => {})); // accepts, never speaks TLS
    const slowBody = await receiver((_req, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write('.'), 500);
      res.on('close', () => clearInterval(drip));
    });
    const silent = await receiver(() => {});
    const lateDns = (): HostResolver => ({
      resolve4: () => new Promise((r) => setTimeout(() => r([PUBLIC]), 8000)),
      resolve6: () => Promise.resolve([]),
      cancel: () => {},
    });
    const timed = async (run: Promise<unknown>) => {
      const from = performance.now();
      const code = await run.then(
        (a) => (a as { status: number }).status,
        (e: { code: string }) => e.code,
      );
      return { code, ms: performance.now() - from };
    };
    const results = await Promise.all([
      timed(egressTo(1, { resolver: slowResolver }).post()),
      timed(egressTo(1, { resolver: slowResolver }).egress.check(URL_OK)),
      timed(egressTo(slowConnect).post()),
      timed(egressTo(slowBody).post()),
      timed(egressTo(silent, { resolver: lateDns }).post()), // 8 s of DNS, then no answer: 15 in total, not 23
    ]);
    // the slow body is cut too, but its status had arrived, and that is the receiver's answer
    expect(results.map((r) => r.code)).toEqual(['timeout', 'timeout', 'timeout', 200, 'timeout']);
    for (const r of results) {
      expect(r.ms).toBeGreaterThan(14_900);
      expect(r.ms).toBeLessThan(18_000);
    }
  });
});

describe('local receivers (development and tests only)', () => {
  it('reaches a listed loopback origin over plain http, and nothing else', async () => {
    const port = await listen(createHttp((_req, res) => res.writeHead(204).end()));
    const config = loadConfig({
      NODE_ENV: 'test',
      CRM_WEBHOOK_LOCAL_RECEIVERS: `http://localhost:${port}`,
    });
    const egress = createWebhookEgress({
      clock,
      localReceivers: config.webhookLocalReceivers ?? [],
    });
    const post = (url: string) => egress.post({ url, headers: HEADERS, body: BODY });
    expect((await post(`http://localhost:${port}/hook`)).status).toBe(204);
    await expect(post(`http://127.0.0.1:${port}/hook`)).rejects.toMatchObject({ code: 'address_invalid' });
    await expect(post('http://localhost:1/hook')).rejects.toMatchObject({ code: 'address_invalid' });
  });

  it('is refused at start unless NODE_ENV is development or test, and takes loopback http origins only', () => {
    const load = (NODE_ENV: string | undefined, value: string) =>
      loadConfig({ NODE_ENV, CRM_WEBHOOK_LOCAL_RECEIVERS: value });
    for (const env of ['production', 'staging', undefined])
      expect(() => load(env, 'http://localhost:4010')).toThrow(/CRM_WEBHOOK_LOCAL_RECEIVERS/);
    for (const value of ['http://10.0.0.5:80', 'https://localhost:4010', 'http://localhost:4010/x', '*', ','])
      expect(() => load('test', value)).toThrow(/CRM_WEBHOOK_LOCAL_RECEIVERS/);
    const local = { localReceivers: ['http://localhost:4010'] };
    for (const env of ['production', 'staging', '']) {
      vi.stubEnv('NODE_ENV', env);
      expect(() => createWebhookEgress({ clock, ...local })).toThrow(/NODE_ENV/);
      expect(() => createWebhookEgress({ clock, testSeams: {} })).toThrow(/NODE_ENV/);
      expect(() => createWebhookEgress({ clock, localReceivers: [] })).not.toThrow();
    }
    vi.unstubAllEnvs();
  });
});
