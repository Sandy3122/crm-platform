// M12-12a: webhook signatures by the Standard Webhooks specification. The published examples are reproduced byte for byte,
// and the specification's own library (`standardwebhooks` 1.4.2, tests only) verifies what we sign.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Webhook, WebhookAsymmetric, WebhookAsymmetricSigner } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { signWebhook, WebhookSigningError } from '../src/platform/egress/index.ts';

// spec/standard-webhooks.md, "Asymmetric signatures" (read 2026-12-22): public example values, not a credential
const V2A = {
  seed: '4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=',
  endpointId: 'ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb',
  id: 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W',
  seconds: 1674087231,
  body: '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
  signature: 'v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==',
};
// The specification shows a v1 signature but not its key, so it cannot be recomputed. The v1 example with a key is the one
// in the specification's own repository: libraries/javascript/src/webhook.test.ts, "sign function works" (read 2026-12-22)
const V1 = {
  bytes: 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  seconds: 1614265330,
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};

const message = (m: { id: string; seconds: number; body: string; endpointId?: string }) => ({
  id: m.id,
  endpointId: m.endpointId ?? 'ep_test',
  timestamp: new Date(m.seconds * 1000),
  body: Buffer.from(m.body),
});
const newV2aKey = () => `whsk_${randomBytes(32).toString('base64')}`;
const newV1Key = (bytes = 32) => `whsec_${randomBytes(bytes).toString('base64')}`;

describe('signWebhook', () => {
  it('reproduces the published v2a example byte for byte', () => {
    expect(signWebhook(message(V2A), [`whsk_${V2A.seed}`])).toEqual({
      'webhook-id': V2A.id,
      'webhook-timestamp': '1674087231',
      'webhook-signature': V2A.signature,
    });
  });

  it('reproduces the published v1 example byte for byte', () => {
    expect(signWebhook(message(V1), [`whsec_${V1.bytes}`])['webhook-signature']).toBe(V1.signature);
    // and by a third implementation
    const hexKey = Buffer.from(V1.bytes, 'base64').toString('hex');
    const mac = execFileSync(
      'openssl',
      ['dgst', '-sha256', '-mac', 'HMAC', '-macopt', `hexkey:${hexKey}`, '-binary'],
      { input: `${V1.id}.${V1.seconds}.${V1.body}` },
    );
    expect(`v1,${mac.toString('base64')}`).toBe(V1.signature);
  });

  it('is verified by standardwebhooks, both schemes, both keys of a rotation, and only for its own endpoint', () => {
    const [current, old, hmac] = [newV2aKey(), newV2aKey(), newV1Key()];
    const m = {
      id: 'msg_1',
      endpointId: 'ep_1',
      timestamp: new Date(), // the library checks the message against the real time
      body: Buffer.from('{"name":"Zoë"}'),
    };
    const headers = { ...signWebhook(m, [current, old, hmac]) };
    const text = m.body.toString();
    for (const key of [current, old]) {
      const publicKey = new WebhookAsymmetricSigner(key).publicKey();
      expect(new WebhookAsymmetric('ep_1', [publicKey]).verify(text, headers)).toEqual({ name: 'Zoë' });
      expect(() => new WebhookAsymmetric('ep_2', [publicKey]).verify(text, headers)).toThrow();
    }
    expect(new Webhook(hmac).verify(text, headers)).toEqual({ name: 'Zoë' });
    expect(() => new Webhook(hmac).verify(`${text} `, headers)).toThrow();
  });

  it('refuses an unusable key or id, and the error holds no part of the key', () => {
    const m = message(V1);
    const bad = [
      newV1Key(23),
      newV1Key(65),
      `whsk_${randomBytes(31).toString('base64')}`,
      `${newV1Key()}!`,
      `whpk_${randomBytes(32).toString('base64')}`,
      '',
    ];
    for (const key of bad) {
      let error: unknown;
      try {
        signWebhook(m, [key]);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(WebhookSigningError);
      expect((error as Error).message).toBe('signing_key_invalid');
    }
    expect(() => signWebhook(m, [])).toThrow('signing_key_invalid');
    expect(() => signWebhook({ ...m, id: 'msg.1' }, [newV1Key()])).toThrow('signing_input_invalid');
    expect(() => signWebhook({ ...m, endpointId: 'ep.1' }, [newV2aKey()])).toThrow('signing_input_invalid');
  });
});
