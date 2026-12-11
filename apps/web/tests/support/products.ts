// A stateful mock of the Product catalogue API (M9-11) for the M9-12 screen spec. Synthetic products only. It behaves
// like the real routes: GET lists every product, POST creates (a SKU already used is a 400 field error `sku/duplicate`),
// PATCH needs `If-Match` equal to the product's version as a strong ETag (412 otherwise), bumps the version and never
// touches the SKU.
import { byMethod, recordWrites, type Sent } from '../fixtures';
import { fieldProblem } from './forms';
import { type Answer, json, refuse } from './synthetic';

export const PAGE = '/settings/customisation/products';
export const KEY = '/v1/products';

export interface ProductRow {
  id: string;
  name: string;
  sku: string | null;
  price_minor: number;
  currency: string;
  active: boolean;
  version: number;
}

export const productId = (n: number): string => `01900000-0000-7000-8000-d1${String(n).padStart(10, '0')}`;
export const product = (n: number, over: Partial<ProductRow> = {}): ProductRow => ({
  id: productId(n),
  name: `Sample product ${n}`,
  sku: `SKU-${String(n).padStart(3, '0')}`,
  price_minor: 250000,
  currency: 'AED',
  active: true,
  version: 1,
  ...over,
});

export interface ProductWorld {
  products: ProductRow[];
  /** the collection route (GET list, POST create) and the item route (PATCH), for mockApi */
  collection: Answer & { sent: Sent[] };
  item: Answer & { sent: Sent[] };
  routes: Record<string, Answer>;
}

export function productWorld(initial: ProductRow[] = []): ProductWorld {
  const products = initial.map((p) => ({ ...p }));
  let next = 100;
  const collection = recordWrites(
    byMethod({
      GET: (route) => json({ data: products })(route),
      POST: async (route) => {
        const body = route.request().postDataJSON() as Partial<ProductRow>;
        if (body.sku && products.some((p) => p.sku === body.sku))
          return fieldProblem(400, [{ field: 'sku', code: 'duplicate' }])(route);
        const made = product(next++, {
          name: body.name ?? '',
          sku: body.sku ?? null,
          price_minor: body.price_minor ?? 0,
          currency: body.currency ?? 'AED',
        });
        products.push(made);
        return json(made, 201)(route);
      },
    }),
  );
  const item = recordWrites(
    byMethod({
      PATCH: async (route) => {
        const url = new URL(route.request().url());
        const found = products.find((p) => url.pathname.endsWith(`/${p.id}`));
        if (!found) return refuse(404, 'not_found', 'Not found')(route);
        if (route.request().headers()['if-match'] !== `"${found.version}"`)
          return refuse(412, 'precondition_failed', 'The product changed')(route);
        const body = route.request().postDataJSON() as Partial<ProductRow>;
        if (body.name !== undefined) found.name = body.name;
        if (body.price_minor !== undefined) found.price_minor = body.price_minor;
        if (body.currency !== undefined) found.currency = body.currency;
        if (body.active !== undefined) found.active = body.active;
        found.version += 1;
        return json(found)(route);
      },
    }),
  );
  return { products, collection, item, routes: { [KEY]: collection, [`${KEY}/:id`]: item } };
}
