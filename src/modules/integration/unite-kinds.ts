// Registration of the Unite work kinds at the composition root (the API enqueues them, the worker runs them).
// The poll needs the Unite client of a connection: the HTTP client with the secret store and the host in force. When
// either is missing the polls hold quietly (`UniteNotConfigured`): nothing is counted as a failure, nothing is called.
// M15-S2: the host is looked up on every call through the live resolver (console -> server -> built in,
// src/platform/settings/unite-hosts.ts), so a host changed in the operator console applies without a restart.
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { FingerprintKeys } from '../../platform/retention/index.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import type { UniteHostResolver } from '../../platform/settings/index.ts';
import { outsideKind } from '../../platform/tenancy/outside.ts';
import {
  createUniteHttpApi,
  hasOpenWrite,
  type UniteAlerts,
  type UniteApi,
  type UniteConnectionRef,
  UniteNotConfigured,
  unitePollKind,
  uniteWatchKind,
  uniteWriteKind,
  type WatchAlerts,
} from '../../platform/unite/index.ts';
import type { WorkKind, WorkRegistry } from '../../platform/work/index.ts';
import { openAttention } from './attention.ts';
import { patientOf } from './unite-patient.ts';
import { type AttentionItem, createUniteSyncApplier, mirrorAppliedWrite } from './unite-sync.ts';

export interface UniteKindOptions {
  clock: Clock;
  bus: EventBus;
  /** absent: no connection can be polled (no credential can be read) */
  secrets?: SecretStore | undefined;
  /**
   * The hosts: the live resolver (the API and the worker), or fixed hosts (tests and tools that point at a local fake).
   * Fixed hosts have no built-in default.
   */
  hosts?: UniteHosts | undefined;
  /** the erasure fingerprint keys: an erased person's phone on an unmatched appointment creates nothing (PADR-042) */
  keys?: FingerprintKeys | undefined;
  /** the workflow engine's `followBooking`; needed by the first polls after a restore (M12-02b) */
  followBooking?: Parameters<typeof createUniteSyncApplier>[0]['followBooking'];
  /** sets up the reminders of the visits those polls make (M12-02c); left out, each such visit is an item for staff */
  remindNew?: Parameters<typeof createUniteSyncApplier>[0]['remindNew'];
  /** ops alerts: the worker passes the logger and counter backed implementation; the API process needs none */
  alerts?: (UniteAlerts & WatchAlerts) | undefined;
  /** the gap between two calls of one connection; default 500 ms (two a second, PADR-022); tests may set 0 */
  pacerGapMs?: number | undefined;
  /**
   * The live-write switch (default OFF). No write is sent to Unite until the owner has agreed a live write test with
   * Unite; while off, a requested write goes to a person at once and nothing is called. Tests of the write path turn it on.
   * NOT to be switched on for any clinic before M12-28-F1 is done (docs/build/TASKS-M12.md): a change a worker already holds would
   * still reach Unite after the clinic was frozen, put in maintenance or suspended.
   */
  writesEnabled?: boolean | undefined;
  /** tests give a local fake; production leaves it out (the global fetch) */
  fetch?: typeof fetch | undefined;
  onAttention?:
    | ((
        tx: Parameters<NonNullable<Parameters<typeof createUniteSyncApplier>[0]['onAttention']>>[0],
        item: AttentionItem,
      ) => Promise<void>)
    | undefined;
}

export type UniteHosts =
  | { sandboxUrl?: string | undefined; productionUrl?: string | undefined }
  | Pick<UniteHostResolver, 'hostFor'>;

async function hostOf(hosts: UniteHosts | undefined, env: UniteConnectionRef['environment']) {
  if (!hosts) return undefined;
  if ('hostFor' in hosts) return hosts.hostFor(env);
  return (env === 'sandbox' ? hosts.sandboxUrl : hosts.productionUrl) || undefined;
}

/** The Unite client of a connection, from the secret store and the host in force; `UniteNotConfigured` without them. */
export function uniteClients(
  o: Pick<UniteKindOptions, 'clock' | 'secrets' | 'hosts' | 'pacerGapMs' | 'fetch'>,
): (conn: UniteConnectionRef, tenantId?: string) => Promise<UniteApi> {
  // one client per connection, credential reference and host: it keeps its token between polls (a token lives 240 minutes);
  // a changed host makes a new client (and a new token from that host)
  const clients = new Map<string, UniteApi>();
  return async (conn, tenantId) => {
    if (!o.secrets) throw new UniteNotConfigured();
    const baseUrl = await hostOf(o.hosts, conn.environment);
    if (!baseUrl) throw new UniteNotConfigured();
    const key = `${tenantId ?? ''}:${conn.id}:${conn.credentialRef}:${baseUrl}`;
    let api = clients.get(key);
    if (!api) {
      api = createUniteHttpApi({
        baseUrl,
        credentialRef: conn.credentialRef as SecretRef,
        secrets: o.secrets,
        ...(tenantId ? { tenantId } : {}),
        fetch: o.fetch ?? fetch,
        clock: o.clock,
        // the token must name the environment the connection claims (a sandbox connection only ever gets a TEST token)
        expectEnvironment: conn.environment,
        // an update reads the patient first and then writes: keep the pacer's gap between the two calls
        interCallGapMs: o.pacerGapMs ?? 500,
      });
      clients.set(key, api);
    }
    return api;
  };
}

export function registerUniteKinds(registry: WorkRegistry, o: UniteKindOptions): void {
  // M12-19: in a partner's sandbox none of them runs, so no Unite client is ever built for one
  const register = (kind: WorkKind) => registry.register(outsideKind(kind));
  const apiFor = uniteClients(o);
  register(
    unitePollKind({
      clock: o.clock,
      apiFor,
      ...(o.alerts ? { alerts: o.alerts } : {}),
      ...(o.pacerGapMs !== undefined ? { pacerGapMs: o.pacerGapMs } : {}),
      // writes outrank polls: a poll yields while the connection has a write open (PADR-047)
      hasPendingWrite: hasOpenWrite,
      applier: createUniteSyncApplier({
        clock: o.clock,
        registry,
        bus: o.bus,
        ...(o.onAttention ? { onAttention: o.onAttention } : {}),
        ...(o.keys ? { keys: o.keys } : {}),
        ...(o.alerts ? { unchecked: o.alerts.erasureUnchecked } : {}),
        ...(o.followBooking ? { followBooking: o.followBooking } : {}),
        ...(o.remindNew ? { remindNew: o.remindNew } : {}),
      }),
    }),
  );
  register(
    uniteWriteKind({
      clock: o.clock,
      apiFor,
      patientOf,
      writesEnabled: o.writesEnabled === true,
      mirror: mirrorAppliedWrite({ clock: o.clock, registry, bus: o.bus }),
      ...(o.pacerGapMs !== undefined ? { pacerGapMs: o.pacerGapMs } : {}),
      openAttention: async (tx, item) => {
        await openAttention(tx, { clock: o.clock, registry }, item);
      },
    }),
  );
  register(
    uniteWatchKind({
      clock: o.clock,
      apiFor,
      ...(o.pacerGapMs !== undefined ? { pacerGapMs: o.pacerGapMs } : {}),
      ...(o.alerts ? { alerts: o.alerts } : {}),
    }),
  );
}
