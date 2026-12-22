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
        const rows = await db.withTenant(tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.whatsapp_connection')
            .select(['id', 'provider', 'status', 'secret_ref'])
            .where('secret_ref', 'is not', null)
            .execute(),
        );
        if (rows.length === 0) return 0;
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
        for (const r of rest) await removeSecret(secrets as SecretStore, r.secret_ref as string);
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
            openChannel: (secretRef: string) =>
              graphLeadAdsFromSecret(secrets, secretRef, {
                version: meta.graphVersion,
                appId: meta.appId,
                clock,
              }),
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
        for (const r of done) await removeSecret(secrets as SecretStore, r.secret_ref);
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
        for (const { credential_ref } of refs) await removeSecret(secrets, credential_ref);
        return refs.length;
      },
    },
  ];
}

/** Removes one stored secret; one an earlier run already removed is fine (a re-run after a crash). */
async function removeSecret(secrets: SecretStore, ref: string): Promise<void> {
  try {
    await secrets.remove(ref as Parameters<SecretStore['remove']>[0]);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}
