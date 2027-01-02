// The parts of the Unite read before a restored clinic reopens (M12-02b), put together for the restore tool: the worker's own
// client, applier and erasure keys. The step gets the list call alone, so no write can reach Unite through it.
import { createUniteSyncApplier, uniteClients } from '../modules/integration/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import { createLogger, type Logger } from '../platform/log/index.ts';
import type { UniteReadDeps } from '../platform/restore/index.ts';
import { fingerprintKeys } from '../platform/retention/index.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { uniteHostResolver } from '../platform/settings/index.ts';

export function uniteReadDeps(o: {
  db: Database;
  clock: Clock;
  runtime: Runtime;
  config: Pick<Config, 'unite' | 'retention'>;
  secrets?: SecretStore | undefined;
  followBooking?: Runtime['workflow']['followBooking'];
  /** tests give a local fake and no gap */
  fetch?: typeof fetch;
  pacerGapMs?: number;
  /** where a failed read of the Unite hosts is reported (a code only); default: standard output */
  logger?: Logger;
}): UniteReadDeps {
  const { db, clock, runtime, config, secrets } = o;
  const { registry, bus } = runtime;
  const pace = o.pacerGapMs !== undefined ? { pacerGapMs: o.pacerGapMs } : {};
  const root = config.retention.fingerprintRootKey;
  const keys = root ? fingerprintKeys(root) : undefined;
  const hostsLog = (o.logger ?? createLogger({ clock })).with({
    tenantId: 'platform',
    correlationId: 'restore-unite',
  });
  const clientFor = uniteClients({
    clock,
    secrets,
    // M15-S2: the same live hosts as the worker (console -> server -> built in)
    hosts: uniteHostResolver({
      db,
      clock,
      server: config.unite,
      // a code only, never a host or a value
      onReadError: (code) => hostsLog.warn('unite.hosts_read_failed', { error_code: code }),
    }),
    ...pace,
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  return {
    db,
    clock,
    registry,
    readerFor: async (conn, tenantId) => {
      const api = await clientFor(conn, tenantId);
      return { getAllAppointments: (...a) => api.getAllAppointments(...a) };
    },
    applier: createUniteSyncApplier({
      clock,
      registry,
      bus,
      keys,
      followBooking: o.followBooking ?? runtime.workflow.followBooking,
    }),
    keys,
    ...pace,
  };
}
