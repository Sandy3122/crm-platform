// The operator console's money routes (M17-11 manual billing, M17-12 payment links and providers, M17-13 automatic
// renewal; PADR-097 and its amendment 1, 05f §51), contract api/ops-openapi.yaml (tag Money). Every route goes through
// router.route: the session, CSRF on writes and the one permission point (src/platform/ops/policy.ts) run first.
//  * Manual billing calls the SAME functions as tools/ops/record-bundle.ts (recordBundle, recordBundlePayment): the same
//    checks and refusals, one invoice number sequence, corrections as new entries (add-only). `confirm: false` is the
//    command's dry run: nothing is written, and the look is logged as a 'preview' row.
//  * Payment links, automatic renewal and a business's provider call the online functions (src/platform/billing/online.ts).
//    A provider that is off refuses every link and renewal; manual billing works either way.
//  * Keys (owner, authenticator code again) go into the secret store and are never in an answer, a log line or our log. The
//    deployment's production flag is passed to every key and switch call (production refuses test-mode keys).
//  * Every action is in our activity log: one inside a business gets an 'attempted' row first (runBusinessSteps), a platform
//    one too (runPlatformSteps); a refusal keeps the function's own code (already_paid, provider_off, ...).
// Reads write no activity-log row. Codes, ids, dates and amounts only; the business name is shown in the invoice list only.
import {
  allInvoices,
  businessBundles,
  type PanelBundle,
} from '../../billing/panel.ts';
import {
  autoRenewalOf,
  clearPaymentAttention,
  OnlinePaymentRefused,
  openPaymentAttention,
  PAYMENT_PROVIDERS,
  type PaymentProviderName,
  ProviderKeysRefused,
  paymentLinksOf,
  providerForBusiness,
  providerSettings,
  RecordBundleRefused,
  recordBundle,
  recordBundlePayment,
  requestPaymentLink,
  setBusinessProvider,
  setProviderEnabled,
  startAutoRenewal,
  stopAutoRenewal,
  storeProviderKeys,
} from '../../billing/index.ts';
import { sql } from '../../db/index.ts';
import { isUuid } from '../../ids.ts';
import {
  type OpsActionMeta,
  recordOpsPreview,
  recordOpsRefusal,
  runBusinessSteps,
  runPlatformSteps,
} from '../../ops/index.ts';
import type { SecretStore } from '../../secrets/index.ts';
import { tenantStateOf } from '../../tenancy/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import { type OpsContext, OpsProblem, type OpsProblemCode, type OpsRoutes } from './router.ts';

export interface OpsBillingDeps {
  /** the secret store the provider keys go into; absent: keys and switches answer 503 */
  secrets?: SecretStore | undefined;
  /** the work registry links and renewals are queued through; absent: those answer 503 */
  registry?: WorkRegistry | undefined;
  /** the deployment's config.production, passed to every key and switch call */
  production: boolean;
}

/** A refusal of a shared function: the answer's problem code, and the function's own code kept for our log. */
class OpsCodeRefused extends OpsProblem {
  readonly why: string;
  constructor(problem: OpsProblemCode, why: string, field?: string) {
    super(problem, problem === 'not_found' ? undefined : { errors: [{ field: field ?? 'request', code: why }] });
    this.why = why;
  }
  override get refusalCode(): string {
    return this.why;
  }
}

/** the field a value refusal is about */
const FIELD_OF: Record<string, string> = {
  bad_term: 'termMonths',
  bad_start: 'startsOn',
  bad_amount: 'amountMinor',
  bad_currency: 'currency',
  bad_provider: 'provider',
  bad_keys: 'apiKeys',
  mode_mismatch: 'mode',
};

/** The shared functions' refusals as the ops answer: 404 for a business that is gone, 422 for a value, else 409. */
function refusal(e: unknown): never {
  if (e instanceof RecordBundleRefused || e instanceof OnlinePaymentRefused || e instanceof ProviderKeysRefused) {
    const code: string = e.code;
    if (code === 'unknown_tenant' || code === 'unknown_business') throw new OpsCodeRefused('not_found', code);
    const field = FIELD_OF[code];
    if (field) throw new OpsCodeRefused('validation_failed', code, field);
    throw new OpsCodeRefused('conflict', code);
  }
  throw e;
}

const unavailable = (): never => {
  throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
};

const reasonTicket = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 21 },
} as const;
const idParams = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: { type: 'string', maxLength: 64 } },
} as const;
const uuid = { type: 'string', maxLength: 64 } as const;
const providerParams = {
  type: 'object',
  required: ['provider'],
  properties: { provider: { type: 'string', enum: [...PAYMENT_PROVIDERS] } },
} as const;

/** The business id of the address, lower case; 404 when it is not a uuid (the same answer as an unknown business). */
function businessIdOf(params: unknown): string {
  const id = String((params as { businessId?: unknown }).businessId ?? '').toLowerCase();
  if (!isUuid(id)) throw new OpsProblem('not_found');
  return id;
}

/**
 * The handle and ticket the shared functions store in the business's own audit row: the operator's id, and the ticket, or
 * (none given) this request's correlation id, which is also on our activity-log rows, so the two can be matched.
 */
const byOf = (ctx: OpsContext) => ({
  operator: ctx.principal.operatorId,
  ticket: ctx.ticket ?? `ops:${ctx.actor.correlationId ?? ctx.principal.operatorId}`,
});

const metaOf = (ctx: OpsContext, action: string, businessId: string): OpsActionMeta & { businessId: string } => ({
  action,
  businessId,
  reasonCode: ctx.reason,
  ticket: ctx.ticket,
});

/** The currency the business is billed in: its newest current invoice's, else null (no bundle recorded yet). */
const currencyOf = (bundles: readonly PanelBundle[]): string | null =>
  bundles.find((b) => b.paymentState !== 'void' && b.invoice)?.invoice?.currency ?? null;

interface BundleBody {
  termMonths: number;
  startsOn: string;
  amountMinor: number;
  currency: string;
  paid: boolean;
  replacesBundleId?: string;
  confirm: boolean;
  reason: string;
  ticket?: string;
}

interface PaymentBody {
  bundleId: string;
  confirm: boolean;
  reason: string;
  ticket?: string;
}

interface KeysBody {
  mode: 'test' | 'live';
  keyId?: string;
  keySecret?: string;
  secretKey?: string;
  hookSecret: string;
  reason: string;
  ticket?: string;
}

export function opsBillingRoutes(deps: OpsBillingDeps): OpsRoutes {
  return (router) => {
    const { db, clock } = router.deps;

    /** a dry run is a look, not a change: logged as one 'preview' row; a refused dry run as a refusal */
    const preview = async <T>(ctx: OpsContext, meta: OpsActionMeta, fn: () => Promise<T>): Promise<T> => {
      try {
        const out = await fn();
        await recordOpsPreview(db, clock, ctx.actor, meta);
        return out;
      } catch (e) {
        try {
          refusal(e);
        } catch (mapped) {
          if (mapped instanceof OpsCodeRefused)
            await recordOpsRefusal(db, clock, ctx.actor, meta, mapped.refusalCode);
          throw mapped;
        }
      }
    };
    const inBusiness = <T>(ctx: OpsContext, action: string, businessId: string, fn: () => Promise<T>) =>
      runBusinessSteps(db, clock, ctx.actor, metaOf(ctx, action, businessId), async () => {
        try {
          return await fn();
        } catch (e) {
          refusal(e);
        }
      });
    const onPlatform = <T>(ctx: OpsContext, action: string, fn: () => Promise<T>) =>
      runPlatformSteps(
        db,
        clock,
        ctx.actor,
        { action, reasonCode: ctx.reason, ticket: ctx.ticket },
        async () => {
          try {
            return await fn();
          } catch (e) {
            refusal(e);
          }
        },
      );

    // ---- one business ------------------------------------------------------------------------------------------------

    router.route<never>(
      'GET',
      '/businesses/:businessId/billing',
      'billing.read',
      { schema: { params: idParams } },
      async (req, reply) => {
        const businessId = businessIdOf(req.params);
        const state = await tenantStateOf(db, businessId);
        if (state === null) throw new OpsProblem('not_found');
        const bundles = (await businessBundles(db, businessId)) ?? [];
        const currency = currencyOf(bundles);
        const [links, renewal, attention, settings] = await Promise.all([
          paymentLinksOf(db, businessId),
          autoRenewalOf(db, businessId),
          openPaymentAttention(db, { tenantId: businessId }),
          providerSettings(db),
        ]);
        const chosen = await providerForBusiness(db, businessId, currency ?? 'XXX');
        const name = chosen.chosen || currency ? chosen.provider : null;
        return reply.send({
          businessId,
          state,
          currency,
          bundles,
          links,
          renewal,
          attention,
          provider: name
            ? {
                name,
                chosen: chosen.chosen,
                enabled: settings.find((s) => s.provider === name)?.enabled === true,
              }
            : null,
        });
      },
    );

    router.route<BundleBody>(
      'POST',
      '/businesses/:businessId/billing/bundles',
      'bundle.record',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['termMonths', 'startsOn', 'amountMinor', 'currency', 'paid', 'confirm', 'reason'],
            additionalProperties: false,
            properties: {
              // the values are checked by recordBundle itself, so the panel refuses exactly what the command refuses
              termMonths: { type: 'integer', minimum: 0, maximum: 1200 },
              startsOn: { type: 'string', maxLength: 10 },
              amountMinor: { type: 'integer', minimum: -1, maximum: 999_999_999_999_999 },
              currency: { type: 'string', maxLength: 3 },
              paid: { type: 'boolean' },
              replacesBundleId: uuid,
              confirm: { type: 'boolean' },
              ...reasonTicket,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        const b = req.body;
        const input = {
          tenantId: businessId,
          termMonths: b.termMonths,
          startsOn: b.startsOn,
          amountMinor: b.amountMinor,
          currency: b.currency,
          paid: b.paid,
          replacesBundleId: b.replacesBundleId?.toLowerCase(),
          actor: byOf(ctx),
          clock,
        };
        if (!b.confirm) {
          const r = await preview(ctx, metaOf(ctx, 'bundle.record', businessId), () =>
            recordBundle(db, { ...input, confirm: false }),
          );
          return reply.send(r);
        }
        const r = await inBusiness(ctx, 'bundle.record', businessId, () =>
          recordBundle(db, { ...input, confirm: true }),
        );
        return reply.code(201).send(r);
      },
    );

    router.route<PaymentBody>(
      'POST',
      '/businesses/:businessId/billing/payments',
      'payment.record',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['bundleId', 'confirm', 'reason'],
            additionalProperties: false,
            properties: { bundleId: uuid, confirm: { type: 'boolean' }, ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        const input = {
          tenantId: businessId,
          bundleId: req.body.bundleId.toLowerCase(),
          actor: byOf(ctx),
          clock,
        };
        if (!req.body.confirm) {
          const r = await preview(ctx, metaOf(ctx, 'payment.record', businessId), () =>
            recordBundlePayment(db, { ...input, confirm: false }),
          );
          return reply.send(r);
        }
        const r = await inBusiness(ctx, 'payment.record', businessId, () =>
          recordBundlePayment(db, { ...input, confirm: true }),
        );
        return reply.code(201).send(r);
      },
    );

    router.route<{ provider: PaymentProviderName; reason: string; ticket?: string }>(
      'POST',
      '/businesses/:businessId/billing/provider',
      'provider.business_set',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['provider', 'reason'],
            additionalProperties: false,
            properties: { provider: { type: 'string', enum: [...PAYMENT_PROVIDERS] }, ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        await inBusiness(ctx, 'provider.business_set', businessId, () =>
          setBusinessProvider(db, clock, {
            tenantId: businessId,
            provider: req.body.provider,
            operatorId: ctx.principal.operatorId,
          }),
        );
        return reply.send({ provider: req.body.provider });
      },
    );

    router.route<{ bundleId: string; reason: string; ticket?: string }>(
      'POST',
      '/businesses/:businessId/billing/links',
      'payment_link.create',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['bundleId', 'reason'],
            additionalProperties: false,
            properties: { bundleId: uuid, ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        const registry = deps.registry ?? unavailable();
        const r = await inBusiness(ctx, 'payment_link.create', businessId, () =>
          requestPaymentLink(db, registry, clock, {
            tenantId: businessId,
            bundleId: req.body.bundleId.toLowerCase(),
            operatorId: ctx.principal.operatorId,
          }),
        );
        return reply.code(202).send(r);
      },
    );

    router.route<{ termMonths: number; amountMinor: number; currency: string; reason: string; ticket?: string }>(
      'POST',
      '/businesses/:businessId/billing/renewal',
      'renewal.start',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['termMonths', 'amountMinor', 'currency', 'reason'],
            additionalProperties: false,
            properties: {
              termMonths: { type: 'integer', minimum: 0, maximum: 1200 },
              amountMinor: { type: 'integer', minimum: -1, maximum: 999_999_999_999_999 },
              currency: { type: 'string', maxLength: 3 },
              ...reasonTicket,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        const registry = deps.registry ?? unavailable();
        const r = await inBusiness(ctx, 'renewal.start', businessId, () =>
          startAutoRenewal(db, registry, clock, {
            tenantId: businessId,
            termMonths: req.body.termMonths,
            amountMinor: req.body.amountMinor,
            currency: req.body.currency,
            operatorId: ctx.principal.operatorId,
          }),
        );
        return reply.code(202).send(r);
      },
    );

    router.route<{ reason: string; ticket?: string }>(
      'POST',
      '/businesses/:businessId/billing/renewal/stop',
      'renewal.stop',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['reason'],
            additionalProperties: false,
            properties: { ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params);
        const registry = deps.registry ?? unavailable();
        if ((await tenantStateOf(db, businessId)) === null) throw new OpsProblem('not_found');
        const r = await inBusiness(ctx, 'renewal.stop', businessId, () =>
          stopAutoRenewal(db, registry, clock, { tenantId: businessId, operatorId: ctx.principal.operatorId }),
        );
        return reply.code(202).send(r);
      },
    );

    // ---- every business -----------------------------------------------------------------------------------------------

    router.route<never>(
      'GET',
      '/billing/invoices',
      'billing.read',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              page: { type: 'integer', minimum: 1, maximum: 10000 },
              pageSize: { type: 'integer', minimum: 1, maximum: 100 },
            },
          },
        },
      },
      async (req, reply) => {
        const q = req.query as { page?: number; pageSize?: number };
        const page = q.page ?? 1;
        const pageSize = q.pageSize ?? 50;
        const r = await allInvoices(db, { page, pageSize });
        if (r.unreadable > 0) router.deps.log.warn('ops.invoices_unreadable', { count: r.unreadable });
        return reply.send({ ...r, page, pageSize });
      },
    );

    // the payment half of "Needs a decision": every role reads the decision-due list (PADR-102 point 6)
    router.route<never>('GET', '/billing/attention', 'decision_due.read', {}, async (_req, reply) => {
      const open = await openPaymentAttention(db);
      const names = new Map<string, string>();
      for (const id of new Set(open.map((a) => a.businessId))) {
        const name = await db
          .withTenant(id, async (tx) =>
            (
              await sql<{ name: string }>`select name from platform.tenant where id = ${id}`.execute(tx.db)
            ).rows[0]?.name,
          )
          .catch(() => undefined);
        if (name !== undefined) names.set(id, name);
      }
      return reply.send({
        items: open.map((a) => ({ ...a, businessName: names.get(a.businessId) ?? null })),
      });
    });

    router.route<{ reason: string; ticket?: string }>(
      'POST',
      '/billing/attention/:attentionId/clear',
      'payment_attention.clear',
      {
        schema: {
          params: {
            type: 'object',
            required: ['attentionId'],
            properties: { attentionId: { type: 'string', maxLength: 64 } },
          },
          body: {
            type: 'object',
            required: ['reason'],
            additionalProperties: false,
            properties: { ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const attentionId = String((req.params as { attentionId: string }).attentionId).toLowerCase();
        if (!isUuid(attentionId)) throw new OpsProblem('not_found');
        const entry = (await openPaymentAttention(db)).find((a) => a.id === attentionId);
        if (!entry) throw new OpsProblem('not_found');
        await inBusiness(ctx, 'payment_attention.clear', entry.businessId, () =>
          clearPaymentAttention(db, clock, {
            attentionId,
            code: ctx.reason ?? 'cleared',
            operatorId: ctx.principal.operatorId,
          }),
        );
        return reply.code(204).send();
      },
    );

    // ---- the platform: providers (Platform -> Payments) ---------------------------------------------------------------

    router.route<never>('GET', '/platform/payments', 'billing.read', {}, async (_req, reply) =>
      reply.send({ providers: await providerSettings(db), production: deps.production }),
    );

    router.route<KeysBody>(
      'POST',
      '/platform/payments/:provider/keys',
      'provider.keys_set',
      {
        schema: {
          params: providerParams,
          body: {
            type: 'object',
            required: ['mode', 'hookSecret', 'reason'],
            additionalProperties: false,
            properties: {
              mode: { type: 'string', enum: ['test', 'live'] },
              keyId: { type: 'string', maxLength: 64 },
              keySecret: { type: 'string', maxLength: 256 },
              secretKey: { type: 'string', maxLength: 260 },
              hookSecret: { type: 'string', maxLength: 256 },
              ...reasonTicket,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const secrets = deps.secrets ?? unavailable();
        const provider = (req.params as { provider: PaymentProviderName }).provider;
        const b = req.body;
        const apiKeys =
          provider === 'razorpay'
            ? { keyId: b.keyId ?? '', keySecret: b.keySecret ?? '' }
            : { secretKey: b.secretKey ?? '' };
        await onPlatform(ctx, 'provider.keys_set', () =>
          storeProviderKeys(db, secrets, clock, {
            provider,
            mode: b.mode,
            apiKeys,
            hookSecret: b.hookSecret,
            operatorId: ctx.principal.operatorId,
            production: deps.production,
          }),
        );
        // never a key back: the settings only
        const setting = (await providerSettings(db)).find((s) => s.provider === provider);
        return reply.send(setting);
      },
    );

    router.route<{ enabled: boolean; reason: string; ticket?: string }>(
      'POST',
      '/platform/payments/:provider/enabled',
      'provider.enable',
      {
        schema: {
          params: providerParams,
          body: {
            type: 'object',
            required: ['enabled', 'reason'],
            additionalProperties: false,
            properties: { enabled: { type: 'boolean' }, ...reasonTicket },
          },
        },
      },
      async (req, reply, ctx) => {
        const secrets = deps.secrets ?? unavailable();
        const provider = (req.params as { provider: PaymentProviderName }).provider;
        const r = await onPlatform(ctx, 'provider.enable', () =>
          setProviderEnabled(db, secrets, clock, {
            provider,
            enabled: req.body.enabled,
            operatorId: ctx.principal.operatorId,
            production: deps.production,
          }),
        );
        const setting = (await providerSettings(db)).find((s) => s.provider === provider);
        return reply.send({ ...setting, changed: r.changed });
      },
    );
  };
}
