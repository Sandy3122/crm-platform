// What operations sees of webhook delivery (M12-13; PADR-050, 059): event codes, ids and error codes, and counters. Never the
// address, a header, the body, a key or its reference, or what the receiver answered beyond its status class.
import type { Logger, MetricsRegistry } from '../log/index.ts';
import type { WebhookNoticeKind } from '../mail/index.ts';
import type { Attempt } from './outcome.ts';

interface At {
  tenantId: string;
  endpointId: string;
}

export interface WebhookDeliveryAlert {
  /** every recorded attempt, a count only */
  attempted(tenantId: string, result: Attempt): void;
  /** the tenant's administrators were told; many at once mean a fault on our side */
  told(info: At & { code: WebhookNoticeKind }): void;
  /** a key could not be used: a fault of ours, never counted against the receiver */
  keyUnusable(info: At & { code: string }): void;
  /** an attempt broke before the request was sent */
  broke(info: At & { code: string }): void;
  /** a record type nobody gave a visibility rule */
  typeWithoutRule(info: At & { type: string }): void;
  /** deliveries of numbered entries could not be made; they are tried again, or (`dead`) no longer */
  fanOutFailed(info: { tenantId: string; workItemId: string; errorCode: string; dead: boolean }): void;
  /** a sender ended in the dead letters; the hourly pass brings it back */
  senderDied(info: { tenantId: string; workItemId: string; errorCode: string }): void;
  /** deliveries older than 30 days, and rows of deleted endpoints, were removed */
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  purgeDied(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

const outcomeOf = (a: Attempt): string =>
  a.kind === 'answered' ? `status_${Math.floor(a.status / 100)}xx` : a.kind === 'failed' ? a.code : a.kind;

export function webhookDeliveryAlert(logger: Logger, metrics: MetricsRegistry): WebhookDeliveryAlert {
  const attempts = metrics.counter('webhook_attempts_total', ['outcome']);
  const notices = metrics.counter('webhook_notices_total', ['kind']);
  const faults = metrics.counter('webhook_delivery_faults_total', ['kind']);
  const died = metrics.counter('webhook_sender_dead_letter_total');
  const purged = metrics.counter('webhook_rows_purged_total');
  const purgeDead = metrics.counter('webhook_purge_dead_letter_total');
  const line = ({ tenantId, endpointId }: At) => logger.with({ tenantId, correlationId: endpointId });
  const endpoint = ({ endpointId }: At) => ({ ref_type: 'webhook_endpoint', ref_id: endpointId });
  return {
    attempted: (_tenantId, result) => attempts.inc({ outcome: outcomeOf(result) }),
    told(i) {
      notices.inc({ kind: i.code });
      line(i).warn('webhook.endpoint_notice', { ...endpoint(i), reason_code: i.code });
    },
    keyUnusable(i) {
      faults.inc({ kind: 'key_unusable' });
      line(i).error('webhook.key_unusable', { ...endpoint(i), error_code: i.code });
    },
    broke(i) {
      faults.inc({ kind: 'attempt_broke' });
      line(i).error('webhook.attempt_broke', { ...endpoint(i), error_code: i.code });
    },
    typeWithoutRule(i) {
      faults.inc({ kind: 'type_without_rule' });
      line(i).error('feed.type_without_rule', { ...endpoint(i), reason_code: i.type });
    },
    fanOutFailed({ tenantId, workItemId, errorCode, dead }) {
      faults.inc({ kind: dead ? 'fan_out_dead' : 'fan_out' });
      logger
        .with({ tenantId, correlationId: workItemId })
        .error(dead ? 'webhook.fan_out_dead_lettered' : 'webhook.fan_out_failed', {
          ref_type: 'work_item',
          ref_id: workItemId,
          error_code: errorCode,
        });
    },
    senderDied({ tenantId, workItemId, errorCode }) {
      died.inc();
      logger.with({ tenantId, correlationId: workItemId }).error('webhook.sender_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
    purged({ tenantId, workItemId, count }) {
      purged.inc({}, count);
      logger.with({ tenantId, correlationId: workItemId }).info('webhook.purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'feed_retention',
      });
    },
    purgeDied({ tenantId, workItemId, errorCode }) {
      purgeDead.inc();
      logger.with({ tenantId, correlationId: workItemId }).error('webhook.purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}
