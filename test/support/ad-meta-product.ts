// M16-13a part 2: the PRODUCT's Meta wiring (`metaAdSenders`, the account of a turn read from the database, the real token store) on
// the sender rig, with the fake of Meta (meta-events-fake.ts) in place of the network. Written from the outline
// (.local/m16-plans/m16-13a2-outline.md), not from the code.
//
// How the fake is reached: the product refuses Meta's real host outside production (a test seam is not wired anywhere in the
// product), so the test runs the code as production does: NODE_ENV is `production` while a call runs, and the global `fetch` is
// replaced by a router that sends `https://graph.facebook.com/...` to the fake (rewritten to its host) and lets the API's own local
// requests through; anything else is a stray and fails the test. No byte leaves the machine.

import type { Client } from 'pg';
import { vi } from 'vitest';
import { metaAdSenders, registerAdResults } from '../../src/app/ad-results.ts';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import {
  type AdResultOpsCode,
  adResultEventKind,
  adResultNoticeKind,
  adResultSendKind,
  adResultWakeOf,
} from '../../src/modules/adresult/index.ts';
import { adminAlertTasks } from '../../src/modules/task/index.ts';
import type { AdPlatform } from '../../src/platform/adresults/index.ts';
import { META_GRAPH_HOST } from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { type SenderRig, senderRig } from './ad-sender.ts';
import type { TestDb } from './db.ts';
import { FAKE_BASE, type MetaFake, metaFake } from './meta-events-fake.ts';

/** the real `fetch`, taken before anything replaced it: the API's own local requests use it */
const realFetch: typeof fetch = globalThis.fetch;

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

export interface ProductionMeta {
  /** a new fake (the old one is dropped) behind the router: everything it saw starts again at zero */
  begin(): MetaFake;
  /** the real `fetch` and NODE_ENV as they were */
  end(): void;
  /** runs `fn` as production would (NODE_ENV `production`, Meta's host answered by the fake), then puts things back */
  during<T>(fn: () => Promise<T>): Promise<T>;
  readonly fake: MetaFake;
}

/**
 * `begin` once per test (fresh fake behind the router) and `end` after it; `during` runs one call as production would. `onRequest` is told of
 * every request that reaches Meta's host, before the fake answers it (a test can look at the database at that moment).
 */
export function productionMeta(
  clock: TestClock,
  onRequest?: (url: string, method: string) => Promise<void>,
): ProductionMeta {
  let current: MetaFake | undefined;
  const env = process.env.NODE_ENV;
  const route: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:'))
      return realFetch(input, init);
    if (!current) throw new Error('no fake is installed');
    if (url.startsWith(`${META_GRAPH_HOST}/`)) {
      await onRequest?.(url, (init?.method ?? 'GET').toUpperCase());
      return current.fetch(FAKE_BASE + url.slice(META_GRAPH_HOST.length), init);
    }
    return current.fetch(url, init); // recorded as a stray, and refused
  };
  const production = () => {
    process.env.NODE_ENV = 'production';
  };
  const restore = () => {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  };
  return {
    begin() {
      current?.uninstall();
      current = metaFake(clock);
      vi.stubGlobal('fetch', route);
      return current;
    },
    end() {
      restore();
      current?.uninstall();
      current = undefined;
    },
    async during(fn) {
      if (!current) throw new Error('begin() first');
      production();
      try {
        return await fn();
      } finally {
        restore();
      }
    },
    get fake() {
      if (!current) throw new Error('no fake is installed');
      return current;
    },
  };
}

/**
 * The sender rig with the product's own wiring: `registerAdResults` with `senders.meta = metaAdSenders(...)` over the test database and
 * the rig's secret store, which is what the worker does in production; the only difference is the address (`testSeams`: the fake of
 * Meta, refused by the adapter outside development and test). The rig's simulators are not used.
 * `fake()` is read at every request, so a test may put a fresh fake in place between two tests.
 */
export function productRig(
  t: TestDb,
  root: Client,
  clock: TestClock,
  fake: () => MetaFake,
  o: { requestMs?: number; held?: boolean } = {},
): SenderRig {
  const r = senderRig(t, root, clock, o);
  // every kind of the product's runtime except the three of the ad results, which are registered below with the Meta sender (the
  // notice's admin alert needs the Task module's kinds in the same registry, as in the worker)
  const reg = new WorkRegistry();
  for (const k of r.runtime.registry.all()) if (!k.name.startsWith('ad_results.')) reg.register(k);
  const open = metaAdSenders({
    db: t.db,
    secrets: r.secrets,
    clock,
    testSeams: { fetch: (...a) => fake().fetch(...a), baseUrl: FAKE_BASE },
  });
  const ops = (x: { tenantId: string; platform: AdPlatform; code: AdResultOpsCode }) => {
    r.ops.push({ tenantId: x.tenantId, platform: x.platform, code: x.code });
    r.opsSink?.(x);
  };
  if (o.held) {
    // `registerAdResults` has no seam for the check dependencies, which a turn held before its request needs (ad-paused.ts): the same
    // kinds, registered one by one, with the same `metaAdSenders`
    reg.register(adResultEventKind({ clock, wake: adResultWakeOf(() => reg, clock) }));
    reg.register(
      adResultNoticeKind({
        clock,
        catalogue: buildPermissionCatalogue(),
        mailer: r.mail,
        keys: r.keys,
        appOrigin: 'https://app.example.invalid',
        notifyAdmins: adminAlertTasks({ clock, registry: reg }),
      }),
    );
    reg.register(
      adResultSendKind({
        clock,
        registry: () => reg,
        openSender: (x) => (x.platform === 'meta' ? open(x) : undefined),
        ops,
        check: r.check,
        stopped: r.stopped,
        random: () => 0.5,
        ...(o.requestMs ? { requestMs: o.requestMs } : {}),
      }),
    );
  } else
    registerAdResults(
      { registry: reg, bus: new EventBus(reg, clock) },
      {
        clock,
        catalogue: buildPermissionCatalogue(),
        mailer: r.mail,
        keys: r.keys,
        appOrigin: 'https://app.example.invalid',
        senders: { meta: open },
        stopped: r.stopped,
        ops,
      },
    );
  r.reg = reg;
  return r;
}
