// The ad-result module (M16-11b part 2, M16-12a; PADR-101) joined to the event bus, the Task module's admin alerts, the mailer and
// the sender. The API registers the same kinds and the subscription so its commands queue the work; only the worker passes a
// mailer and a sender.
// The sender (M16-12a part 2a): outside production only the simulator exists (one per business and platform, in memory, so one
// business never reaches another's). M16-13a part 2: in production the worker wires the Meta adapter (`metaAdSenders`), one per
// business, whose account is read in that business only; Google waits for M16-14b. Development, tests and CI never get the real
// adapter (the wiring asks `config.production`, and the adapter itself refuses Meta's host outside production).
import {
  type AdResultOps,
  adConnectionAccount,
  adResultEventKind,
  adResultNoticeKind,
  adResultSendKind,
  adResultWakeOf,
  GOOGLE_CALLBACK_PATH,
  googlePickEndKind,
  type OpenAdSender,
  subscribeAdResults,
} from '../modules/adresult/index.ts';
import { adminAlertTasks } from '../modules/task/index.ts';
import {
  type AdPlatform,
  type AdResultSender,
  createGoogleOAuthClient,
  createMetaSender,
  createSimulatedAdResults,
  type GoogleOAuthClient,
  GoogleShareRate,
  type MetaAccount,
  type MetaTestSeams,
} from '../platform/adresults/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Logger, MetricsRegistry } from '../platform/log/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

/** `custom_data.lead_event_source` of Meta lead-form events: the product's name (owner to name it; one constant, not configurable). */
export const AD_RESULTS_LEAD_EVENT_SOURCE = 'CRM';

/**
 * M16-14a part 2: THE Google sign-in client of this system, for the API (sign-in routes) and the worker (refresh, M16-14b): from
 * config `googleOAuth` and `${http.publicBaseUrl}/oauth/google/callback` (registered at Google exactly). Undefined when either
 * setting is missing. Its token call reaches Google's real host from production only (google-oauth.ts).
 */
export function googleOAuthClientOf(
  config: Pick<Config, 'googleOAuth'> & { http: Pick<Config['http'], 'publicBaseUrl'> },
  clock: Clock,
): GoogleOAuthClient | undefined {
  const { googleOAuth } = config;
  const base = config.http.publicBaseUrl;
  if (!googleOAuth || !base) return undefined;
  return createGoogleOAuthClient({
    clientId: googleOAuth.clientId,
    clientSecret: googleOAuth.clientSecret,
    redirectUri: `${base}${GOOGLE_CALLBACK_PATH}`,
    clock,
  });
}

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

/**
 * M16-13a part 2: one Meta adapter per business, made on first use. Its account is read in THAT business only (the work item's
 * tenant, given by the sender), from the active row of the turn's connection: purpose, dataset, WhatsApp account and secret
 * reference of the same row. The read runs while the sender has no transaction open (its call phase). Google: none yet.
 * Outside production the adapter refuses Meta's host; `testSeams` (tests only) points it at a local fake.
 */
export function metaAdSenders(d: {
  db: Pick<Database, 'withTenant'>;
  secrets: Pick<SecretStore, 'reveal'>;
  clock: Clock;
  testSeams?: MetaTestSeams | undefined;
}): OpenAdSender {
  const made = new Map<string, AdResultSender>();
  return ({ tenantId, platform }: { tenantId: string; platform: AdPlatform }) => {
    if (platform !== 'meta') return undefined;
    const kept = made.get(tenantId);
    if (kept) return kept;
    const s: AdResultSender = createMetaSender({
      tenantId,
      clock: d.clock,
      leadEventSource: AD_RESULTS_LEAD_EVENT_SOURCE,
      account: (connectionId) =>
        d.db.withTenant(tenantId, async (tx): Promise<MetaAccount | undefined> => {
          const a = await adConnectionAccount(tx, 'meta', connectionId);
          // the connection is gone (or never was this business's): the kept adapter goes too, the next turn makes a new one
          if (!a) {
            if (made.get(tenantId) === s) made.delete(tenantId);
            return undefined;
          }
          return {
            datasetId: a.accountId,
            purpose: a.purpose,
            secretRef: a.secretRef,
            ...(a.waAccountId === null ? {} : { waAccountId: a.waAccountId }),
          };
        }),
      secrets: d.secrets,
      ...(d.testSeams ? { testSeams: d.testSeams } : {}),
    });
    made.set(tenantId, s);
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
    /** M16-13a part 2: the real senders (the worker in production: `metaAdSenders`); they win over the simulator */
    senders?: { meta?: OpenAdSender | undefined; google?: OpenAdSender | undefined } | undefined;
    /** M16-12a part 2b: the platforms operations stopped (config CRM_AD_RESULTS_STOPPED): nothing is sent to them */
    stopped?: readonly AdPlatform[] | undefined;
    ops?: AdResultOps | undefined;
    /** M16-14c: the worker's secret store, for the end of a Google pick (absent in the API, which only queues it) */
    secrets?: Pick<SecretStore, 'remove'> | undefined;
  },
): void {
  const { registry, bus } = runtime;
  const { clock } = deps;
  registry.register(googlePickEndKind({ clock, secrets: deps.secrets }));
  const meta = deps.senders?.meta;
  const google = deps.senders?.google; // M16-14b part 2 (google-ad-senders.ts)
  const openSender: OpenAdSender | undefined =
    meta || google
      ? (o) => (o.platform === 'meta' ? meta?.(o) : google?.(o))
      : deps.simulator
        ? simulatedAdSenders(clock, { NODE_ENV: deps.simulator.nodeEnv })
        : undefined;
  // no sender in this process (the API; production without a secret store): new rows wake nothing, the hourly check counts them
  registry.register(
    adResultEventKind({ clock, wake: openSender ? adResultWakeOf(() => registry, clock) : undefined }),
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
      openSender,
      rate: new GoogleShareRate(), // ProcessRate's minute, plus Google's fair share per business (M16-14b part 2)
      ops: deps.ops,
      stopped: deps.stopped,
    }),
  );
  subscribeAdResults(bus);
}
