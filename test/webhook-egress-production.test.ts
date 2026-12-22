// M12-12a: the connection as production makes it, with no test seam. Node's own DNS and TLS functions are replaced here, so
// what the helper asks of them is seen exactly and nothing leaves this machine.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Tls from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { createWebhookEgress, signWebhook } from '../src/platform/egress/index.ts';

const seen = vi.hoisted(() => ({ connects: [] as Tls.ConnectionOptions[], port: 0, ca: '' }));
vi.mock('node:tls', async (original) => {
  const real = await original<typeof Tls>();
  const connect = (options: Tls.ConnectionOptions) => {
    seen.connects.push(options);
    return real.connect({ ...options, host: '127.0.0.1', port: seen.port, ca: seen.ca });
  };
  return { ...real, connect, default: { ...real, connect } };
});
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    resolve4 = async () => ['93.184.215.14'];
    resolve6 = async () => ['2606:4700::1111'];
    cancel() {}
  },
}));
afterEach(() => vi.unstubAllEnvs());

it('connects to the checked address itself, on 443, and asks TLS for the host name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crm-egress-prod-'));
  const [key, crt] = [join(dir, 'k.pem'), join(dir, 'c.pem')];
  const args = 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=x'.split(
    ' ',
  );
  const san = ['-addext', 'subjectAltName=DNS:receiver.example.com'];
  execFileSync('openssl', [...args, ...san, '-keyout', key, '-out', crt], { stdio: 'ignore' });
  seen.ca = readFileSync(crt, 'utf8');
  const server = createServer({ key: readFileSync(key), cert: seen.ca }, (_req, res) => res.end());
  rmSync(dir, { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  seen.port = (server.address() as AddressInfo).port;
  try {
    vi.stubEnv('NODE_ENV', 'production');
    const clock = new TestClock();
    const body = Buffer.from('{}');
    const signingKey = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
    const headers = signWebhook({ id: 'm', endpointId: 'e', timestamp: clock.now(), body }, [signingKey]);
    const answer = await createWebhookEgress({ clock }).post({
      url: 'https://receiver.example.com/hook',
      headers,
      body,
    });
    expect(answer.status).toBe(200);
    expect(seen.connects).toEqual([
      {
        host: '93.184.215.14',
        port: 443,
        servername: 'receiver.example.com',
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ALPNProtocols: ['http/1.1'],
      },
    ]);
  } finally {
    server.close();
  }
});
