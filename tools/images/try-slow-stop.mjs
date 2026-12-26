// A made-up slow work item for tools/images/try.sh (M15-B1), run inside the `app` image with its compiled queue. It is
// mounted read-only for the try and is never part of an image. Made-up business, made-up kind, the try database only.
//   TRY_PHASE=start   makes a business and one item that never ends by itself, starts a worker pool, and on SIGTERM
//                     stops it with TRY_GRACE_MS: the item is given back (prints try.given_back)
//   TRY_PHASE=finish  another pool takes the item (TRY_TENANT, TRY_ITEM) at once and finishes it (prints try.slow_finished)
import { systemClock } from '/app/dist/platform/clock/index.js';
import { loadConfig } from '/app/dist/platform/config/index.js';
import { Database } from '/app/dist/platform/db/index.js';
import { provisionTenant } from '/app/dist/platform/tenancy/index.js';
import { enqueue, WorkerPool, WorkRegistry } from '/app/dist/platform/work/index.js';

const KIND = 'try.slow_at_stop';
const say = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const db = new Database(loadConfig().db);
const registry = new WorkRegistry();
let runs = 0;
registry.register({
  name: KIND,
  pool: 'a',
  priority: 0,
  orderingKey: 'none',
  expiry: { kind: 'after', ms: 3_600_000 },
  pause: { maintenance: 'hold', suspended: 'hold' },
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 1000 },
  leaseMs: 600_000, // ten minutes: taken again sooner only because it was given back
  timeoutMs: 300_000,
  deadLetterOwner: 'platform_operations',
  handler: async (ctx) => {
    runs++;
    if (process.env.TRY_PHASE === 'start') {
      say('try.slow_running', { attempt: ctx.item.attempt });
      await new Promise(() => {}); // never ends by itself
    }
    await ctx.inTenant((tx) => ctx.completeIn(tx));
    return { status: 'done' };
  },
});

if (process.env.TRY_PHASE === 'start') {
  const name = `Try business ${Date.now()}`;
  const tenant = await provisionTenant(db, {
    name,
    countryCode: 'AE',
    locations: [{ name: `${name} main`, countryCode: 'AE', timeZone: 'Asia/Dubai', phoneCountry: 'AE' }],
    firstAdmin: { issuer: 'https://id.example.test', subject: `try-admin-${Date.now()}` },
  });
  const item = await db.withTenant(tenant.tenantId, (tx) =>
    enqueue(tx, registry, systemClock, { kind: KIND, correlationId: tenant.tenantId }),
  );
  say('try.slow_added', { tenant: tenant.tenantId, item });
  const pool = new WorkerPool(db, registry, systemClock, {
    pool: 'a',
    workerId: 'try-first',
    concurrency: 1,
    pollMs: 50,
  });
  process.once('SIGTERM', () => {
    pool
      .stop({ graceMs: Number(process.env.TRY_GRACE_MS ?? 3000) })
      .then((count) => {
        say('try.given_back', { count });
        return db.close();
      })
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  });
  pool.start();
} else {
  const tenant = process.env.TRY_TENANT ?? '';
  const item = process.env.TRY_ITEM ?? '';
  const pool = new WorkerPool(db, registry, systemClock, {
    pool: 'a',
    workerId: 'try-second',
    concurrency: 1,
  });
  const taken = await pool.runOnce();
  const row = await db.withTenant(tenant, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'attempt'])
      .where('id', '=', item)
      .executeTakeFirstOrThrow(),
  );
  const again = await pool.runOnce();
  say('try.slow_finished', {
    taken: taken.map((i) => ({ attempt: i.attempt, reclaimed: i.reclaimed })),
    state: row.state,
    attempt: row.attempt,
    runs,
    again: again.length,
  });
  await db.close();
}
