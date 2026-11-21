// The contract every MessagingChannel adapter must meet (PADR-081; M4-01). The simulator runs it now; the Gallabox
// client runs the same cases over a local fake in M4-04 ("one contract suite, two implementations").
//
// A case is a plain async function that throws when the contract is broken, so the same cases can be run by the
// test file AND against deliberately broken channels to prove the suite catches them (a check is trusted only after
// it fails on purpose). Everything here uses synthetic values: numbers in a reserved test range, no real person.
import { expect } from 'vitest';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  type ContactRef,
  isMessagingError,
  type MessageStatus,
  type MessagingChannel,
  type MessagingErrorCode,
  type ProviderTemplate,
  type SendRequest,
} from '../../src/platform/messaging/index.ts';

/** The test side of an adapter: how a provider event or a fault is produced. The simulator and the fake provide it. */
export interface ContractHarness {
  readonly channel: MessagingChannel;
  /** Make a template exist on the provider with this state. */
  seedTemplate(t: ProviderTemplate): void;
  failNextSend(code: MessagingErrorCode): void;
  /** Every call fails with this code until cleared (a refused key, an outage). */
  failAll(code: MessagingErrorCode | undefined): void;
  loseNextSend(opts: { reached: boolean }): void;
  /** A provider status event. */
  applyStatus(providerMessageId: string, status: MessageStatus, failureCodes?: readonly number[]): void;
  disableWebhook(providerWebhookId: string): void;
  /** How many messages the provider has accepted (so a hidden retry or a lost send is visible). */
  acceptedCount(): number;
  consentOf(contact: ContactRef): { message: boolean; marketing: boolean } | undefined;
}

export interface ContractCase {
  readonly name: string;
  readonly run: (h: ContractHarness) => Promise<void>;
}

const PHONE: ContactRef = { kind: 'phone', digits: '971500000001' }; // synthetic
const OTHER_PHONE: ContactRef = { kind: 'phone', digits: '971500000002' };

const APPROVED: ProviderTemplate = {
  providerTemplateId: 'tpl-1',
  name: 'visit_reminder',
  language: 'en',
  category: 'UTILITY',
  status: 'APPROVED',
};
const PENDING: ProviderTemplate = {
  ...APPROVED,
  providerTemplateId: 'tpl-2',
  name: 'new_offer',
  category: 'MARKETING',
  status: 'PENDING',
};

const text = (to: ContactRef = PHONE, body = 'Synthetic hello'): SendRequest => ({
  attemptId: uuidv7(),
  to,
  content: { kind: 'text', body },
});

const ERROR_OWN_PROPERTIES = ['stack', 'message', 'name', 'code', 'sent', 'retryAt'];

async function expectError(
  p: Promise<unknown>,
  code: MessagingErrorCode | readonly MessagingErrorCode[],
  sent: 'no' | 'unknown',
): Promise<void> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(isMessagingError(e), 'expected a MessagingError').toBe(true);
  if (isMessagingError(e)) {
    expect(Array.isArray(code) ? code : [code]).toContain(e.code);
    expect(e.sent).toBe(sent);
    expect(e.message).toBe(`messaging: ${e.code}`); // nothing from the provider or the request is in the message
    // and nothing is attached to the error object either (a URL, a body, a number)
    expect(Object.getOwnPropertyNames(e).filter((k) => !ERROR_OWN_PROPERTIES.includes(k))).toEqual([]);
  }
}

export const messagingContract: readonly ContractCase[] = [
  {
    name: 'a text send is accepted and returns an id; accepted is not delivered',
    run: async (h) => {
      const r = await h.channel.send(text());
      expect(r.providerMessageId.length).toBeGreaterThan(0);
      const s = await h.channel.readStatus(r.providerMessageId);
      expect(s.status).toBe('accepted');
      expect(h.acceptedCount()).toBe(1);
    },
  },
  {
    name: 'a sender with no phone number (a provider user id) is sent to, or refused as unsupported, as the adapter declares',
    run: async (h) => {
      const req = text({ kind: 'provider_user', id: 'bsuid-synthetic-1' });
      if (h.channel.capabilities.providerUserRecipients) {
        expect((await h.channel.send(req)).providerMessageId.length).toBeGreaterThan(0);
      } else {
        await expectError(h.channel.send(req), 'unsupported', 'no');
        await expectError(
          h.channel.mirrorConsent(req.to, { message: true, marketing: false }),
          'unsupported',
          'no',
        );
        expect(h.acceptedCount()).toBe(0);
      }
      await expectError(
        h.channel.send(text({ kind: 'provider_user', id: '' })),
        ['invalid_request', 'unsupported'],
        'no',
      );
    },
  },
  {
    name: 'a repeated send is a repeated message: the provider has no idempotency key and the channel adds none',
    run: async (h) => {
      const req = text();
      const a = await h.channel.send(req);
      const b = await h.channel.send(req);
      expect(a.providerMessageId).not.toBe(b.providerMessageId);
      expect(h.acceptedCount()).toBe(2);
    },
  },
  {
    name: 'an approved template is sent; an unknown or unapproved one is refused with nothing sent (the registry check is the send path)',
    run: async (h) => {
      h.seedTemplate(APPROVED);
      h.seedTemplate(PENDING);
      const tpl = (name: string, language = 'en'): SendRequest => ({
        attemptId: uuidv7(),
        to: PHONE,
        content: { kind: 'template', templateName: name, language, bodyValues: { Name: 'Synthetic' } },
      });
      const ok = await h.channel.send(tpl('visit_reminder'));
      expect(ok.providerMessageId.length).toBeGreaterThan(0);
      // the provider may say invalid_request when it cannot tell which of the two it is (no error body is documented)
      const refusals = ['template_unknown', 'template_not_approved', 'invalid_request'] as const;
      await expectError(h.channel.send(tpl('does_not_exist')), refusals, 'no');
      await expectError(h.channel.send(tpl('new_offer')), refusals, 'no');
      expect(h.acceptedCount()).toBe(1);
    },
  },
  {
    name: 'a bad number, an empty text or a bad attempt id is refused and nothing is sent',
    run: async (h) => {
      await expectError(h.channel.send(text({ kind: 'phone', digits: '12ab' })), 'invalid_request', 'no');
      await expectError(h.channel.send(text(PHONE, '   ')), 'invalid_request', 'no');
      await expectError(h.channel.send({ ...text(), attemptId: 'not-a-uuid' }), 'invalid_request', 'no');
      expect(h.acceptedCount()).toBe(0);
    },
  },
  {
    name: 'a refusal says nothing was sent and sends nothing',
    run: async (h) => {
      for (const code of ['auth_failed', 'rate_limited', 'invalid_request'] as const) {
        h.failNextSend(code);
        await expectError(h.channel.send(text()), code, 'no');
      }
      expect(h.acceptedCount()).toBe(0);
    },
  },
  {
    name: 'an unknown outcome is reported as unknown and is never retried by the channel',
    run: async (h) => {
      h.loseNextSend({ reached: true });
      await expectError(h.channel.send(text()), 'outcome_unknown', 'unknown');
      expect(h.acceptedCount()).toBe(1); // it went once; the channel did not send it a second time
      h.loseNextSend({ reached: false });
      await expectError(h.channel.send(text()), 'outcome_unknown', 'unknown');
      expect(h.acceptedCount()).toBe(1); // lost before the provider: still not retried
    },
  },
  {
    name: 'a delivery status never moves backwards; a duplicate event changes nothing',
    run: async (h) => {
      const { providerMessageId: id } = await h.channel.send(text());
      const order: MessageStatus[] = ['sent', 'delivered', 'read', 'sent', 'delivered', 'read', 'accepted'];
      const seen: MessageStatus[] = [];
      for (const s of order) {
        h.applyStatus(id, s);
        seen.push((await h.channel.readStatus(id)).status);
      }
      expect(seen).toEqual(['sent', 'delivered', 'read', 'read', 'read', 'read', 'read']);
    },
  },
  {
    name: 'a failure ends an undelivered message with its codes; a late failure never undoes a delivered one',
    run: async (h) => {
      const a = await h.channel.send(text(PHONE));
      h.applyStatus(a.providerMessageId, 'sent');
      h.applyStatus(a.providerMessageId, 'failed', [131026]);
      const sa = await h.channel.readStatus(a.providerMessageId);
      expect(sa.status).toBe('failed');
      expect(sa.failureCodes).toEqual([131026]);
      h.applyStatus(a.providerMessageId, 'delivered');
      expect((await h.channel.readStatus(a.providerMessageId)).status).toBe('failed');

      const b = await h.channel.send(text(OTHER_PHONE));
      h.applyStatus(b.providerMessageId, 'delivered');
      h.applyStatus(b.providerMessageId, 'failed', [131026]);
      expect((await h.channel.readStatus(b.providerMessageId)).status).toBe('delivered');
    },
  },
  {
    name: 'reading the status of an unknown message is not_found',
    run: async (h) => {
      await expectError(h.channel.readStatus('no-such-message'), 'not_found', 'no');
    },
  },
  {
    name: 'templates are listed and read, by name and language; there is no way to create one',
    run: async (h) => {
      h.seedTemplate(APPROVED);
      const all = await h.channel.listTemplates();
      expect(all.map((t) => t.name)).toContain('visit_reminder');
      expect(await h.channel.getTemplate('visit_reminder', 'en')).toMatchObject({
        category: 'UTILITY',
        status: 'APPROVED',
      });
      expect(await h.channel.getTemplate('visit_reminder', 'xx')).toBeUndefined();
      expect('createTemplate' in h.channel).toBe(false);
    },
  },
  {
    name: 'consent is mirrored to the provider; the channel offers no way to read it back for a decision',
    run: async (h) => {
      await h.channel.mirrorConsent(PHONE, { message: true, marketing: false });
      expect(h.consentOf(PHONE)).toEqual({ message: true, marketing: false });
      expect('readConsent' in h.channel).toBe(false);
    },
  },
  {
    name: 'webhooks: register, list (only ours marked), a disabled one is seen and re-registered, remove',
    run: async (h) => {
      const own = 'https://crm.example.invalid/webhooks/gallabox/token-synthetic-aaaaaaaaaaaaaaaaaaaaaaaa';
      const foreign = 'https://other.example.invalid/hook';
      const a = await h.channel.registerWebhook({
        callbackUrl: own,
        events: ['message_received', 'message_status', 'template_status'],
      });
      const b = await h.channel.registerWebhook({ callbackUrl: foreign, events: ['message_status'] });
      let list = await h.channel.listWebhooks([own]);
      expect(list.find((w) => w.providerWebhookId === a.providerWebhookId)?.ours).toBe(true);
      expect(list.find((w) => w.providerWebhookId === b.providerWebhookId)?.ours).toBe(false);
      // no read ever returns a URL or the token inside it
      expect(JSON.stringify(list)).not.toContain('token-synthetic');
      expect(JSON.stringify(list)).not.toContain('example.invalid');

      h.disableWebhook(a.providerWebhookId);
      list = await h.channel.listWebhooks([own]);
      expect(list.find((w) => w.providerWebhookId === a.providerWebhookId)?.disabled).toBe(true);
      await h.channel.reRegisterWebhook(a.providerWebhookId, {
        callbackUrl: own,
        events: ['message_received'],
      });
      list = await h.channel.listWebhooks([own]);
      expect(list.find((w) => w.providerWebhookId === a.providerWebhookId)).toMatchObject({
        disabled: false,
        ours: true,
      });
      // after a token rotation the old URL is still in the set, so the old webhook is still found as ours
      const rotated =
        'https://crm.example.invalid/webhooks/gallabox/token-synthetic-bbbbbbbbbbbbbbbbbbbbbbbb';
      list = await h.channel.listWebhooks([rotated, own]);
      expect(list.find((w) => w.providerWebhookId === a.providerWebhookId)?.ours).toBe(true);
      list = await h.channel.listWebhooks([rotated]);
      expect(list.find((w) => w.providerWebhookId === a.providerWebhookId)?.ours).toBe(false);

      await h.channel.removeWebhook(a.providerWebhookId);
      await expectError(h.channel.removeWebhook(a.providerWebhookId), 'not_found', 'no');
      await expectError(
        h.channel.reRegisterWebhook('nope', { callbackUrl: own, events: ['message_status'] }),
        'not_found',
        'no',
      );
    },
  },
  {
    name: 'a webhook must be https and name at least one event',
    run: async (h) => {
      await expectError(
        h.channel.registerWebhook({
          callbackUrl: 'http://crm.example.invalid/x',
          events: ['message_status'],
        }),
        'invalid_request',
        'no',
      );
      await expectError(
        h.channel.registerWebhook({ callbackUrl: 'https://crm.example.invalid/x', events: [] }),
        'invalid_request',
        'no',
      );
    },
  },
  {
    name: 'health answers ok with the quality, tier and status only',
    run: async (h) => {
      const hl = await h.channel.health();
      expect(hl.ok).toBe(true);
      expect(Object.keys(hl).sort()).toEqual([
        'accountStatus',
        'broadcastLimit',
        'ok',
        'qualityRating',
        'tier',
      ]);
    },
  },
  {
    name: 'a refused key or an outage makes health ok:false instead of throwing; a read never says "may have been sent"',
    run: async (h) => {
      h.failAll('auth_failed');
      expect((await h.channel.health()).ok).toBe(false);
      await expectError(h.channel.listTemplates(), 'auth_failed', 'no');
      h.failAll('outcome_unknown');
      await expectError(h.channel.readStatus('x'), 'unavailable', 'no');
      await expectError(h.channel.send(text()), 'outcome_unknown', 'unknown');
      h.failAll(undefined);
      expect((await h.channel.health()).ok).toBe(true);
    },
  },
  {
    name: 'an armed unknown outcome does not carry over from a refused send to a later one',
    run: async (h) => {
      h.loseNextSend({ reached: true });
      await expectError(h.channel.send(text(PHONE, '   ')), 'invalid_request', 'no'); // refused before it could be sent
      const r = await h.channel.send(text()); // a clean send is a clean send
      expect(r.providerMessageId.length).toBeGreaterThan(0);
    },
  },
  {
    name: 'no error message or property carries a number, text or id from the request',
    run: async (h) => {
      const req = text({ kind: 'phone', digits: '971500000009' }, 'Synthetic secret body 12345');
      h.failNextSend('invalid_request');
      const e = await h.channel.send(req).then(
        () => undefined,
        (err: unknown) => err,
      );
      const dump = JSON.stringify(e, Object.getOwnPropertyNames(e as object));
      for (const bad of ['971500000009', 'secret body', req.attemptId]) expect(dump).not.toContain(bad);
    },
  },
];
