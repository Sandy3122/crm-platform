// The ports of the Meta lead ads Page connection (M5-04): the composition root's one place that joins the Page
// commands, the resolver and the request kind to the Graph client and the app's secret store. The API and the worker
// both call `registerLeadAdsPagePorts`, so a request the API enqueues is a kind the worker runs with the same ports, and
// the sweep and lead processing read Pages through the same resolver.
//
// Choices:
//  * A Page channel is the Graph client over the stored Page token (`graphLeadAdsFromSecret`, the one lead ads reader
//    of the secret store). It needs the platform's Meta app (config `meta`, with its app id) and a secret store; without
//    either every Page answers "not connected" (`notConnectedResolver`, the sweep retries and alerts) and a request ends
//    `provider_failed`. Nothing new is read from the environment here.
//  * The request kind is registered unconditionally: the API enqueues it, the worker runs it.
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import {
  createPageResolver,
  createTenantAdChannel,
  graphLeadAdsFromSecret,
  type LeadAdsChannel,
  LeadAdsError,
  type LeadAdsResolver,
  notConnectedResolver,
  pageAlert,
  registerPageRequestKinds,
} from '../platform/leadads/index.ts';
import type { Logger } from '../platform/log/index.ts';
import { SecretError, type SecretStore } from '../platform/secrets/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

const unreachable = async (): Promise<never> => {
  throw new LeadAdsError('unavailable');
};
/** A channel for a process that cannot reach Meta: every call is `unavailable` (a request ends provider_failed). */
const unreachableChannel: LeadAdsChannel = {
  readLead: unreachable,
  listForms: unreachable,
  listLeads: unreachable,
  formQuestions: unreachable,
  checkLeadAccess: unreachable,
  subscribePage: unreachable,
  unsubscribePage: unreachable,
  pageSubscribed: unreachable,
  adNames: unreachable,
};
const noStore = async (): Promise<never> => {
  throw new SecretError('invalid');
};
/** A secret store for a process without one: nothing can be stored or read; removing is a no-op. */
const noSecrets: SecretStore = {
  put: noStore,
  putAt: noStore,
  reveal: noStore,
  rotate: noStore,
  remove: async () => undefined,
  removeAllOf: noStore,
};

export interface LeadAdsPagePorts {
  /** the resolver the sweep and lead processing use */
  readonly resolve: LeadAdsResolver;
  /** whether this process can reach Meta for a Page (the Meta app with its id and a secret store) */
  readonly metaReady: boolean;
  /** M7-15: the channel a tenant's ad names are read through at report time; absent when Meta cannot be reached */
  readonly tenantAdChannel?: (tenantId: string) => Promise<LeadAdsChannel | null>;
}

export function registerLeadAdsPagePorts(
  registry: WorkRegistry,
  d: {
    db: Database;
    clock: Clock;
    logger: Logger;
    meta: Config['meta'];
    secrets: SecretStore | undefined;
  },
): LeadAdsPagePorts {
  const { db, clock, secrets } = d;
  const appId = d.meta?.appId;
  const graphVersion = d.meta?.graphVersion;
  const openChannel =
    secrets && appId !== undefined && graphVersion !== undefined
      ? (secretRef: string, tenantId: string): LeadAdsChannel =>
          graphLeadAdsFromSecret(
            secrets,
            secretRef,
            {
              version: graphVersion,
              appId,
              clock,
              // M15-S111: a lead read that Meta refused with the ad names was read again without them; the code only
              onAdNamesRefused: (code) =>
                d.logger
                  .with({ tenantId, correlationId: 'meta_lead_read' })
                  .warn('leadads.ad_names_refused', { error_code: code }),
            },
            tenantId,
          )
      : undefined;
  // the request kind and its hourly sweep (the API enqueues them, the worker runs them)
  registerPageRequestKinds(registry, {
    db,
    clock,
    registry,
    secrets: secrets ?? noSecrets,
    openChannel: openChannel ?? (() => unreachableChannel),
    alert: pageAlert(d.logger),
    logger: d.logger,
  });
  return {
    resolve: openChannel ? createPageResolver({ db, openChannel }) : notConnectedResolver,
    metaReady: openChannel !== undefined,
    ...(openChannel ? { tenantAdChannel: createTenantAdChannel({ db, openChannel }) } : {}),
  };
}
