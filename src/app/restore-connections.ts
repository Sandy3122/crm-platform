// The steps of tools/ops/move-connections.ts, put together (M12-02e): the platform's release and connect of a moved clinic's
// numbers and Pages with the real clients, the Inquiry module's lead lookup, and the Unite connection, which belongs to the
// integration module. The registry is the API's own (composeRuntime), so what a connect queues is what the worker runs later.
import { existingInquiries, inquiriesOfLeads } from '../modules/inquiry/index.ts';
import {
  bindMovedLocation,
  createMovedConnection,
  type MovedBinding,
  uniteConnectionsLost,
  uniteConnectionsToMove,
  uniteLinksOf,
} from '../modules/integration/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database, TenantTx } from '../platform/db/index.ts';
import type { Files } from '../platform/files/index.ts';
import { isUuid, uuidv7 } from '../platform/ids.ts';
import { graphLeadAdsFromSecret, type PageDeps, pageAlert } from '../platform/leadads/index.ts';
import { type Logger, MetricsRegistry } from '../platform/log/index.ts';
import type { ConnectTargetDeps } from '../platform/restore/connect-target.ts';
import { RestoreRefused } from '../platform/restore/core.ts';
import {
  type ConnectionMoveActor,
  ConnectionMoveRefused,
  holdTarget,
  recorded,
  requireMove,
} from '../platform/restore/release-connections.ts';
import { exportRowsOf } from '../platform/restore/run.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import { isStored, newSecretRef, type SecretRef, type SecretStore } from '../platform/secrets/index.ts';
import { uniteHostResolver } from '../platform/settings/index.ts';
import { requireOutside } from '../platform/tenancy/outside.ts';
import { composeRuntime } from './compose.ts';
import { registerLeadAdsPagePorts } from './leadads-ports.ts';
import { connectionDeps, createCheckDeps } from './template-ports.ts';

export interface MoveConnectionOptions {
  db: Database;
  clock: Clock;
  logger: Logger;
  config: Pick<Config, 'http' | 'meta' | 'unite'>;
  secrets: SecretStore | undefined;
  files: Files | undefined;
  /** tests: the local fakes; absent = the providers themselves */
  gallaboxBaseUrl?: string;
  graphBaseUrl?: string;
}

export function moveConnectionDeps(o: MoveConnectionOptions): ConnectTargetDeps & { runtime: Runtime } {
  const { db, clock, logger, secrets } = o;
  const { publicBaseUrl } = o.config.http;
  const runtime = composeRuntime(
    db,
    clock,
    // M15-S2: the same live hosts as the worker (console -> server -> built in)
    {
      hosts: uniteHostResolver({
        db,
        clock,
        server: o.config.unite,
        // a code only, never a host or a value
        onReadError: (code) =>
          logger
            .with({ tenantId: 'platform', correlationId: 'move-connections' })
            .warn('unite.hosts_read_failed', { error_code: code }),
      }),
      ...(secrets ? { secrets } : {}),
    },
    { logger, ...(secrets ? { secrets } : {}), ...(publicBaseUrl ? { publicBaseUrl } : {}) },
  );
  const { registry } = runtime;
  registerLeadAdsPagePorts(registry, { db, clock, logger, meta: o.config.meta, secrets });
  const appId = o.config.meta?.appId;
  const version = o.config.meta?.graphVersion;
  const pages: PageDeps | undefined =
    secrets && appId !== undefined && version !== undefined
      ? {
          db,
          clock,
          registry,
          secrets,
          alert: pageAlert(logger),
          openChannel: (ref, tenantId) =>
            graphLeadAdsFromSecret(
              secrets,
              ref,
              { version, appId, clock, ...(o.graphBaseUrl ? { baseUrl: o.graphBaseUrl } : {}) },
              tenantId,
            ),
        }
      : undefined;
  const reach = {
    db,
    clock,
    registry,
    logger,
    ...(secrets ? { secrets } : {}),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(o.gallaboxBaseUrl ? { gallaboxBaseUrl: o.gallaboxBaseUrl } : {}),
  };
  return {
    db,
    clock,
    registry,
    runtime,
    secrets,
    files: o.files,
    whatsapp: connectionDeps(reach),
    pages,
    templates: createCheckDeps({
      ...reach,
      metrics: new MetricsRegistry(),
      send: () => runtime.messaging.send,
    }),
    leads: { inquiriesOfLeads, existingInquiries },
  };
}

// ---- connect-unite ----------------------------------------------------------------------------------------------------------------

/** One connection's credential, as read from standard input. Never logged, printed or put into an error. */
export interface UniteKeys {
  id: string;
  app_id: string;
  app_key: string;
  initial_token?: string;
}
export interface UniteMoved {
  /** the same id in both tenants */
  id: string;
  /**
   * `ready`: a dry run with keys; `keys_needed`: give its keys on standard input; `connected`: it is in the target. The keys
   * are stored, NOT checked: Unite has no call that only checks them. The read of M12-02b is the first to use them.
   * `replaced`, in place only: not made again, because its Locations are on another connection now or were taken off Unite.
   */
  connection: 'ready' | 'keys_needed' | 'connected' | 'replaced';
  /** `visits`: ids, see BoundLocation */
  locations: { id: string; outcome: MovedBinding | 'not_tried'; visits?: string[] }[];
}

const PURPOSE = 'unite_connection';

/**
 * The Unite connections of the old clinic, made in the target under the same ids, and their Locations bound. Never calls Unite.
 * With the same clinic as `from` and `to`: what a restore in place found lost, from its export, under the old ids too, so that the
 * same restore, run again, loads the links of the visits and Unite brings none of them twice.
 * `newKeys`: replaces a stored credential. A connection whose credential is not in the store asks for its keys again.
 */
export const connectUnite = (d: UniteDeps, i: UniteInput): Promise<UniteMoved[]> =>
  recorded(
    d,
    i,
    'connect-unite',
    () => connectAll(d, i),
    (r) => ({
      complete: r.every(
        (c) =>
          c.connection === 'replaced' ||
          (c.connection === 'connected' &&
            c.locations.every((l) => l.outcome === 'bound' || l.outcome === 'already_bound')),
      ),
      connections: r.flatMap((c) => [{ id: c.id, outcome: c.connection }, ...c.locations]),
      counts: { n_visits_listed: r.flatMap((c) => c.locations.flatMap((l) => l.visits ?? [])).length },
    }),
  );

type UniteDeps = Pick<ConnectTargetDeps, 'db' | 'clock' | 'registry' | 'secrets'> & {
  /** the export that was loaded says which visits belong to Unite */
  files?: Files | undefined;
};
type UniteInput = ConnectionMoveActor & { keys: readonly UniteKeys[]; newKeys: boolean };
/** The export that was loaded into the clinic to connect: its own after a restore in place, the old clinic's in a move. */
async function loadedExport({ db, files }: UniteDeps, i: { from: string; to: string }) {
  if (!isUuid(i.to)) throw new ConnectionMoveRefused('unknown_tenant');
  const exportId = await db.withTenant(i.to, async (tx) => {
    await holdTarget(tx, i.from);
    return (await tx.db.selectFrom('platform.tenant').select('last_restore_export').executeTakeFirst())
      ?.last_restore_export;
  });
  // in a move the load writes the export together with its end (markRestored), so requireMove has refused before when none is named
  const unknown = i.from === i.to ? 'not_restored' : 'move_export_unknown';
  if (!exportId) throw new ConnectionMoveRefused(unknown);
  if (!files) throw new ConnectionMoveRefused('not_configured');
  return exportRowsOf(db, files, i.from, exportId).catch((e: unknown) => {
    // in place also the new clinic of a move, asked as if it was restored: what was loaded here is the export of the old one
    if (e instanceof RestoreRefused && e.code === 'export_not_found')
      throw new ConnectionMoveRefused(unknown);
    throw e;
  });
}

async function toConnect(d: UniteDeps, i: UniteInput) {
  const { db, clock } = d;
  if (i.from === i.to) {
    const rows = await loadedExport(d, i);
    return db.withTenant(i.to, (tx) => uniteConnectionsLost(tx, rows, clock.now()));
  }
  await requireMove(db, i);
  const live = await db.withTenant(i.from, (tx) => uniteConnectionsToMove(tx, clock.now()));
  if (live.length === 0) return { lost: live, replaced: [] };
  const rows = await loadedExport(d, i);
  const exported = await db.withTenant(i.to, (tx) => uniteLinksOf(tx, rows, clock.now()));
  // the load brings the links of the export; one that the old clinic got after it only tells which visits stay untied
  const lost = live.map((c) => {
    const links = exported.get(c.id) ?? [];
    const known = new Set(links.map((l) => l.booking_id));
    return { ...c, links: [...links, ...c.links.filter((l) => !known.has(l.booking_id))] };
  });
  return { lost, replaced: [] };
}

async function connectAll(d: UniteDeps, i: UniteInput): Promise<UniteMoved[]> {
  const { db, clock, registry, secrets } = d;
  const { lost: wanted, replaced } = await toConnect(d, i);
  await db.withTenant(i.to, requireOutside);
  /** a run that stopped between the row and the value leaves a row that names nothing */
  const inStore = async (ref: string): Promise<boolean> => {
    if (!secrets) throw new ConnectionMoveRefused('not_configured');
    return isStored(secrets, ref as SecretRef, i.to);
  };
  const unknown = i.keys.filter((k) => !wanted.some((w) => w.id === k.id)).map((k) => k.id);
  if (unknown.length > 0) throw new ConnectionMoveRefused('unknown_connection', unknown);
  const correlationId = uuidv7();
  const ctx = (tx: TenantTx) => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'operator' as const, actorId: null, correlationId },
    // as the load itself: no business event comes from it
    origin: 'restore' as const,
  });
  const refOf = (id: string) =>
    db.withTenant(
      i.to,
      async (tx) =>
        (
          await tx.db
            .selectFrom('platform.unite_connection')
            .select('credential_ref')
            .where('id', '=', id)
            .executeTakeFirst()
        )?.credential_ref,
    );

  const out: UniteMoved[] = replaced.map((id) => ({ id, connection: 'replaced', locations: [] }));
  for (const w of wanted) {
    const key = i.keys.find((k) => k.id === w.id);
    const stored = await refOf(w.id);
    const kept = stored !== undefined && (await inStore(stored));
    const one: UniteMoved = {
      id: w.id,
      connection: kept ? 'connected' : key ? 'ready' : 'keys_needed',
      locations: w.bindings.map((b) => ({ id: b.locationId, outcome: 'not_tried' })),
    };
    out.push(one);
    if (!i.confirm) continue;
    if (key && (!kept || i.newKeys)) {
      if (!secrets) throw new ConnectionMoveRefused('not_configured');
      const value = JSON.stringify({
        app_id: key.app_id,
        app_key: key.app_key,
        ...(key.initial_token ? { initial_token: key.initial_token } : {}),
      });
      const ref = (stored ?? newSecretRef(PURPOSE)) as ReturnType<typeof newSecretRef>;
      if (!stored) {
        const made = await db.withTenant(i.to, async (tx) => {
          await holdTarget(tx, i.from);
          return createMovedConnection(ctx(tx), w, ref);
        });
        if (!made) throw new ConnectionMoveRefused('service_missing', [w.id]);
      }
      await (kept ? secrets.rotate(ref, value, i.to) : secrets.putAt(i.to, ref, value));
      one.connection = 'connected';
    }
    if (one.connection !== 'connected') continue;
    one.locations = [];
    for (const b of w.bindings) {
      const { outcome, visits } = await db.withTenant(i.to, async (tx) => {
        await holdTarget(tx, i.from);
        return bindMovedLocation(ctx(tx), w.id, b, w.links);
      });
      one.locations.push({ id: b.locationId, outcome, ...(visits.length > 0 ? { visits } : {}) });
    }
  }
  return out;
}
