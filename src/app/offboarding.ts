// M11-14 (PADR-031 Stage 07, PADR-045, 048, 081): the outside systems the offboarding deletion reaches before the tenant's
// rows go, built from each owner's own removal path (the platform's tenancy code cannot reach a provider by itself):
//   whatsapp  every Gallabox connection through messaging's removeConnection: the provider webhook and its secret are
//             removed, the routes disconnected; the number itself is released to the tenant, never deleted (PADR-048)
//   meta_pages every live Meta Page through leadads' removeMetaPage: the platform's app is unsubscribed from the Page,
//             the route disconnected and the Page token deleted
//   unite     every Unite connection's credential deleted from the secret store, so no poll can sign in again
//   webhook_keys (M12-12b) the signing key of every webhook endpoint, and of one that was never saved: secret first, then the
//             row that names it
//   ad_result_connections (M16 C0) the token of every connection to Meta and Google: secret first, then the reference. No
//             call to Meta or Google: the business ends its access there itself (the report says so)
//   operator_views (M17-16/17) our own view sessions of the business end and its look-read rows lose their record ids (who
//             looked, when and why stay in our logs). No outside system: platform tables that name the business by id
//   payment_subscriptions (M17-13) every automatic renewal the provider may still charge is cancelled at Razorpay or Stripe,
//             and our row ends cancelled (also done at the freeze by tools/ops/offboard-tenant.ts; here again, to be sure)
//   setup_requests (M12-07, always last) the key pair or Page token of a WhatsApp or Meta setup that never finished: only
//             the request names it. Secret first, then the request is ended and names none; a stopped run goes on there.
//             Last, because a half-made connection may hold the same secret and needs it to be removed at its provider
// Each answers how many it removed and is safe to run again (what it removed is no longer listed). Without the means to
// reach a provider (no secret store, base URL or Meta app) a tenant that still HAS such a connection is refused
// `outside_failed`, so a connection is never silently left behind; one with none passes. Routing entries the removals
// leave (and any other) go with the tenant's tables, so a later notification for that Page or number is parked.
import { type ConnectionRun, endEveryAdConnection, finishGooglePicks } from '../modules/adresult/index.ts';
import { isAiGatewayError, removeEveryAiKey } from '../platform/ai/index.ts';
import { endAutoRenewalNow, PAYMENT_SUBSCRIPTIONS } from '../platform/billing/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import { isUuid } from '../platform/ids.ts';
import {
  endPageRequestWithoutSecret,
  graphLeadAdsFromSecret,
  pageRequestSecrets,
  removeMetaPage,
} from '../platform/leadads/index.ts';
import { gallaboxSecretMissing } from '../platform/messaging/gallabox.ts';
import {
  endRequestWithoutSecret,
  removeConnection,
  removeConnectionByHand,
  requestSecrets,
} from '../platform/messaging/index.ts';
import { forgetOperatorViewsOf } from '../platform/ops/index.ts';
import { SecretError, type SecretStore } from '../platform/secrets/index.ts';
import {
  AD_RESULT_CONNECTIONS,
  AI_KEYS,
  type OffboardingActor,
  OffboardingRefused,
  type OutsideSystemStep,
  recordWebhookRemovedByHand,
  refuseUnlessDeleting,
  SETUP_REQUESTS,
  WEBHOOK_KEYS,
} from '../platform/tenancy/offboarding.ts';
import { removeWebhookKey } from '../platform/webhooks/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { connectionDeps } from './template-ports.ts';

/** M17-16/17: the step that ends our operator view sessions of the business (platform tables only, no outside call). */
const OPERATOR_VIEWS = 'operator_views';

export interface OffboardingOutsideOptions {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
  secrets?: SecretStore | undefined;
  /** the public https base URL (config `http.publicBaseUrl`): the WhatsApp connection service needs it */
  publicBaseUrl?: string | undefined;
  /** the Gallabox base address (tests: the local fake); absent = Gallabox itself */
  gallaboxBaseUrl?: string | undefined;
  /** the Meta app (config `meta`); absent = Pages cannot be unsubscribed from this process */
  meta?: { appId: string; graphVersion: string } | undefined;
  /** tests only: the payment providers' HTTP (a mock) */
  paymentsFetch?: typeof fetch | undefined;
}

class Unreachable extends Error {
  constructor(system: string) {
    super(`offboarding: ${system} cannot be reached from this process`);
  }
}

class StillConnected extends Error {
  constructor() {
    super('offboarding: a connection made meanwhile holds the secret of a setup request');
  }
}

export function offboardingOutsideSteps(o: OffboardingOutsideOptions): OutsideSystemStep[] {
  const { db, clock, secrets } = o;
  return [
    {
      system: 'whatsapp',
      async run(tenantId) {
        const rows = await db.withTenant(tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.whatsapp_connection')
            .select(['id', 'provider', 'status', 'secret_ref'])
            .where('secret_ref', 'is not', null)
            .execute(),
        );
        if (rows.length === 0) return 0;
        // M12-19: a sandbox can have no connection row (the database refuses it: refuse_in_sandbox), so this and the Pages below
        // find nothing there and call nobody. No check of the kind here: it could only stop a deletion.
        // Gallabox: webhook deleted at the provider, routes released, secret removed (the adapter's own removal)
        const live = rows.filter((r) => r.provider === 'gallabox' && r.status !== 'removed');
        if (live.length > 0) {
          const deps = connectionDeps({
            db,
            clock,
            registry: o.registry,
            secrets,
            publicBaseUrl: o.publicBaseUrl,
            gallaboxBaseUrl: o.gallaboxBaseUrl,
          });
          if (!deps) throw new Unreachable('whatsapp');
          for (const { id } of live) await removeConnection(deps, tenantId, id);
        }
        // the rest: a Gallabox connection a crashed run already marked removed (its secret may be left), and a Meta
        // Cloud connection (no adapter yet, PADR-081 item 1: its provider webhook is removed by hand, runbook)
        const rest = rows.filter((r) => !live.includes(r));
        if (rest.length > 0 && !secrets) throw new Unreachable('whatsapp');
        for (const r of rest) await removeSecret(secrets as SecretStore, r.secret_ref as string, tenantId);
        return rows.length;
      },
    },
    {
      system: 'meta_pages',
      async run(tenantId) {
        const ids = await db.withTenant(tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.meta_page_connection')
            .select('id')
            .where('status', 'in', ['active', 'paused'])
            .execute(),
        );
        if (ids.length > 0) {
          const meta = o.meta;
          if (!secrets || !meta) throw new Unreachable('meta_pages');
          const deps = {
            db,
            clock,
            registry: o.registry,
            secrets,
            openChannel: (secretRef: string, tenantId: string) =>
              graphLeadAdsFromSecret(
                secrets,
                secretRef,
                { version: meta.graphVersion, appId: meta.appId, clock },
                tenantId,
              ),
          };
          for (const { id } of ids) await removeMetaPage(deps, tenantId, id);
        }
        // a Page a crashed run already marked removed may still have its token in the store
        const done = await db.withTenant(tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.meta_page_connection')
            .select('secret_ref')
            .where('status', 'in', ['removed', 'unsubscribe_unconfirmed'])
            .execute(),
        );
        if (done.length > 0 && !secrets) throw new Unreachable('meta_pages');
        for (const r of done) await removeSecret(secrets as SecretStore, r.secret_ref, tenantId);
        return ids.length;
      },
    },
    {
      system: 'unite',
      async run(tenantId) {
        const refs = await db.withTenant(tenantId, (tx) =>
          tx.db.selectFrom('platform.unite_connection').select('credential_ref').execute(),
        );
        if (refs.length === 0) return 0;
        if (!secrets) throw new Unreachable('unite');
        for (const { credential_ref } of refs) await removeSecret(secrets, credential_ref, tenantId);
        return refs.length;
      },
    },
    {
      // M15-IX group C: the business's own AI keys, each secret first, then its row
      system: AI_KEYS,
      async run(tenantId) {
        try {
          return await removeEveryAiKey((fn) => db.withTenant(tenantId, fn), secrets, tenantId);
        } catch (e) {
          if (isAiGatewayError(e)) throw new Unreachable(AI_KEYS);
          throw e;
        }
      },
    },
    {
      system: WEBHOOK_KEYS,
      async run(tenantId) {
        const keys = await db.withTenant(tenantId, (tx) =>
          tx.db.selectFrom('platform.webhook_key').select(['id', 'secret_ref']).orderBy('id').execute(),
        );
        if (keys.length > 0 && !secrets) throw new Unreachable(WEBHOOK_KEYS);
        for (const key of keys)
          await removeWebhookKey(secrets as SecretStore, key, (fn) => db.withTenant(tenantId, fn), tenantId);
        return keys.length;
      },
    },
    {
      system: AD_RESULT_CONNECTIONS,
      async run(tenantId) {
        const named = await db.withTenant(tenantId, async (tx) => [
          ...(await tx.db
            .selectFrom('adresult.connection')
            .select('id')
            .where('secret_ref', 'is not', null)
            .limit(1)
            .execute()),
          // M16-14c: a Google pick in progress names a refresh token too
          ...(await tx.db
            .selectFrom('adresult.google_sign_in')
            .select('id')
            .where('secret_ref', 'is not', null)
            .limit(1)
            .execute()),
        ]);
        if (named.length === 0) return 0;
        if (!secrets) throw new Unreachable(AD_RESULT_CONNECTIONS);
        const run: ConnectionRun = (fn) => db.withTenant(tenantId, fn);
        const picks = await finishGooglePicks({ run, secrets, clock }, { all: true });
        return picks + (await endEveryAdConnection({ run, secrets, clock }));
      },
    },
    {
      system: PAYMENT_SUBSCRIPTIONS,
      async run(tenantId) {
        return endAutoRenewalNow(
          { db, clock, secrets, ...(o.paymentsFetch ? { fetch: o.paymentsFetch } : {}) },
          tenantId,
        );
      },
    },
    {
      // M17-16/17: our own read-only view sessions of the business end; the look-read rows lose their record ids
      system: OPERATOR_VIEWS,
      async run(tenantId) {
        return forgetOperatorViewsOf(db, tenantId, clock.now());
      },
    },
    {
      system: SETUP_REQUESTS,
      async run(tenantId) {
        let removed = 0;
        for (const [list, end] of [
          [requestSecrets, endRequestWithoutSecret],
          [pageRequestSecrets, endPageRequestWithoutSecret],
        ] as const) {
          for (const r of await db.withTenant(tenantId, list)) {
            if (!secrets) throw new Unreachable(SETUP_REQUESTS);
            if (r.live) throw new StillConnected();
            await removeSecret(secrets, r.secretRef, tenantId);
            await db.withTenant(tenantId, async (tx) => {
              // a worker that stood still and came back may have connected in between: the next run removes that properly
              if ((await list(tx)).some((x) => x.id === r.id && x.live)) throw new StillConnected();
              await end(tx, clock, r.id);
            });
            removed++;
          }
        }
        return removed;
      },
    },
  ];
}

/**
 * Removes one stored secret; one an earlier run already removed is fine (a re-run after a crash). One of another deployment or
 * business is NOT gone: its code is thrown, the step stops and its rows stay (the operator sees the code).
 */
async function removeSecret(secrets: SecretStore, ref: string, tenantId: string): Promise<void> {
  try {
    await secrets.remove(ref as Parameters<SecretStore['remove']>[0], tenantId);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}

/**
 * M12-07: an operator says the webhook of ONE named connection was removed by hand at Gallabox, because its key pair is gone
 * and the deletion would stop at it for good. Refused, with nothing changed, unless the deletion of this tenant has begun, the
 * connection is this tenant's, live and names a webhook, and the secret store itself says the key pair does not exist. A store
 * or a provider that merely fails is never a reason. The deletion then goes on as usual.
 */
export async function webhookRemovedByHand(
  o: Pick<OffboardingOutsideOptions, 'db' | 'clock' | 'secrets'>,
  a: OffboardingActor & { connectionId: string },
): Promise<void> {
  await refuseUnlessDeleting(o.db, a);
  const secrets = o.secrets;
  if (!secrets || !isUuid(a.connectionId)) throw new OffboardingRefused('not_by_hand');
  const done = await removeConnectionByHand(o, a.tenantId, a.connectionId, {
    secretMissing: (ref) =>
      gallaboxSecretMissing(secrets, ref, a.tenantId).catch(() => {
        throw new OffboardingRefused('not_by_hand'); // the store did not answer: nobody knows
      }),
    record: () => recordWebhookRemovedByHand(o.db, a),
  });
  if (!done) throw new OffboardingRefused('not_by_hand');
}
