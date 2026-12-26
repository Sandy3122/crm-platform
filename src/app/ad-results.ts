// The ad-result module (M16-11b part 2, M16-12a; PADR-101) joined to the event bus, the Task module's admin alerts, the mailer and
// the sender. The API registers the same kinds and the subscription so its commands queue the work; only the worker passes a
// mailer and a sender.
// The sender (M16-12a part 2a): outside production only the simulator exists (one per business and platform, in memory, so one
// business never reaches another's); in production no sender is wired until M16-13a and M16-14a, so results wait and nothing
// calls out. Going live is offered only by M16-12b.
import {
  type AdResultOps,
  adResultEventKind,
  adResultNoticeKind,
  adResultSendKind,
  adResultWakeOf,
  type OpenAdSender,
  subscribeAdResults,
} from '../modules/adresult/index.ts';
import { adminAlertTasks } from '../modules/task/index.ts';
import {
  type AdPlatform,
  type AdResultSender,
  createSimulatedAdResults,
  ProcessRate,
} from '../platform/adresults/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Logger, MetricsRegistry } from '../platform/log/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

/** One simulator per business and platform, made on first use (development and test only; the simulator refuses otherwise). */
export function simulatedAdSenders(clock: Clock, env: { NODE_ENV?: string | undefined }): OpenAdSender {
  const made = new Map<string, AdResultSender>();
  return ({ tenantId, platform }: { tenantId: string; platform: AdPlatform }) => {
    const key = `${tenantId}:${platform}`;
    let s = made.get(key);
    if (!s) {
      s = createSimulatedAdResults({ platform, clock, env }).sender;
      made.set(key, s);
    }
    return s;
  };
}

/** Operations only: the code, the platform and the business, never a value of a result. */
export function adResultOps(logger: Logger, metrics: MetricsRegistry): AdResultOps {
  const faults = metrics.counter('ad_result_sender_faults_total', ['kind']);
  return ({ tenantId, platform, code }) => {
    faults.inc({ kind: code });
    logger
      .with({ tenantId, correlationId: 'ad_results' })
      .warn('ad_results.ops', { ref_type: 'ad_result_sender', ref_id: platform, reason_code: code });
  };
}

export function registerAdResults(
  runtime: { registry: WorkRegistry; bus: EventBus },
  deps: {
    clock: Clock;
    catalogue: PermissionCatalogue;
    /** absent where the notice is only queued (the API) */
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the notice links to it); never reached without a mailer */
    appOrigin?: string | undefined;
    /** the worker outside production: the simulator (config `adResultsSimulator`); absent: no sender */
    simulator?: { nodeEnv: 'development' | 'test' } | undefined;
    /** M16-12a part 2b: the platforms operations stopped (config CRM_AD_RESULTS_STOPPED): nothing is sent to them */
    stopped?: readonly AdPlatform[] | undefined;
    ops?: AdResultOps | undefined;
  },
): void {
  const { registry, bus } = runtime;
  const { clock } = deps;
  // no sender in this process (the API; production until M16-13a): new rows wake nothing, the hourly check counts them
  registry.register(
    adResultEventKind({ clock, wake: deps.simulator ? adResultWakeOf(() => registry, clock) : undefined }),
  );
  registry.register(
    adResultNoticeKind({
      clock,
      catalogue: deps.catalogue,
      mailer: deps.mailer,
      keys: deps.keys,
      appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
      notifyAdmins: adminAlertTasks({ clock, registry }),
    }),
  );
  registry.register(
    adResultSendKind({
      clock,
      registry: () => registry,
      openSender: deps.simulator
        ? simulatedAdSenders(clock, { NODE_ENV: deps.simulator.nodeEnv })
        : undefined,
      rate: new ProcessRate(),
      ops: deps.ops,
      stopped: deps.stopped,
    }),
  );
  subscribeAdResults(bus);
}
