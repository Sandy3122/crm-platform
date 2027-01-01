// The AI of one process (M15-IX group C): the one gateway over the database store, the operator's switches and the secret
// store, built once by the composition root (the API and the worker) and handed to the routes and the auto-reply work kind.
// A gateway is cheap to make: `gateway()` makes one per use, so each use has its own metering hook (the log row it writes
// names its chat and the person who asked). Tests pass fake adapters; nothing here calls a vendor by itself.
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import type { Logger } from '../log/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import { type AiGateway, type AiInteraction, createAiGateway } from './gateway.ts';
import type { AiHttpOptions } from './http.ts';
import { type AiPlatformSwitches, aiPlatformSwitchResolver } from './platform-switches.ts';
import { writeAiLog } from './reply-log.ts';
import { dbAiConfigStore } from './store.ts';
import type { AiProvider, ProviderAdapter } from './types.ts';

export interface AiServiceOptions {
  db: Pick<Database, 'withTenant' | 'withPlatform'>;
  clock: Clock;
  /** the one secret store; absent: no key can be saved or read (every call is `config_unavailable`) */
  secrets?: SecretStore | undefined;
  logger?: Logger | undefined;
  /** the operator's switches; default: read live from platform.platform_setting (a cache of at most 30 s) */
  switches?: AiPlatformSwitches | undefined;
  /** tests only: fake adapters (never a live vendor in a test) */
  adapters?: Partial<Record<AiProvider, ProviderAdapter>> | undefined;
  http?: AiHttpOptions | undefined;
}

export interface AiService {
  readonly switches: AiPlatformSwitches;
  readonly secrets: SecretStore | undefined;
  /**
   * A gateway. `meter`, when given, writes the log row of each `run` (ok or the error code, tokens, time) in its own short
   * transaction of the business, naming the chat and the person; a failed write never fails the call.
   */
  gateway(meter?: { conversationId?: string; requestedBy?: string }): AiGateway;
  /** A gateway whose `run` hands its metering record to `onInteraction` (the auto-reply writes one row of its own). */
  gatewayWith(onInteraction: (rec: AiInteraction) => void): AiGateway;
}

export function createAiService(o: AiServiceOptions): AiService {
  const switches = o.switches ?? aiPlatformSwitchResolver({ db: o.db, clock: o.clock });
  const config = dbAiConfigStore({ db: o.db, secrets: o.secrets });
  const make = (onInteraction?: (rec: AiInteraction) => void | Promise<void>) =>
    createAiGateway({
      switches,
      config,
      clock: o.clock,
      logger: o.logger,
      ...(o.adapters ? { adapters: o.adapters } : {}),
      ...(o.http ? { http: o.http } : {}),
      ...(onInteraction ? { onInteraction } : {}),
    });
  return {
    switches,
    secrets: o.secrets,
    gateway(meter) {
      if (!meter) return make();
      return make(async (rec) => {
        await o.db.withTenant(rec.tenantId, (tx) =>
          writeAiLog(tx, {
            job: rec.job,
            conversationId: meter.conversationId ?? null,
            requestedBy: meter.requestedBy ?? null,
            provider: rec.provider,
            model: rec.model,
            outcome: rec.outcome,
            tokensIn: rec.tokensIn,
            tokensOut: rec.tokensOut,
            durationMs: rec.durationMs,
            at: rec.at,
          }),
        );
      });
    },
    gatewayWith(onInteraction) {
      return make(onInteraction);
    },
  };
}
