// M11-14 (PADR-031 Stage 07, PADR-045, 048, 081): the outside systems the offboarding deletion reaches before the tenant's
// rows go, built from each owner's own removal path (the platform's tenancy code cannot reach a provider by itself):
//   whatsapp  every Gallabox connection through messaging's removeConnection: the provider webhook and its secret are
//             removed, the routes disconnected; the number itself is released to the tenant, never deleted (PADR-048)
//   meta_pages every live Meta Page through leadads' removeMetaPage: the platform's app is unsubscribed from the Page,
//             the route disconnected and the Page token deleted
//   unite     every Unite connection's credential deleted from the secret store, so no poll can sign in again
// Each answers how many it removed and is safe to run again (what it removed is no longer listed). Without the means to
// reach a provider (no secret store, base URL or Meta app) a tenant that still HAS such a connection is refused
// `outside_failed`, so a connection is never silently left behind; one with none passes. Routing entries the removals
// leave (and any other) go with the tenant's tables, so a later notification for that Page or number is parked.
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import { graphLeadAdsFromSecret, removeMetaPage } from '../platform/leadads/index.ts';
import { removeConnection } from '../platform/messaging/index.ts';
import { SecretError, type SecretStore } from '../platform/secrets/index.ts';
import type { OutsideSystemStep } from '../platform/tenancy/offboarding.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { connectionDeps } from './template-ports.ts';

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
}

class Unreachable extends Error {
  constructor(system: string) {
    super(`offboarding: ${system} cannot be reached from this process`);
  }
}

export function offboardingOutsideSteps(o: OffboardingOutsideOptions): OutsideSystemStep[] {
  const { db, clock, secrets } = o;
  return [
    {
      system: 'whatsapp',
      async run(tenantId) {
        const ids = await db.withTenant(tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.whatsapp_connection')
            .select('id')
            .where('provider', '=', 'gallabox')
            .where('status', '!=', 'removed')
            .where('secret_ref', 'is not', null)
            .execute(),
        );
        if (ids.length === 0) return 0;
        const deps = connectionDeps({
          db,
          clock,
          registry: o.registry,
          secrets,
          publicBaseUrl: o.publicBaseUrl,
          gallaboxBaseUrl: o.gallaboxBaseUrl,
        });
        if (!deps) throw new Unreachable('whatsapp');
        for (const { id } of ids) await removeConnection(deps, tenantId, id);
        return ids.length;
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
        if (ids.length === 0) return 0;
        const meta = o.meta;
        if (!secrets || !meta) throw new Unreachable('meta_pages');
        const deps = {
          db,
          clock,
          registry: o.registry,
          secrets,
          openChannel: (secretRef: string) =>
            graphLeadAdsFromSecret(secrets, secretRef, {
              version: meta.graphVersion,
              appId: meta.appId,
              clock,
            }),
        };
        for (const { id } of ids) await removeMetaPage(deps, tenantId, id);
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
        for (const { credential_ref } of refs) {
          try {
            await secrets.remove(credential_ref as Parameters<SecretStore['remove']>[0]);
          } catch (e) {
            // removed by an earlier run: nothing left to revoke
            if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
          }
        }
        return refs.length;
      },
    },
  ];
}
