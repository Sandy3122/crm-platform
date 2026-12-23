// M12-12b: the parts of a webhook endpoint that need no table: its key, its address when it is saved, what it subscribes to.
// Pure: no database, no real DNS.
import { Webhook, WebhookAsymmetric } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { createWebhookEgress, signWebhook } from '../src/platform/egress/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  auditedHost,
  checkWebhookAddress,
  newWebhookKey,
  readSubscriptions,
} from '../src/platform/webhooks/index.ts';

const body = '{"id":"1f81eb52-5198-4599-803e-771906343485"}';
const sign = (key: string) => ({
  ...signWebhook({ id: 'msg_1', endpointId: 'ep_1', timestamp: new Date(), body: Buffer.from(body) }, [key]),
});

describe('a new key', () => {
  it('v2a: the public key shown verifies what the stored key signs, and the private key is never for showing', () => {
    const k = newWebhookKey('v2a');
    expect(k.signingKey).toMatch(/^whsk_[A-Za-z0-9+/]{43}=$/);
    expect(k.publicKey).toMatch(/^whpk_[A-Za-z0-9+/]{43}=$/);
    expect(k.showOnce).toBeNull();
    const verifier = new WebhookAsymmetric('ep_1', [k.publicKey as string]);
    expect(verifier.verify(body, sign(k.signingKey))).toEqual(JSON.parse(body));
    expect(() => verifier.verify(body, sign(newWebhookKey('v2a').signingKey))).toThrow();
  });

  it('v1: the secret shown once verifies, and there is no public key', () => {
    const k = newWebhookKey('v1');
    expect(k.signingKey).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(k.publicKey).toBeNull();
    expect(new Webhook(k.showOnce as string).verify(body, sign(k.signingKey))).toEqual(JSON.parse(body));
    expect(newWebhookKey('v1').signingKey).not.toBe(k.signingKey);
  });
});

describe('the address at save time', () => {
  const names: Record<string, string[]> = {
    'hooks.example.com': ['93.184.215.14'],
    'inside.example.com': ['10.0.0.5'],
    'mixed.example.com': ['93.184.215.14', '169.254.169.254'],
  };
  const asked: string[] = [];
  const egress = createWebhookEgress({
    clock: new TestClock('2026-12-23T08:00:00Z'),
    testSeams: {
      resolver: () => ({
        resolve4: async (host) => {
          asked.push(host);
          const found = names[host];
          if (found) return found;
          throw Object.assign(new Error('dns'), { code: 'ENOTFOUND' });
        },
        resolve6: async () => [],
        cancel: () => {},
      }),
    },
  });
  const check = (url: string) => checkWebhookAddress(egress, url);

  it('takes https on 443 with a public host name, and answers the form that is stored', async () => {
    expect(await check('https://HOOKS.example.com:443/in/abc?k=1')).toEqual({
      ok: true,
      url: 'https://hooks.example.com/in/abc?k=1',
      host: 'hooks.example.com',
    });
  });

  it.each([
    'http://hooks.example.com/in',
    'https://hooks.example.com:8443/in',
    'https://user:pw@hooks.example.com/in',
    'https://hooks.example.com/in#part',
    'https://93.184.215.14/in',
    'https://[2606:2800:21f::1]/in',
    'https://2130706433/in',
    'https://localhost/in',
    'ftp://hooks.example.com/in',
    'not an address',
  ])('refuses %s before any DNS question', async (url) => {
    asked.length = 0;
    expect(await check(url)).toEqual({ ok: false, code: 'address_invalid' });
    expect(asked).toEqual([]);
  });

  it('a private host, a mixed one and an unknown name get the same answer', async () => {
    for (const host of ['inside', 'mixed', 'nobody'])
      expect(await check(`https://${host}.example.com/in`), host).toEqual({
        ok: false,
        code: 'address_unusable',
      });
  });

  it('a host name too long for an audit value is left out of it', () => {
    expect(auditedHost('hooks.example.com')).toBe('hooks.example.com');
    expect(auditedHost(`${'a'.repeat(60)}.example.com`)).toBeNull();
  });
});

describe('subscriptions', () => {
  it('joins repeats and sorts', () => {
    expect(
      readSubscriptions([
        { resource_type: 'deal', change_types: ['updated'] },
        { resource_type: 'contact', change_types: ['updated', 'erased', 'updated'] },
        { resource_type: 'deal', change_types: ['created'] },
      ]),
    ).toEqual({
      ok: true,
      subscriptions: [
        { resource_type: 'contact', change_types: ['erased', 'updated'] },
        { resource_type: 'deal', change_types: ['created', 'updated'] },
      ],
    });
  });

  it.each([
    ['unknown_resource_type', [{ resource_type: 'patient', change_types: ['created'] }]],
    ['unknown_resource_type', [{ resource_type: 'external_operation', change_types: ['created'] }]],
    ['unknown_resource_type', [{ resource_type: 'constructor', change_types: ['created'] }]],
    ['unknown_change_type', [{ resource_type: 'contact', change_types: ['created', 'read'] }]],
    ['empty', [{ resource_type: 'contact', change_types: [] }]],
    ['empty', []],
  ])('refuses as %s', (code, asked) => {
    expect(readSubscriptions(asked)).toEqual({ ok: false, code });
  });
});

it('the platform catalogue holds webhooks.manage', () => {
  expect(platformPermissions().has('webhooks.manage')).toBe(true);
});
