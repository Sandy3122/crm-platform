// The guard of test/support/network-guard.ts itself. Only reserved names (RFC 2606) and documentation addresses (RFC 5737, 3849)
// are used. What is refused must carry the guard's own code: an ordinary network error would mean something had left.
import { execFile, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import { promises as dnsPromises, lookup, resolve4 } from 'node:dns';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { BLOCKED, expectRefused, takeUnannounced } from './support/network-guard.ts';

const NAME = 'example.invalid';
const V4 = '192.0.2.1';
const V6 = '2001:db8::1';
expectRefused(NAME, V4, V6);
interface Failure {
  code?: string;
  message?: string;
  cause?: Failure;
}
const failed = (e: { once(event: 'error', cb: (e: Error) => void): unknown }) =>
  new Promise<Failure>((done) => e.once('error', (x) => done(x as Failure)));
const rejected = (p: Promise<unknown>): Promise<Failure> =>
  p.then(
    () => ({ code: 'reached' }),
    (e) => (e.cause ?? e) as Failure,
  );

it('refuses fetch, http, https, http2, tls, net, UDP and name lookups to another machine, and names the host', async () => {
  const own = {
    lookup: (_: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
      o.all ? cb(null, [{ address: V4, family: 4 }]) : cb(null, V4, 4),
  };
  const udp = dgram.createSocket('udp4');
  // as on GitHub's machines: the default name server is a forwarder on this machine, which asks the outside
  const askAt = (...servers: string[]) => {
    const r = new dnsPromises.Resolver({ timeout: 100, tries: 1 });
    r.setServers(servers);
    return rejected(r.resolveTxt(NAME));
  };
  const attempts: [string, Promise<Failure>][] = [
    [NAME, rejected(fetch(`https://${NAME}/`))],
    [V4, rejected(fetch(`http://${V4}/`))],
    [V4, failed(http.get(`http://${V4}/`))],
    [NAME, failed(https.get(`https://${NAME}/`))],
    [V4, failed(http.get({ host: NAME, ...own } as http.RequestOptions))],
    [NAME, failed(http2.connect(`https://${NAME}`))],
    [V6, failed(tls.connect(443, V6))],
    [V4, failed(net.connect(5432, V4))],
    [NAME, failed(new net.Socket().connect({ host: NAME, port: 25 }))],
    [NAME, rejected(promisify(lookup)(NAME))],
    [NAME, rejected(dnsPromises.lookup(NAME))],
    [NAME, rejected(promisify(resolve4)(NAME))],
    [NAME, rejected(new dnsPromises.Resolver().resolveTxt(NAME))],
    [NAME, askAt('127.0.0.53')],
    [NAME, askAt('127.0.0.1:53')],
    [NAME, askAt('[::1]:53')],
    [NAME, askAt('127.0.0.1:9', V4)],
    [V4, rejected((async () => udp.send('x', 9, V4))())],
  ];
  for (const [i, [host, attempt]] of attempts.entries()) {
    const e = await attempt;
    expect(e.code, `attempt ${i}: ${e.message}`).toBe(BLOCKED);
    expect(e.message).toContain(host);
  }
  udp.close();
});

it('leaves this machine alone: fetch and an own lookup that ends on loopback', async () => {
  const server = http.createServer((_, res) => res.end('here'));
  await new Promise<void>((up) => server.listen(0, '127.0.0.1', up));
  const { port } = server.address() as AddressInfo;
  try {
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('here');
    const status = await new Promise((done, no) =>
      http
        .get(
          {
            host: NAME,
            port,
            agent: false,
            lookup: (_, o, cb) =>
              o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4),
          },
          (res) => done(res.resume().statusCode),
        )
        .on('error', no),
    );
    expect(status).toBe(200);
  } finally {
    server.close();
  }
});

it('covers the Node processes a test starts, also with an environment of their own, and their children', async () => {
  const script = `fetch('http://${V4}/').catch((e) => console.log(e.cause.code))`;
  const env = { PATH: process.env.PATH ?? '' };
  const sync = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  expect(sync.stdout.trim(), sync.stderr).toBe(BLOCKED);
  const nested = `require('node:child_process').execFile(process.execPath, ['-e', ${JSON.stringify(script)}], { env: {} }, (e, out) => console.log(out))`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', nested], { env });
  expect(stdout.trim()).toBe(BLOCKED);
});

it('writes down a refusal that the program swallows, so the run can fail for it, unless the test announced the host', () => {
  const log = process.env.TEST_NETWORK_GUARD_LOG;
  const swallow = `fetch('http://${V4}/').catch(() => {})`;
  const run = () => expect(spawnSync(process.execPath, ['-e', swallow]).status).toBe(0);
  process.env.TEST_NETWORK_GUARD_LOG = join(tmpdir(), `crm-network-guard-own-${process.pid}.log`);
  try {
    expectRefused(NAME);
    run();
    expect(takeUnannounced()).toEqual([
      expect.stringMatching(/network-guard\.test\.ts\tconnection\t192\.0\.2\.1:80$/),
    ]);
    expectRefused(V4);
    run();
    expect(takeUnannounced()).toEqual([]);
  } finally {
    process.env.TEST_NETWORK_GUARD_LOG = log;
    expectRefused(NAME, V4, V6);
  }
});
