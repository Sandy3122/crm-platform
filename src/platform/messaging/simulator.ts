// An in-memory MessagingChannel for tests and the demo (M4-01). It behaves like the contract says a provider does:
// accepted is not delivered, statuses only move forward, a repeated send is a repeated message (no idempotency key),
// an unknown outcome is possible, templates are read only. `controls` is the test side: it is not part of the channel.
import type { Clock } from '../clock/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { MessagingError, type MessagingErrorCode } from './errors.ts';
import {
  type ChannelCapabilities,
  type ChannelHealth,
  type ConsentMirror,
  type ContactRef,
  type MessageStatus,
  type MessageStatusRead,
  type MessagingChannel,
  mergeStatus,
  type ProviderTemplate,
  type SendReceipt,
  type SendRequest,
  type WebhookEvent,
  type WebhookInfo,
  type WebhookRegistration,
} from './types.ts';

const DIGITS = /^[1-9][0-9]{6,14}$/;

interface SimMessage {
  readonly attemptId: string;
  readonly providerMessageId: string;
  readonly request: SendRequest;
  status: MessageStatus;
  at: Date;
  failureCodes: number[];
}

interface SimWebhook {
  url: string;
  events: readonly WebhookEvent[];
  disabled: boolean;
}

export interface SimulatorControls {
  /** Every message the provider accepted, in order. A repeated send appears twice (no idempotency key). */
  readonly messages: readonly SimMessage[];
  /** The next send is refused with this code; nothing is sent. */
  failNextSend(code: MessagingErrorCode): void;
  /** The next send ends with an unknown outcome; `reached` says whether the patient actually got it. */
  loseNextSend(opts: { reached: boolean }): void;
  /** A provider event: moves the status forward only (see `mergeStatus`). Returns the status after the event. */
  applyStatus(
    providerMessageId: string,
    status: MessageStatus,
    failureCodes?: readonly number[],
  ): MessageStatus;
  setTemplate(t: ProviderTemplate): void;
  setHealth(h: Partial<ChannelHealth>): void;
  /** The provider disables a webhook after repeated failures. */
  disableWebhook(providerWebhookId: string): void;
  consentOf(contact: ContactRef): ConsentMirror | undefined;
  /** Make every call fail with this code until cleared (a bad key, an outage). */
  failAll(code: MessagingErrorCode | undefined): void;
}

export interface SimulatedChannel {
  readonly channel: MessagingChannel;
  readonly controls: SimulatorControls;
}

const contactKey = (c: ContactRef): string => (c.kind === 'phone' ? `p:${c.digits}` : `u:${c.id}`);

function checkContact(c: ContactRef): void {
  if (c.kind === 'phone' ? !DIGITS.test(c.digits) : c.id.length === 0)
    throw new MessagingError('invalid_request');
}

export function createSimulatedChannel(opts: {
  clock: Clock;
  templates?: readonly ProviderTemplate[];
}): SimulatedChannel {
  const { clock } = opts;
  const messages: SimMessage[] = [];
  const byId = new Map<string, SimMessage>();
  const templates = new Map<string, ProviderTemplate>();
  const webhooks = new Map<string, SimWebhook>();
  const consent = new Map<string, ConsentMirror>();
  let health: ChannelHealth = {
    ok: true,
    qualityRating: 'high',
    tier: 'TIER_1K',
    accountStatus: 'verified',
    broadcastLimit: 1000,
  };
  let failNext: MessagingErrorCode | undefined;
  let loseNext: { reached: boolean } | undefined;
  let failAll: MessagingErrorCode | undefined;

  const tkey = (name: string, language: string): string => `${name}\u0000${language}`;
  for (const t of opts.templates ?? []) templates.set(tkey(t.name, t.language), t);

  // a read is harmless to repeat: an unknown outcome on a read is just `unavailable` (errors.ts)
  const guard = (isSend = false): void => {
    if (failAll === undefined) return;
    throw new MessagingError(failAll === 'outcome_unknown' && !isSend ? 'unavailable' : failAll);
  };
  const capabilities: ChannelCapabilities = { providerUserRecipients: true, quickReplyPayloads: true };

  const channel: MessagingChannel = {
    provider: 'simulator',
    capabilities,

    async send(request: SendRequest): Promise<SendReceipt> {
      // taken first, so a refused send can never leave it armed for a later one
      const lose = loseNext;
      loseNext = undefined;
      guard(true);
      if (!isUuid(request.attemptId)) throw new MessagingError('invalid_request');
      checkContact(request.to);
      if (failNext !== undefined) {
        const code = failNext;
        failNext = undefined;
        throw new MessagingError(code);
      }
      if (request.content.kind === 'text') {
        if (request.content.body.trim().length === 0) throw new MessagingError('invalid_request');
      } else if (request.content.kind === 'media') {
        // M15-IX group B: a staff file goes by the link the send path made (never without one)
        if (request.content.link === undefined) throw new MessagingError('invalid_request');
      } else {
        const t = templates.get(tkey(request.content.templateName, request.content.language));
        if (!t) throw new MessagingError('template_unknown');
        if (t.status !== 'APPROVED') throw new MessagingError('template_not_approved');
      }
      const now = clock.now();
      const providerMessageId = uuidv7(now.getTime());
      if (lose !== undefined && !lose.reached) throw new MessagingError('outcome_unknown');
      const m: SimMessage = {
        attemptId: request.attemptId,
        providerMessageId,
        request,
        status: 'accepted',
        at: now,
        failureCodes: [],
      };
      messages.push(m);
      byId.set(providerMessageId, m);
      if (lose !== undefined) throw new MessagingError('outcome_unknown'); // reached, but the answer was lost
      return { providerMessageId, acceptedAt: now };
    },

    async readStatus(providerMessageId: string): Promise<MessageStatusRead> {
      guard();
      const m = byId.get(providerMessageId);
      if (!m) throw new MessagingError('not_found');
      return { status: m.status, at: m.at, failureCodes: [...m.failureCodes] };
    },

    async listTemplates() {
      guard();
      return [...templates.values()];
    },

    async getTemplate(name: string, language: string) {
      guard();
      return templates.get(tkey(name, language));
    },

    async mirrorConsent(contact: ContactRef, c: ConsentMirror): Promise<void> {
      guard();
      checkContact(contact);
      consent.set(contactKey(contact), { message: c.message, marketing: c.marketing });
    },

    async registerWebhook(reg: WebhookRegistration) {
      guard();
      if (!/^https:\/\//.test(reg.callbackUrl) || reg.events.length === 0)
        throw new MessagingError('invalid_request');
      const providerWebhookId = uuidv7(clock.now().getTime());
      webhooks.set(providerWebhookId, { url: reg.callbackUrl, events: [...reg.events], disabled: false });
      return { providerWebhookId };
    },

    async listWebhooks(ownCallbackUrls: readonly string[]): Promise<readonly WebhookInfo[]> {
      guard();
      return [...webhooks.entries()].map(([id, w]) => ({
        providerWebhookId: id,
        ours: ownCallbackUrls.includes(w.url),
        disabled: w.disabled,
        events: [...w.events],
      }));
    },

    async reRegisterWebhook(providerWebhookId: string, reg: WebhookRegistration): Promise<void> {
      guard();
      const w = webhooks.get(providerWebhookId);
      if (!w) throw new MessagingError('not_found');
      if (!/^https:\/\//.test(reg.callbackUrl) || reg.events.length === 0)
        throw new MessagingError('invalid_request');
      w.url = reg.callbackUrl;
      w.events = [...reg.events];
      w.disabled = false;
    },

    async removeWebhook(providerWebhookId: string): Promise<void> {
      guard();
      if (!webhooks.delete(providerWebhookId)) throw new MessagingError('not_found');
    },

    async health(): Promise<ChannelHealth> {
      if (failAll !== undefined) {
        return {
          ok: false,
          qualityRating: 'unknown',
          tier: undefined,
          accountStatus: undefined,
          broadcastLimit: undefined,
        };
      }
      return { ...health };
    },
  };

  const controls: SimulatorControls = {
    messages,
    failNextSend: (code) => {
      failNext = code;
    },
    loseNextSend: (o) => {
      loseNext = o;
    },
    applyStatus: (providerMessageId, status, failureCodes = []) => {
      const m = byId.get(providerMessageId);
      if (!m) throw new Error('simulator: unknown message');
      const next = mergeStatus(m.status, status);
      if (next !== m.status) {
        m.status = next;
        m.at = clock.now();
        if (next === 'failed') m.failureCodes = [...failureCodes];
      }
      return m.status;
    },
    setTemplate: (t) => {
      templates.set(tkey(t.name, t.language), t);
    },
    setHealth: (h) => {
      health = { ...health, ...h };
    },
    disableWebhook: (id) => {
      const w = webhooks.get(id);
      if (w) w.disabled = true;
    },
    consentOf: (c) => consent.get(contactKey(c)),
    failAll: (code) => {
      failAll = code;
    },
  };

  return { channel, controls };
}
