// The billing answer (M11-06; PADR-097 point 7): GET /v1/billing, behind `billing.view`, checked before anything is read.
// One tenant transaction under row level security: the tenant is the session's or the token's, never a parameter (a
// query string is ignored). The current bundle (term, dates, days left, recorded payment state), the bundle recorded
// after it, and the invoice records (number, period, amount in minor units, currency, state). No name, no address.
//
// M17-14 (PADR-097 amendment 1 points 5 and 6): paying from inside the CRM, behind `billing.pay` (Tenant admin by the sync),
// for a staff session only (a person pays; a service client is 403). Every call runs in the request's ONE tenant transaction:
//  GET  /v1/billing/online               the provider for the business and whether it is on, the payment links being made
//                                        or open (the provider's hosted page once it answered), and the automatic renewal
//  POST /v1/billing/bundles/{id}/pay     a hosted payment link for a bundle recorded unpaid (202), or the open one (200).
//                                        Another business's bundle is the same 404 as an unknown one.
//  POST /v1/billing/renewal              automatic renewal on, on the current bundle's term and amount (202)
//  POST /v1/billing/renewal/cancel       automatic renewal off: no further charge (202)
// A refusal is 409 `payment_refused` with errors[0].code (provider_off, already_paid, nothing_to_pay, renewal_on, ...).
// No card data passes through here: only the provider's own page takes it. Audited, ids and codes only.
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import {
  OnlinePaymentRefused,
  onlineBillingIn,
  requestPaymentLinkIn,
  startAutoRenewalIn,
  stopAutoRenewalIn,
} from '../../billing/online.ts';
import { readBilling } from '../../billing/read.ts';
import type { Clock } from '../../clock/index.ts';
import { sql, type TenantTx } from '../../db/index.ts';
import { isUuid } from '../../ids.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const VIEW = 'billing.view';
export const PAY = 'billing.pay';

/** A staff Membership holding billing.pay tenant-wide; a service client is 403 (a person pays, on the provider's page). */
async function requirePayer(p: PipelineContext): Promise<void> {
  await p.access.require(PAY);
  if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
}

/** The online functions' refusals as the CRM answer: another business's or an unknown bundle 404, the rest 409. */
function refused(e: unknown): never {
  if (e instanceof OnlinePaymentRefused) {
    if (e.code === 'unknown_bundle' || e.code === 'unknown_business') throw new ProblemError('not_found');
    throw new ProblemError('payment_refused', { errors: [{ field: 'request', code: e.code }] });
  }
  throw e;
}

/** The currency the business is billed in: its newest invoice that counts (none yet: null). */
async function billingCurrency(tx: TenantTx, now: Date): Promise<string | null> {
  const b = await readBilling(tx, now);
  return b.invoices.find((i) => i.state === 'issued')?.currency ?? null;
}

const view = async (tx: TenantTx, tenantId: string, now: Date) => {
  const v = await onlineBillingIn(tx, tenantId, await billingCurrency(tx, now));
  return {
    provider: v.provider,
    links: v.links.map((l) => ({
      id: l.id,
      bundle_id: l.bundleId,
      state: l.state,
      url: l.url,
      created_at: l.createdAt,
    })),
    renewal: v.renewal
      ? {
          state: v.renewal.state,
          term_months: v.renewal.termMonths,
          amount_minor: v.renewal.amountMinor,
          currency: v.renewal.currency,
          url: v.renewal.url,
          last_charged_at: v.renewal.lastChargedAt,
          cancelled_at: v.renewal.cancelledAt,
        }
      : null,
  };
};

export function registerBillingRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock; registry?: WorkRegistry },
): void {
  const { pipeline, clock } = deps;
  app.get('/v1/billing', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return readBilling(p.tx, clock.now());
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.get('/v1/billing/online', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await requirePayer(p);
      return view(p.tx, p.principal.tenantId, clock.now());
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post<{ Params: { bundleId: string } }>('/v1/billing/bundles/:bundleId/pay', async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      await requirePayer(p);
      const registry = deps.registry;
      if (!registry) throw new ProblemError('database_unavailable');
      const bundleId = req.params.bundleId.toLowerCase();
      if (!isUuid(bundleId)) throw new ProblemError('not_found');
      const tenantId = p.principal.tenantId;
      try {
        const made = await requestPaymentLinkIn(p.tx, registry, clock, { tenantId, bundleId });
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'billing.payment_link_requested',
          entityType: 'tenant_bundle',
          entityId: bundleId,
          correlationId: String(req.id),
          data: { provider: made.provider },
        });
        const link = (await view(p.tx, tenantId, clock.now())).links.find((l) => l.id === made.linkId);
        return { status: 202, body: { link } };
      } catch (e) {
        // the bundle already has a link being made or open: that one is the answer, nothing new is made
        if (e instanceof OnlinePaymentRefused && e.code === 'link_open') {
          const link = (await view(p.tx, tenantId, clock.now())).links.find((l) => l.bundle_id === bundleId);
          if (link) return { status: 200, body: { link } };
        }
        return refused(e);
      }
    });
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  });

  app.post('/v1/billing/renewal', async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      await requirePayer(p);
      const registry = deps.registry;
      if (!registry) throw new ProblemError('database_unavailable');
      const tenantId = p.principal.tenantId;
      // renewal repeats the current bundle: its term, and the amount and currency of its invoice
      const current = (await readBilling(p.tx, clock.now())).bundle;
      const invoice = current
        ? (
            await sql<{ amount_minor: string; currency: string }>`
              select i.amount_minor::text as amount_minor, i.currency from platform.tenant_invoice i
               where i.bundle_id = ${current.id}
                 and not exists (select 1 from platform.tenant_invoice r
                                  where r.tenant_id = i.tenant_id and r.replaces_id = i.id)`.execute(p.tx.db)
          ).rows[0]
        : undefined;
      if (!current || !invoice)
        throw new ProblemError('payment_refused', { errors: [{ field: 'request', code: 'no_bundle' }] });
      try {
        const made = await startAutoRenewalIn(p.tx, registry, clock, {
          tenantId,
          termMonths: current.term_months,
          amountMinor: Number(invoice.amount_minor),
          currency: invoice.currency,
        });
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'billing.renewal_started',
          entityType: 'payment_subscription',
          entityId: made.subscriptionId,
          correlationId: String(req.id),
          data: { provider: made.provider, term_months: current.term_months },
        });
      } catch (e) {
        refused(e);
      }
      return { status: 202, body: { renewal: (await view(p.tx, tenantId, clock.now())).renewal } };
    });
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  });

  app.post('/v1/billing/renewal/cancel', async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      await requirePayer(p);
      const registry = deps.registry;
      if (!registry) throw new ProblemError('database_unavailable');
      const tenantId = p.principal.tenantId;
      try {
        const stopped = await stopAutoRenewalIn(p.tx, registry, clock, { tenantId });
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'billing.renewal_cancelled',
          entityType: 'payment_subscription',
          entityId: stopped.subscriptionId,
          correlationId: String(req.id),
        });
      } catch (e) {
        refused(e);
      }
      return { status: 202, body: { renewal: (await view(p.tx, tenantId, clock.now())).renewal } };
    });
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  });
}
