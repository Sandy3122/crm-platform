// The consent mirror (PADR-081 item 4 and item 9(d); M4 review M2). The platform's own consent record is the only
// source; after a patient's STOP or START is recorded, the provider's flags are written to match, best effort, so the
// provider's own tools (and anyone looking at its inbox) see the same state. The provider's flag is never read.
//
// One work item per WhatsApp conversation row (ids only: the row's id), queued in the processing transaction of the
// message that carried the keyword, coalesced while one waits. The handler reads the row's CURRENT state when it runs
// (so a STOP and a START in quick succession mirror the last one), opens the connection's channel, makes ONE call and
// never retries it (a failed mirror is logged with a fixed code; the next keyword mirrors again). A STOP is a marketing
// opt-out (PADR-048): the mirror keeps `message` on and sets `marketing` to the platform's state. Only a phone sender
// has flags at the provider. No number, text or provider id in any log line or work item.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { saidStop } from '../inbound/index.ts';
import type { Logger } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import type { MessagingChannel } from './types.ts';

export const CONSENT_MIRROR_KIND = 'messaging.consent_mirror';

export interface ConsentMirrorDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  /** the channel of a connection, read in the item's tenant transaction (RLS); throws when there is none */
  channelFor(connectionId: string, tx: TenantTx): MessagingChannel | Promise<MessagingChannel>;
}

/** Queue the mirror of a conversation row's consent (in the processing transaction); nothing when not registered. */
export async function enqueueConsentMirror(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  conversationRowId: string,
  correlationId: string,
): Promise<void> {
  if (!registry.all().some((k) => k.name === CONSENT_MIRROR_KIND)) return;
  await enqueue(tx, registry, clock, {
    kind: CONSENT_MIRROR_KIND,
    correlationId,
    refType: 'whatsapp_conversation',
    refId: conversationRowId,
    dedupeKey: `consent_mirror:${conversationRowId}`,
    // one at a time per conversation row, in order (a STOP and a START are mirrored in the order recorded)
    orderingKey: `consent_mirror:${conversationRowId}`,
    notBefore: clock.now(),
  });
}

export function consentMirrorKind(deps: ConsentMirrorDeps): WorkKind {
  return {
    name: CONSENT_MIRROR_KIND,
    pool: 'a', // an external write
    priority: 3, // a mirror: nothing waits for it
    orderingKey: 'required',
    expiry: { kind: 'after', ms: 24 * 3_600_000 },
    // PADR-098: consent mirroring keeps running while the tenant is suspended
    pause: { maintenance: 'hold', suspended: 'run' },
    // never retried by itself: a write the provider may already have applied, and harmless to miss once
    retry: { maxAttempts: 1, baseDelayMs: 60_000, maxDelayMs: 60_000 },
    leaseMs: 90_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'whatsapp_conversation' || !isUuid(d.refId))
        return { status: 'dead', errorCode: 'bad_work_item' };
      const rowId = d.refId;
      const log = deps.logger.with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId });
      let code = 'mirrored';
      const found = await ctx.inTenant(async (tx) => {
        const r = await tx.db
          .selectFrom('inbound.whatsapp_conversation')
          .select(['connection_id', 'contact_wa_id', 'sender_kind'])
          .where('id', '=', rowId)
          .executeTakeFirst();
        if (!r || r.sender_kind !== 'phone') return undefined;
        const stopped = await saidStop(tx, r.connection_id, r.contact_wa_id);
        try {
          return { row: r, stopped, channel: await deps.channelFor(r.connection_id, tx) };
        } catch {
          return 'no_channel' as const;
        }
      });
      if (found === undefined) code = 'no_phone_sender';
      else if (found === 'no_channel') code = 'no_channel';
      else {
        try {
          await found.channel.mirrorConsent(
            { kind: 'phone', digits: found.row.contact_wa_id },
            { message: true, marketing: !found.stopped },
          );
        } catch (e) {
          code = isMessagingError(e) ? `failed_${e.code}` : 'failed_unexpected';
        }
      }
      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return;
        await ctx.completeIn(tx);
      });
      const fields = { ref_type: 'whatsapp_conversation', ref_id: rowId, reason_code: code };
      if (code === 'mirrored') log.info('messaging.consent_mirrored', fields);
      else log.warn('messaging.consent_mirror_skipped', fields);
      return { status: 'done' };
    },
  };
}
