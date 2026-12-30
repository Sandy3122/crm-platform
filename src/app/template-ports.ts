// The ports of the connection checks (M4-06; PADR-081 items 7 and 8, 048, 035): the composition root's implementations,
// joining the template sync, the health check and the reconcile (src/platform/messaging/templates.ts) to the task
// module, the send path, the secret store and the connection service. The API and the worker both call
// `registerMessagingCheckPorts`, so an item the API enqueues is a kind the worker runs with the same ports.
//
// Choices (where the plan was silent):
//  * tasks: the task module's `deadlineTasksForStricterTemplate`, origin `integration`, a new correlation id per call.
//  * affected bookings: a Booking with a `queued` or `pending` send of the template on this connection (a `pending` one
//    may still go out). One entry per Booking, with an attendee's Contact when there is one.
//  * own callback URLs: none. The URL carries the webhook token and only its digest is stored, so the reconcile cannot
//    rebuild it; our webhook is recognised by the provider id stored on the connection (`ownWebhookId`) instead. A
//    disabled webhook of ours then cannot be re-registered here: the reconcile marks the connection `needs_rotation`
//    and alerts once; the asynchronous token rotation that can re-register it is M4-10.
//  * pause: `setConnectionPaused` of the connection service (its own transactions, after the item's commit).
//  * rotate (fix item 1): `rotateWebhookToken` of the connection service with connection dependencies built here: the
//    public base URL (config `http.publicBaseUrl`, CRM_PUBLIC_BASE_URL), the secret store and the Gallabox channel of
//    the stored secret. 'unavailable' without a base URL or a secret store, and when the connection service answers
//    `not_found` (no stored webhook or no Gallabox connection: retrying would not help, staff must act); 'rotated' on
//    success. Runs outside any transaction (the service opens its own); any other error is the handler's to retry.
//  * status: the runtime's one send path (`applyDeliveryStatus`), so a repaired status follows the same rules.
//  * alert: an event code with ids and a counter, the Unite and silence pattern (PADR-059).
import { deadlineTasksForStricterTemplate, type TaskCtx } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database, TenantTx } from '../platform/db/index.ts';
import { uuidv7 } from '../platform/ids.ts';
import type { Logger, MetricsRegistry } from '../platform/log/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  claimProvenChannel,
  connectionAlert,
  rotateWebhookToken,
  setConnectionPaused,
} from '../platform/messaging/connection.ts';
import { consentMirrorKind } from '../platform/messaging/consent-mirror.ts';
import { gallaboxChannelFromSecret, gallaboxStoredDisplayPhone } from '../platform/messaging/gallabox.ts';
import { registerConnectionRequestKind } from '../platform/messaging/settings.ts';
import {
  type AffectedBooking,
  type MessagingCheckAlert,
  type MessagingCheckDeps,
  registerMessagingChecks,
} from '../platform/messaging/templates.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { outsideKind, requireOutside } from '../platform/tenancy/outside.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { channelForPort } from './send-ports.ts';

/** A fixed code, never a value. */
class CheckPortError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'CheckPortError';
    this.code = code;
  }
}

const WARN: ReadonlySet<MessagingCheckAlert['event']> = new Set([
  'quality_fell',
  'tier_fell',
  'connection_unhealthy',
  'webhook_needs_rotation',
  'rotation_unavailable',
]);

export function createCheckAlert(o: {
  logger: Logger;
  metrics: MetricsRegistry;
}): (a: MessagingCheckAlert) => void {
  const counter = o.metrics.counter('messaging_connection_alerts_total', ['kind']);
  return (a) => {
    counter.inc({ kind: a.event });
    const log = o.logger.with({ tenantId: a.tenantId, correlationId: uuidv7() });
    const fields = {
      ref_type: 'messaging_connection',
      ref_id: a.connectionId,
      reason_code: a.reasonCode ?? a.event,
    };
    if (WARN.has(a.event)) log.warn(`messaging.${a.event}`, fields);
    else log.info(`messaging.${a.event}`, fields);
  };
}

async function affectedBookings(
  tx: TenantTx,
  a: { connectionId: string; templateName: string; language: string },
): Promise<AffectedBooking[]> {
  const rows = await tx.db
    .selectFrom('inbound.message_attempt as m')
    .innerJoin('inbound.whatsapp_template as t', 't.id', 'm.template_id')
    .innerJoin('platform.booking as b', 'b.id', 'm.booking_id')
    .leftJoin('platform.booking_attendee as p', 'p.booking_id', 'b.id')
    .select(['b.id as booking_id', 'b.starts_at', 'b.location_id', 'p.contact_id'])
    .where('m.connection_id', '=', a.connectionId)
    .where('t.template_name', '=', a.templateName)
    .where('t.language', '=', a.language)
    .where('m.status', 'in', ['queued', 'pending'])
    .orderBy('b.id')
    .execute();
  const out = new Map<string, AffectedBooking>();
  for (const r of rows) {
    const seen = out.get(r.booking_id);
    if (seen && seen.contactId !== null) continue;
    out.set(r.booking_id, {
      bookingId: r.booking_id,
      contactId: r.contact_id ?? null,
      startsAt: r.starts_at,
      locationId: r.location_id,
    });
  }
  return [...out.values()];
}

export interface CheckPortOptions {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
  logger: Logger;
  metrics: MetricsRegistry;
  secrets?: SecretStore;
  /** the public https base URL of this platform (config `http.publicBaseUrl`); absent = the rotate is unavailable */
  publicBaseUrl?: string;
  /** the Gallabox base address (tests: the local fake); absent = Gallabox itself */
  gallaboxBaseUrl?: string;
  /** the runtime's send path, read when a status is applied (registered before this) */
  send: () => Runtime['messaging']['send'];
}

/**
 * The connection service's dependencies for a stored connection (rotate, remove, the asynchronous connect of M4-10):
 * the public base URL, the secret store and the Gallabox channel of a stored secret. Undefined without a base URL or a
 * secret store (this process cannot reach the provider for a connection).
 */
export function connectionDeps(
  o: Pick<CheckPortOptions, 'db' | 'clock' | 'registry' | 'secrets' | 'publicBaseUrl' | 'gallaboxBaseUrl'> & {
    logger?: Logger;
  },
): ConnectDeps | undefined {
  const base = o.publicBaseUrl;
  const secrets = o.secrets;
  if (!base || !secrets) return undefined;
  return {
    db: o.db,
    secrets,
    clock: o.clock,
    registry: o.registry,
    callbackBase: base,
    ...(o.logger ? { alert: connectionAlert(o.logger) } : {}),
    // credentials in hand are never used here: every connect of M4-10 reads its pair from the secret store
    channelFromCredentials: () => {
      throw new CheckPortError('not_a_connect');
    },
    openChannel: (secretRef, target, tenantId) =>
      gallaboxChannelFromSecret(
        secrets,
        secretRef,
        target,
        { clock: o.clock, ...(o.gallaboxBaseUrl ? { baseUrl: o.gallaboxBaseUrl } : {}) },
        tenantId,
      ),
  };
}

/**
 * What is missing for WhatsApp connections to work end to end in this process (M4 review H4 and M5), as fixed codes
 * for a warning at start: the webhook needs both the public base URL (its address) and the park key (the receiver);
 * the connection service needs the base URL and a secret store. Empty when all is set or nothing is (WhatsApp off).
 */
export function messagingConfigWarnings(o: {
  publicBaseUrl: string | undefined;
  webhookParkKey: string | undefined;
  secrets: boolean;
}): string[] {
  const out: string[] = [];
  if (o.publicBaseUrl && !o.webhookParkKey) out.push('park_key_missing');
  if (!o.publicBaseUrl && o.webhookParkKey) out.push('public_base_url_missing');
  if ((o.publicBaseUrl || o.webhookParkKey) && !o.secrets) out.push('secret_store_missing');
  return out;
}

/** The real ports of the connection checks. */
export function createCheckDeps(o: CheckPortOptions): MessagingCheckDeps {
  return {
    registry: o.registry,
    clock: o.clock,
    metrics: o.metrics,
    logger: o.logger,
    channelFor: channelForPort(o.clock, o.secrets, o.gallaboxBaseUrl),
    tasks: {
      deadlineTasks: async (tx, input) => {
        const c: TaskCtx = {
          tx,
          clock: o.clock,
          registry: o.registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'integration',
        };
        return deadlineTasksForStricterTemplate(c, input);
      },
    },
    affectedBookings,
    ownCallbackUrls: async () => [],
    ownWebhookId: async (tx, connectionId) =>
      (
        await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select('provider_webhook_id')
          .where('id', '=', connectionId)
          .executeTakeFirst()
      )?.provider_webhook_id ?? undefined,
    rotate: async ({ tenantId, connectionId }) => {
      const deps = connectionDeps(o);
      if (!deps) return 'unavailable';
      await o.db.withTenant(tenantId, requireOutside); // M12-19: before the provider is called
      try {
        await rotateWebhookToken(deps, tenantId, connectionId);
      } catch (e) {
        if (e instanceof ConnectionError && e.code === 'not_found') return 'unavailable';
        throw e;
      }
      return 'rotated';
    },
    pauseConnection: ({ tenantId, connectionId }) =>
      setConnectionPaused({ db: o.db, registry: o.registry, clock: o.clock }, tenantId, connectionId, true),
    // M15-S5: the channel claim after a template naming it was read with the connection's own keys
    claimChannel: ({ tenantId, connectionId }) => claimProvenChannel({ db: o.db }, tenantId, connectionId),
    applyStatus: (tx, ev) => {
      const send = o.send();
      if (!send) throw new CheckPortError('no_send_path');
      return send.applyDeliveryStatus(tx, ev);
    },
    alert: createCheckAlert({ logger: o.logger, metrics: o.metrics }),
  };
}

/**
 * Registers the four connection kinds with their ports and the settings screen's request kind (M4-10: connect, pause,
 * resume, rotate, remove), so the API and the worker register them alike.
 */
export function registerMessagingCheckPorts(
  runtime: Runtime,
  o: Omit<CheckPortOptions, 'registry' | 'send'>,
): void {
  const checkDeps = createCheckDeps({ ...o, registry: runtime.registry, send: () => runtime.messaging.send });
  registerMessagingChecks(runtime.registry, checkDeps);
  // the consent mirror (PADR-081 item 9(d)): the provider's flags follow a recorded STOP or START, best effort
  runtime.registry.register(
    outsideKind(consentMirrorKind({ clock: o.clock, logger: o.logger, channelFor: checkDeps.channelFor })),
  );
  const secrets = o.secrets;
  registerConnectionRequestKind(runtime.registry, {
    db: o.db,
    registry: runtime.registry,
    clock: o.clock,
    logger: o.logger,
    connectDeps: connectionDeps({ ...o, registry: runtime.registry }),
    displayPhoneOf: async (ref, tenantId) =>
      secrets ? gallaboxStoredDisplayPhone(secrets, ref, tenantId) : undefined,
    ...(secrets
      ? {
          removeSecret: (ref: string, tenantId: string) =>
            secrets.remove(ref as Parameters<SecretStore['remove']>[0], tenantId),
        }
      : {}),
  });
}
