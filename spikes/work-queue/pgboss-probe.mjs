// Spike: pg-boss 12 against the same PADR-049 properties as own-dispatcher.mjs.
// Usage: PGHOST=/tmp PGPORT=54318 node pgboss-probe.mjs
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { randomUUID } from 'node:crypto';

const conn = { host: process.env.PGHOST ?? '/tmp', port: Number(process.env.PGPORT ?? 54318), database: 'spike_pgboss', user: 'postgres' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail}`); };

const admin = new pg.Pool({ ...conn, max: 4 });
await admin.query('drop schema if exists pgboss cascade');
const boss = new PgBoss({ ...conn, max: 12 });
boss.on('error', (e) => console.error('pg-boss error', e.message));
await boss.start();

// P1 isolation model: what the runtime role must be able to touch
{
  const { rows } = await admin.query(`
    select table_name, string_agg(column_name, ',' order by ordinal_position) cols
      from information_schema.columns where table_schema = 'pgboss' and table_name in ('job','queue')
     group by table_name`);
  const job = rows.find((r) => r.table_name === 'job')?.cols ?? '';
  const rls = (await admin.query(`select relname, relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
                                   where nspname = 'pgboss' and relkind in ('r','p') and relrowsecurity`)).rowCount;
  record('P1 isolation: job table has a tenant column under RLS', /tenant/.test(job) && rls > 0,
    `job columns: ${job}; tables with RLS: ${rls}. One runtime role reads and settles every tenant's jobs.`);
}

// P2 fairness with groupConcurrency
{
  const q = 'pool_a_fair';
  await boss.createQueue(q, { policy: 'standard', retryLimit: 0 });
  const A = randomUUID(), B = randomUUID();
  for (let i = 0; i < 10; i++) await boss.insert(q, Array.from({ length: 1000 }, () => ({ data: { t: A }, group: { id: A } })));
  for (let c = 0; c < 100; c++) { const C = randomUUID(); await boss.insert(q, Array.from({ length: 10 }, () => ({ data: { t: C }, group: { id: C } }))); }
  await admin.query('analyze');
  const t0 = performance.now(); let n = 0;
  for (let i = 0; i < 20; i++) { const jobs = await boss.fetch(q, { batchSize: 8, groupConcurrency: 4 }); n += jobs.length; for (const j of jobs) await boss.complete(q, j); }
  const perFetch = (performance.now() - t0) / 20;
  const bEnq = Date.now(); let bWait = null;
  await boss.send(q, { t: B }, { group: { id: B } });
  await boss.work(q, { localConcurrency: 4, groupConcurrency: 4, batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    if (job.data.t === B && bWait === null) bWait = Date.now() - bEnq;
    await sleep(20);
  });
  for (let i = 0; i < 200 && bWait === null; i++) await sleep(25);
  await boss.offWork(q);
  record('P2 fairness: same-priority job from group B behind 10,000 of group A', bWait !== null && bWait < 1000,
    `B fetched after ${bWait ?? '>5000'} ms; fetch with backlog ${perFetch.toFixed(1)} ms (${n} fetched in probe)`);
}

// P2b control: only two tenants (no other backlog) — caps alone are enough here
{
  const q = 'pool_a_two';
  await boss.createQueue(q, { policy: 'standard', retryLimit: 0 });
  const A = randomUUID(), B = randomUUID();
  for (let i = 0; i < 10; i++) await boss.insert(q, Array.from({ length: 1000 }, () => ({ data: { t: A }, group: { id: A } })));
  const bEnq = Date.now(); let bWait = null;
  await boss.send(q, { t: B }, { group: { id: B } });
  await boss.work(q, { localConcurrency: 4, groupConcurrency: 2, batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    if (job.data.t === B && bWait === null) bWait = Date.now() - bEnq;
    await sleep(20);
  });
  for (let i = 0; i < 200 && bWait === null; i++) await sleep(25);
  await boss.offWork(q);
  record('P2b control: two tenants only, A capped at 2 of 4 workers', bWait !== null && bWait < 1000,
    `B fetched after ${bWait ?? '>5000'} ms — caps protect B only while free workers exist; with many tenants order is FIFO (P2)`);
}

// P3 fencing by attempt
{
  const q = 'pool_a_fence';
  await boss.createQueue(q, { retryLimit: 3, retryDelay: 0 });
  await boss.send(q, { x: 1 });
  const [first] = await boss.fetch(q);
  await boss.fail(q, first.id);                           // the claim lapses: the job goes back for retry
  await sleep(1100);
  const [second] = await boss.fetch(q);
  const stale = await boss.complete(q, { id: first.id, retryCount: first.retryCount });
  const fresh = await boss.complete(q, { id: second.id, retryCount: second.retryCount });
  record('P3 fencing: stale attempt cannot settle the next attempt', stale.affected === 0 && fresh.affected === 1,
    `retryCount ${first.retryCount}→${second?.retryCount}; stale affected=${stale.affected}, fresh affected=${fresh.affected}`);
}

// P4 pause one tenant: fetch ignoring its group
{
  const q = 'pool_b_pause';
  await boss.createQueue(q);
  const P = randomUUID(), O = randomUUID();
  await boss.send(q, { t: P }, { group: { id: P } });
  await boss.send(q, { t: O }, { group: { id: O } });
  const got = await boss.fetch(q, { batchSize: 5, ignoreGroups: [P] });
  record('P4 pause: a paused tenant can be skipped at fetch', got.length === 1 && got[0].data.t === O,
    `fetched ${got.length} job(s), paused group skipped=${got.every((j) => j.data.t !== P)}; per-kind "runs while paused" needs one queue per kind`);
}

// P5 enqueue inside the caller's transaction (rollback leaves no job)
{
  const q = 'pool_a_tx';
  await boss.createQueue(q);
  const c = await admin.connect();
  try {
    await c.query('begin');
    await boss.send(q, { x: 1 }, { db: { executeSql: (text, values) => c.query(text, values) } });
    await c.query('rollback');
  } finally { c.release(); }
  const left = (await admin.query(`select count(*)::int n from pgboss.job where name = $1`, [q])).rows[0].n;
  record('P5 transactional enqueue: rolled-back send leaves nothing', left === 0, `jobs after rollback=${left}`);
}

await boss.stop({ graceful: false, wait: true });
await admin.end();
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
