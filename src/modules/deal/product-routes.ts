// The tenant's product list over HTTP (M9-11; owner decision 6). Tenant configuration owned by the Deal module, so it
// reuses the Deal permissions: `deals.view` (in any Location) reads the list, a tenant-wide `deals.manage` writes it.
// A product belongs to the tenant, not to one Location, so a Location-scoped manager does not change the price list.
//
// Idempotency-Key on create, If-Match on PATCH (428 without, 412 when stale), as on a Deal. Nothing deletes a product:
// PATCH `active: false` deactivates it. The SKU is not in the PATCH body (refused, 400): it never changes once set,
// and the database grants no UPDATE on it either. Another tenant's product answers like an unknown id (404).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import type { DealCtx } from './commands.ts';
import {
  createProduct,
  getProduct,
  listProducts,
  MAX_PRODUCT_NAME,
  MAX_PRODUCT_SKU,
  type ProductRecord,
  updateProduct,
} from './products.ts';
import { ifMatch, staleAs412 } from './routes.ts';

const NAME = { type: 'string', minLength: 1, maxLength: MAX_PRODUCT_NAME } as const;
const PRICE = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const CURRENCY = { type: 'string', pattern: '^[A-Z]{3}$' } as const;

const productSchema = {
  type: 'object',
  required: ['id', 'name', 'sku', 'price_minor', 'currency', 'active', 'version'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    sku: { type: ['string', 'null'] },
    price_minor: { type: 'integer' },
    currency: { type: 'string' },
    active: { type: 'boolean' },
    version: { type: 'integer' },
  },
} as const;

const productListSchema = {
  type: 'object',
  required: ['data'],
  properties: { data: { type: 'array', items: productSchema } },
} as const;

const present = (r: ProductRecord) => ({
  id: r.id,
  name: r.name,
  sku: r.sku,
  price_minor: r.priceMinor,
  currency: r.currency,
  active: r.active,
  version: r.version,
});

export interface ProductRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
}

export function registerProductRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: ProductRouteDeps,
): void {
  const { clock, registry } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): DealCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: req.id,
    },
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
  });

  app.get('/v1/products', { schema: { response: { 200: productListSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      if (!(await p.access.grants()).hasAny('deals.view')) throw new ProblemError('forbidden');
      return { data: (await listProducts(p.tx)).map(present) };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post<{ Body: { name: string; sku?: string | null; price_minor: number; currency: string } }>(
    '/v1/products',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'price_minor', 'currency'],
          properties: {
            name: NAME,
            sku: { type: ['string', 'null'], minLength: 1, maxLength: MAX_PRODUCT_SKU },
            price_minor: PRICE,
            currency: CURRENCY,
          },
        },
        response: { 201: productSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        // configuration is tenant-wide: the price list belongs to the tenant, not to one Location
        await p.access.require('deals.manage');
        const b = req.body;
        const rec = await createProduct(ctxOf(req, p), {
          name: b.name,
          ...(b.sku !== undefined ? { sku: b.sku } : {}),
          priceMinor: b.price_minor,
          currency: b.currency,
        });
        return { status: 201, body: present(rec) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; price_minor?: number; currency?: string; active?: boolean };
  }>(
    '/v1/products/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: { name: NAME, price_minor: PRICE, currency: CURRENCY, active: { type: 'boolean' } },
        },
        response: { 200: productSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require('deals.manage');
          // another tenant's product and an unknown id: the same 404, before the If-Match is looked at
          const cur = await getProduct(p.tx, req.params.id);
          if (!cur) throw new ProblemError('not_found');
          const expectedVersion = ifMatch(req);
          const b = req.body;
          const rec = await updateProduct(ctxOf(req, p), cur.id, {
            ...(b.name !== undefined ? { name: b.name } : {}),
            ...(b.price_minor !== undefined ? { priceMinor: b.price_minor } : {}),
            ...(b.currency !== undefined ? { currency: b.currency } : {}),
            ...(b.active !== undefined ? { active: b.active } : {}),
            expectedVersion,
          });
          return { status: 200, body: present(rec) };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        reply.header('etag', `"${r.body.version}"`);
        return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
      }),
  );
}
