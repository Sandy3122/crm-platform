// Shared rig for the M5-04 Meta Page connection tests: a secret store that remembers what is alive, a platform clock far
// from the real date, one simulated Meta per token, and the `PageDeps` the connection commands take. The channel the
// commands open is looked up by the TOKEN behind the secret reference, so the same rig serves a test that stores the
// token itself and one that sends it through the HTTP route. Synthetic data only; no call leaves the machine.
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { createPageResolver, type PageDeps } from '../../src/platform/leadads/connection.ts';
import {
  createSimulatedLeadAds,
  type LeadAdsChannel,
  LeadAdsError,
  registerLeadSweep,
} from '../../src/platform/leadads/index.ts';
import { pageRequestKind } from '../../src/platform/leadads/requests.ts';
import { createAccess } from '../../src/platform/policy/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { InMemorySecretStore, type SecretRef, type SecretStore } from '../../src/platform/secrets/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';

/** Far from the real date, so "equals the platform clock" cannot be satisfied by the database's now(). */
export const RIG_START = '2026-01-15T08:00:00Z';
export const TOKEN_PURPOSE = 'meta_page_token';

/** A secret store that remembers which references are alive. */
export class WatchedSecrets implements SecretStore {
  readonly live = new Set<string>();
  readonly #inner = new InMemorySecretStore();
  async put(purpose: string, value: string): Promise<SecretRef> {
    const ref = await this.#inner.put(purpose, value);
    this.live.add(ref);
    return ref;
  }
  async putAt(ref: SecretRef, value: string): Promise<void> {
    await this.#inner.putAt(ref, value);
    this.live.add(ref);
  }
  reveal(ref: SecretRef): Promise<string> {
    return this.#inner.reveal(ref);
  }
  rotate(ref: SecretRef, value: string): Promise<void> {
    return this.#inner.rotate(ref, value);
  }
  async remove(ref: SecretRef): Promise<void> {
    this.live.delete(ref);
    await this.#inner.remove(ref);
  }
}

export type Sim = ReturnType<typeof createSimulatedLeadAds>;

export interface PageRig {
  deps: PageDeps;
  clock: TestClock;
  secrets: WatchedSecrets;
  registry: PageDeps['registry'];
  /** every secret reference `openChannel` was called with, in order */
  opened: string[];
  alerts: { event: string; connectionId: string }[];
  /** a new simulated Meta (its own Pages, forms, failures and subscriptions) */
  sim(): Sim;
  /** puts a token into the secret store for this Meta; returns its reference and its value */
  token(sim: Sim, value?: string): Promise<{ ref: SecretRef; value: string }>;
  /** the token value -> Meta, for tests that send the token through the HTTP route */
  byToken: Map<string, Sim>;
  /** runs the platform's workers (pool a: requests; pool b: sweeps) until nothing is ready */
  drain(): Promise<number>;
  /** registers the `leadads.page_request` kind in this rig's registry */
  registerRequestKind(): void;
}

/**
 * A second token for the SAME simulated Meta (at Meta the subscription belongs to the Page and the app, not to the token),
 * counting the subscribe and unsubscribe calls made with it: a refused connect must make none.
 */
export function counted(sim: Sim): { sim: Sim; calls: { subscribe: number; unsubscribe: number } } {
  const calls = { subscribe: 0, unsubscribe: 0 };
  return {
    calls,
    sim: {
      controls: sim.controls,
      channel: {
        ...sim.channel,
        subscribePage: async (p) => {
          calls.subscribe += 1;
          return sim.channel.subscribePage(p);
        },
        unsubscribePage: async (p) => {
          calls.unsubscribe += 1;
          return sim.channel.unsubscribePage(p);
        },
      },
    },
  };
}

let seq = 0;

export function makePageRig(db: Database, clock = new TestClock(RIG_START)): PageRig {
  const secrets = new WatchedSecrets();
  const registry = buildRuntime(clock).registry;
  const byToken = new Map<string, Sim>();
  const opened: string[] = [];
  const alerts: { event: string; connectionId: string }[] = [];

  // `openChannel` is synchronous, the secret store is not: the channel reads its token when it is used. A token that
  // is gone (secret removed) or unknown to every Meta is a refused token, as at the real provider.
  const simFor = async (ref: string): Promise<Sim> => {
    let value: string;
    try {
      value = await secrets.reveal(ref as SecretRef);
    } catch {
      throw new LeadAdsError('auth_failed');
    }
    const s = byToken.get(value);
    if (!s) throw new LeadAdsError('auth_failed');
    return s;
  };
  const channelFor = (ref: string): LeadAdsChannel => ({
    readLead: async (id) => (await simFor(ref)).channel.readLead(id),
    listForms: async (p, o) => (await simFor(ref)).channel.listForms(p, o),
    listLeads: async (a) => (await simFor(ref)).channel.listLeads(a),
    formQuestions: async (f) => (await simFor(ref)).channel.formQuestions(f),
    checkLeadAccess: async (p) => (await simFor(ref)).channel.checkLeadAccess(p),
    subscribePage: async (p) => (await simFor(ref)).channel.subscribePage(p),
    unsubscribePage: async (p) => (await simFor(ref)).channel.unsubscribePage(p),
    pageSubscribed: async (p) => (await simFor(ref)).channel.pageSubscribed(p),
    adNames: async (ids, o) => (await simFor(ref)).channel.adNames(ids, o),
  });
  const openChannel = (ref: string): LeadAdsChannel => {
    opened.push(ref);
    return channelFor(ref);
  };
  const resolve = createPageResolver({ db, openChannel });
  // the sweep and the question read the platform's worker would run, with the real resolver
  registerLeadSweep(registry, { clock, resolve });

  const deps: PageDeps = {
    db,
    secrets,
    clock,
    registry,
    openChannel,
    alert: (e) => alerts.push(e),
  };
  // The permission port the delivery fence asks when a kind declares `deliverPermission` (PADR-074 Decision 3),
  // wired EXACTLY as src/app/worker.ts wires it. No kind declares one today - `leadads.page_request` does its own
  // `stillPermitted` check at the start of its handler - so this changes nothing yet. It is here because a rig
  // that lacks the port makes the fence fail closed, and a request that succeeds in production would then end
  // `failed`/`not_found` here, which is the opposite of what a rig should tell us.
  const fencePermissions = buildPermissionCatalogue();
  const pools = (['a', 'b'] as const).map(
    (p) =>
      new WorkerPool(db, registry, clock, {
        pool: p,
        workerId: `w-page-${p}-${++seq}`,
        concurrency: 1,
        holdsPermission: (tx, membershipId, permission, locationId) =>
          createAccess({
            tx,
            catalogue: fencePermissions,
            actor: { kind: 'membership', id: membershipId },
            clock,
          }).can(permission, locationId ?? undefined),
      }),
  );
  return {
    deps,
    clock,
    secrets,
    registry,
    opened,
    alerts,
    byToken,
    sim: () => createSimulatedLeadAds({ clock }),
    async token(sim, value = `EAAsynthetic-page-token-${++seq}-not-real`) {
      byToken.set(value, sim);
      const ref = await secrets.put(TOKEN_PURPOSE, value);
      return { ref, value };
    },
    async drain() {
      let n = 0;
      for (let round = 0; round < 12; round++) {
        let got = 0;
        for (const p of pools) got += (await p.runOnce()).length;
        if (got === 0) return n;
        n += got;
      }
      return n;
    },
    registerRequestKind: () => registry.register(pageRequestKind(deps)),
  };
}
