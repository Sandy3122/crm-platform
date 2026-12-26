// Sending webhooks (M12-13; PADR-043, 049, 050). A work item stands for one endpoint, not for one delivery: there are two per
// endpoint, each sends one delivery after the other for a few seconds and then queues its successor. So a long list of
// deliveries is two items, an endpoint never gets more than two requests at once, and endpoints and tenants take turns.
//
//   turn.ts     which delivery goes now                       (short transaction)
//   prepare.ts  may the client see it, and the body           (short transaction)
//   signing.ts  the keys, from the secret store               (no transaction)
//   egress      address check, connection, answer, 15 s       (no transaction)
//   outcome.ts  what the answer means                         (short transaction, fenced)
//
// At least once: a crash after the send leaves the delivery `sending`; when its lease is over it goes again with the same
// `webhook-id`. The dedupe key of an item is cleared when it starts: a wake-up that comes while it runs makes a new item,
// and an item that is tried again never meets that one.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { EgressError, type WebhookEgress } from '../egress/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import type { WorkContext, WorkKind, WorkRegistry } from '../work/index.ts';
import type { WebhookDeliveryAlert } from './alert.ts';
import { errorCodeOf, WEBHOOK_DELIVER_KIND, WEBHOOK_ENDPOINT_REF, wakeSenders } from './fan-out.ts';
import { requeueFanOuts } from './fan-out-again.ts';
import { webhookIdOf } from './history.ts';
import { queueWebhookNotice, type TellAdmins } from './notice.ts';
import { type Attempt, recordAttempt } from './outcome.ts';
import { type PrepareDeps, prepareDelivery } from './prepare.ts';
import { signDelivery } from './signing.ts';
import { nextTurnAt, stillGoes, type Turn, takeTurn } from './turn.ts';

/** No new request after this long, so an item ends within 5 s + the keys + one request, and a stopping worker soon. */
const RUN_MS = 5_000;
const RUN_DELIVERIES = 10;
const HEARTBEAT_MS = 5_000;

export interface WebhookSender {
  egress: Pick<WebhookEgress, 'post'>;
  secrets?: SecretStore | undefined;
}

export interface WebhookDeliverDeps extends PrepareDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent where the kind is only queued (the API) */
  sender?: WebhookSender | undefined;
  alert?: WebhookDeliveryAlert | undefined;
}

export function webhookDeliverKind(deps: WebhookDeliverDeps): WorkKind {
  return {
    name: WEBHOOK_DELIVER_KIND,
    pool: 'c', // webhooks only: a receiver that hangs never takes a place from a patient's message
    priority: 2,
    orderingKey: 'required', // one of the endpoint's two places
    expiry: { kind: 'never', reason: 'the deliveries it stands for are still owed' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    // for our own faults only: the receiver's failures are counted on the delivery. Dead: the hourly pass wakes the endpoint.
    retry: { maxAttempts: 8, baseDelayMs: 1_000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 45_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.senderDied({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { refId: endpointId, correlationId } = await ctx.details();
      if (endpointId === null) return { status: 'dead', errorCode: 'bad_work_item' };
      const { sender } = deps;
      if (!sender) return { status: 'retry', errorCode: 'webhook_sender_missing' };
      const run = new Run(ctx, deps, sender, endpointId, correlationId);
      await run.sendWhatIsDue();
      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        const now = deps.clock.now();
        const at = await nextTurnAt(tx, endpointId, now, ctx.item.attempt > 1);
        if (at) await wakeSenders(tx, deps.registry(), deps.clock, endpointId, at, correlationId);
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
}

/** One claim of a sender: its turns, one after the other. */
class Run {
  readonly #lost = new AbortController();
  readonly #stop: AbortSignal;
  readonly ctx: WorkContext;
  readonly deps: WebhookDeliverDeps;
  readonly sender: WebhookSender;
  readonly endpointId: string;
  readonly correlationId: string;
  constructor(
    ctx: WorkContext,
    deps: WebhookDeliverDeps,
    sender: WebhookSender,
    endpointId: string,
    correlationId: string,
  ) {
    this.ctx = ctx;
    this.deps = deps;
    this.sender = sender;
    this.endpointId = endpointId;
    this.correlationId = correlationId;
    this.#stop = AbortSignal.any([ctx.signal, ctx.stopping, this.#lost.signal]);
  }

  async sendWhatIsDue(): Promise<void> {
    const started = performance.now();
    for (let n = 0; n < RUN_DELIVERIES; n++) {
      if (this.#stop.aborted || performance.now() - started > RUN_MS) return;
      const turn = await this.#fenced((tx, tell) => this.#take(tx, tell, n === 0));
      if (!turn) return;
      await this.#attempt(turn);
    }
  }

  /** A transaction in which this claim is still ours, or nothing happens in it. What it told is logged after the commit. */
  async #fenced<T>(work: (tx: TenantTx, tell: TellAdmins) => Promise<T>): Promise<T | null> {
    const { ctx, deps, endpointId, correlationId } = this;
    const told: Parameters<TellAdmins>[0][] = [];
    const result = await ctx.inTenant(async (tx) => {
      if (!(await ctx.stillClaimedIn(tx))) return null;
      return work(tx, async (code) => {
        await queueWebhookNotice(tx, deps.registry(), deps.clock, { code, endpointId, correlationId });
        told.push(code);
      });
    });
    for (const code of told) deps.alert?.told({ tenantId: ctx.item.tenantId, endpointId, code });
    return result;
  }

  async #take(tx: TenantTx, tell: TellAdmins, first: boolean): Promise<Turn | null> {
    const { ctx, deps, endpointId } = this;
    if (first)
      await tx.db
        .updateTable('platform.work_item')
        .set({ dedupe_key: null })
        .where('id', '=', ctx.item.id)
        .execute();
    return takeTurn(tx, endpointId, deps.clock.now(), () => tell('webhook_undelivered'));
  }

  async #attempt(turn: Turn): Promise<void> {
    const { ctx, deps, correlationId } = this;
    const { result, lostKeys } = await this.#send(turn);
    const mine = await this.#fenced(async (tx, tell) => {
      const now = deps.clock.now();
      const recorded = await recordAttempt(tx, { now, correlationId, tell }, turn, result);
      if (recorded && lostKeys && (await currentKeyIsAmong(tx, turn.endpoint.id, lostKeys)))
        await tell('webhook_key_lost');
      return recorded;
    });
    if (mine) deps.alert?.attempted(ctx.item.tenantId, result);
  }

  /** No transaction is open in here, except two short reads: `prepareDelivery` and, last, `stillGoes`. */
  async #send(turn: Turn): Promise<{ result: Attempt; lostKeys?: ReadonlySet<string> }> {
    const { ctx, deps, sender } = this;
    const who = { tenantId: ctx.item.tenantId, endpointId: turn.endpoint.id };
    try {
      const p = await ctx.inTenant((tx) => prepareDelivery(tx, deps, turn));
      if (!p.ok) {
        if (p.typeWithoutRule) deps.alert?.typeWithoutRule({ ...who, type: p.typeWithoutRule });
        return { result: { kind: 'not_sent', reason: p.reason } };
      }
      if (!sender.secrets) {
        deps.alert?.keyUnusable({ ...who, code: 'secret_store_missing' });
        return { result: { kind: 'released', pause: true } };
      }
      const message = {
        id: webhookIdOf(turn.deliveryId),
        endpointId: turn.endpoint.id,
        body: p.body,
        tenantId: ctx.item.tenantId,
      };
      const signed = await signDelivery({ clock: deps.clock, secrets: sender.secrets }, message, p.keys);
      for (const k of signed.unusable) deps.alert?.keyUnusable({ ...who, code: k.code });
      if (!signed.headers) {
        if (p.keys.length === 0) deps.alert?.keyUnusable({ ...who, code: 'no_key' });
        const lostKeys = new Set(signed.unusable.filter((k) => k.lost).map((k) => k.keyId));
        return { result: { kind: 'released', pause: true }, lostKeys };
      }
      if (!(await ctx.inTenant((tx) => stillGoes(tx, turn))))
        return { result: { kind: 'released', pause: false } };
      return { result: await this.#post(turn.endpoint.url, signed.headers, p.body) };
    } catch (e) {
      deps.alert?.broke({ ...who, code: errorCodeOf(e) });
      return { result: { kind: 'our_error' } };
    }
  }

  async #post(
    url: string,
    headers: Parameters<WebhookEgress['post']>[0]['headers'],
    body: Uint8Array,
  ): Promise<Attempt> {
    // a claim that somebody else took over stops the request; an error of the database here says nothing about the claim
    const beat = setInterval(() => {
      this.ctx.heartbeat().then(
        (ours) => (ours ? undefined : this.#lost.abort()),
        () => undefined,
      );
    }, HEARTBEAT_MS);
    const started = performance.now();
    const durationMs = () => performance.now() - started;
    try {
      const { status, retryAfterSeconds } = await this.sender.egress.post({ url, headers, body }, this.#stop);
      return { kind: 'answered', status, retryAfterSeconds, durationMs: durationMs() };
    } catch (e) {
      if (!(e instanceof EgressError) || e.code === 'request_invalid') throw e;
      if (e.code === 'aborted') return { kind: 'released', pause: false, mayHaveArrived: true };
      return { kind: 'failed', code: e.code, durationMs: durationMs() };
    } finally {
      clearInterval(beat);
    }
  }
}

/** Rotating the key helps only when the CURRENT key is the lost one, or there is none, and the endpoint is still in use. */
async function currentKeyIsAmong(
  tx: TenantTx,
  endpointId: string,
  lost: ReadonlySet<string>,
): Promise<boolean> {
  const r = await sql<{ key_id: string | null }>`
    select k.id as key_id
      from platform.webhook_endpoint e
      join iam.service_client c on c.tenant_id = e.tenant_id and c.id = e.service_client_id and c.status = 'active'
      left join platform.webhook_key k on k.tenant_id = e.tenant_id and k.endpoint_id = e.id and k.retire_at is null
     where e.id = ${endpointId} and e.deleted_at is null`.execute(tx.db);
  const row = r.rows[0];
  return row !== undefined && (row.key_id === null || lost.has(row.key_id));
}

/**
 * The worker's hourly call for each runnable tenant: an endpoint with deliveries and no sender (its item died, or was lost)
 * gets its senders back, and a fan-out that died is queued again. Answers how many endpoints that were.
 */
export async function ensureWebhookSenders(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  await requeueFanOuts(tx, registry, clock, correlationId);
  const r = await sql<{ id: string }>`
    select e.id from platform.webhook_endpoint e
     where (exists (select 1 from platform.webhook_delivery d where d.endpoint_id = e.id and d.state = 'waiting')
         or exists (select 1 from platform.webhook_delivery d where d.endpoint_id = e.id and d.state = 'sending'))
       and not exists (select 1 from platform.work_item w
                        where w.kind = ${WEBHOOK_DELIVER_KIND} and w.ref_type = ${WEBHOOK_ENDPOINT_REF}
                          and w.ref_id = e.id and w.state in ('ready', 'claimed'))
     order by e.id`.execute(tx.db);
  for (const { id } of r.rows) await wakeSenders(tx, registry, clock, id, clock.now(), correlationId);
  return r.rows.length;
}
