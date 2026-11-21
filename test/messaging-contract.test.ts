// The MessagingChannel contract, run on the simulator (M4-01), and on deliberately broken channels to show the
// contract catches each fault (a check is trusted only after it fails on purpose).
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  createSimulatedChannel,
  type MessageStatus,
  type MessagingChannel,
  MessagingError,
} from '../src/platform/messaging/index.ts';
import { type ContractCase, type ContractHarness, messagingContract } from './support/messaging-contract.ts';

function simulatorHarness(wrap?: (c: MessagingChannel) => MessagingChannel): ContractHarness {
  const sim = createSimulatedChannel({ clock: new TestClock() });
  return {
    channel: wrap ? wrap(sim.channel) : sim.channel,
    seedTemplate: sim.controls.setTemplate,
    failNextSend: sim.controls.failNextSend,
    failAll: sim.controls.failAll,
    loseNextSend: sim.controls.loseNextSend,
    applyStatus: (id, s, codes) => {
      sim.controls.applyStatus(id, s, codes);
    },
    disableWebhook: sim.controls.disableWebhook,
    acceptedCount: () => sim.controls.messages.length,
    consentOf: sim.controls.consentOf,
  };
}

describe('MessagingChannel contract: simulator', () => {
  for (const c of messagingContract) {
    it(c.name, async () => {
      await c.run(simulatorHarness());
    });
  }
});

async function fails(c: ContractCase, h: ContractHarness): Promise<boolean> {
  try {
    await c.run(h);
    return false;
  } catch {
    return true;
  }
}
const named = (part: string): ContractCase => {
  const c = messagingContract.find((x) => x.name.includes(part));
  if (!c) throw new Error(`no contract case containing: ${part}`);
  return c;
};

describe('the contract fails on a broken channel (mutation checks)', () => {
  it('a channel that retries an unknown outcome by itself is caught', async () => {
    const h = simulatorHarness((c) => ({
      ...c,
      send: async (r) => {
        try {
          return await c.send(r);
        } catch (e) {
          if (e instanceof MessagingError && e.code === 'outcome_unknown') return c.send(r); // the forbidden retry
          throw e;
        }
      },
    }));
    expect(await fails(named('never retried'), h)).toBe(true);
  });

  it('a channel that de-duplicates sends (hides the missing idempotency key) is caught', async () => {
    const seen = new Map<string, Awaited<ReturnType<MessagingChannel['send']>>>();
    const h = simulatorHarness((c) => ({
      ...c,
      send: async (r) => {
        const key = JSON.stringify(r.content) + JSON.stringify(r.to);
        const hit = seen.get(key);
        if (hit) return hit;
        const out = await c.send(r);
        seen.set(key, out);
        return out;
      },
    }));
    expect(await fails(named('repeated send'), h)).toBe(true);
  });

  it('a status that is overwritten instead of merged (moves backwards) is caught', async () => {
    const raw = new Map<string, MessageStatus>();
    const h = simulatorHarness((c) => ({
      ...c,
      readStatus: async (id) => {
        const base = await c.readStatus(id);
        return { ...base, status: raw.get(id) ?? base.status };
      },
    }));
    const apply = h.applyStatus;
    const broken: ContractHarness = {
      ...h,
      applyStatus: (id, s, codes) => {
        raw.set(id, s);
        apply(id, s, codes);
      },
    };
    expect(await fails(named('never moves backwards'), broken)).toBe(true);
  });

  it('a webhook list that returns the callback URL (and the token in it) is caught', async () => {
    const h = simulatorHarness((c) => ({
      ...c,
      listWebhooks: async (own) => (await c.listWebhooks(own)).map((w) => ({ ...w, callbackUrl: own[0] })),
    }));
    expect(await fails(named('webhooks: register'), h)).toBe(true);
  });

  it('an error that quotes the request (number, text, id) is caught', async () => {
    const h = simulatorHarness((c) => ({
      ...c,
      send: async (r) => {
        try {
          return await c.send(r);
        } catch (e) {
          if (e instanceof MessagingError) {
            const leaky = new MessagingError(e.code);
            Object.assign(leaky, { detail: JSON.stringify(r) });
            throw leaky;
          }
          throw e;
        }
      },
    }));
    expect(await fails(named('no error message or property'), h)).toBe(true);
  });
});

describe('mutations the first review found alive are now caught', () => {
  it('a channel that does not declare provider-user support but accepts such a send is caught', async () => {
    const h = simulatorHarness((c) => ({ ...c, capabilities: { providerUserRecipients: false } }));
    expect(await fails(named('no phone number'), h)).toBe(true);
  });
  it('a failAll that is ignored is caught', async () => {
    const h = simulatorHarness((c) => ({ ...c, health: async () => ({ ...(await c.health()), ok: true }) }));
    expect(await fails(named('health ok:false'), h)).toBe(true);
  });
  it('a read that reports outcome_unknown is caught', async () => {
    const h = simulatorHarness((c) => ({
      ...c,
      readStatus: async () => {
        throw new MessagingError('outcome_unknown');
      },
    }));
    expect(await fails(named('health ok:false'), h)).toBe(true);
  });
  it('an error that carries the callback URL as a property is caught', async () => {
    const h = simulatorHarness((c) => ({
      ...c,
      registerWebhook: async (reg) => {
        try {
          return await c.registerWebhook(reg);
        } catch (e) {
          if (e instanceof MessagingError) Object.assign(e, { url: reg.callbackUrl });
          throw e;
        }
      },
    }));
    expect(await fails(named('must be https'), h)).toBe(true);
  });
});
