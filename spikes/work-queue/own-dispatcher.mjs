// Spike: own dispatcher prototype against the PADR-049 rules on PostgreSQL 18.
// Usage: PGHOST=/tmp PGPORT=54318 node own-dispatcher.mjs
// Not product code. The M0 dispatcher is written from what this proves.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const base = { host: process.env.PGHOST ?? '/tmp', port: Number(process.env.PGPORT ?? 54318), database: 'spike_wq' };
const owner = new pg.Pool({ ...base, user: 'postgres', max: 4 });
const dispatcher = new pg.Pool({ ...base, user: 'spike_dispatcher', max: 12 });
const app = new pg.Pool({ ...base, user: 'spike_app', max: 12 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail}`); };

// ---- The claim statement (the thing under test) ---------------------------------------------
// Fairness: tenants with ready work are found by a loose index scan; each gets at most
// PER_TENANT items per round and never more than its in-flight cap; the round is then ordered
// by priority class. Ordering keys: only the oldest ready item of a key, and only if no item of
// that key is claimed (strict FIFO, one at a time). Paused tenants: only runs_when_paused kinds.
// Expired leases are reclaimed with attempt + 1 (fencing).
const CLAIM_SQL = `
with recursive tenants as (
  (select w.tenant_id from app.work_item w
     where w.pool = $1 and w.state = 'ready' order by w.tenant_id limit 1)
  union all
  select (select w.tenant_id from app.work_item w
            where w.pool = $1 and w.state = 'ready' and w.tenant_id > t.tenant_id
            order by w.tenant_id limit 1)
  from tenants t where t.tenant_id is not null
),
eligible as (
  select t.tenant_id,
         coalesce(r.paused, false) as paused,
         greatest($4::int - (select count(*) from app.work_item c
                              where c.pool = $1 and c.tenant_id = t.tenant_id
                                and c.state = 'claimed' and c.lease_until > now()), 0) as room,
         (select max(c.claimed_at) from app.work_item c
           where c.pool = $1 and c.tenant_id = t.tenant_id) as last_served
  from tenants t left join app.tenant_runtime r on r.tenant_id = t.tenant_id
  where t.tenant_id is not null
),
picked as (
  select c.id, c.priority, e.last_served, c.not_before
  from eligible e
  cross join lateral (
    select w.id, w.priority, w.not_before
    from app.work_item w
    where w.pool = $1 and w.tenant_id = e.tenant_id and w.state = 'ready'
      and w.not_before <= now()
      and (not e.paused or w.runs_when_paused)
      and (w.ordering_key is null or (
             not exists (select 1 from app.work_item k
                          where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                            and k.state = 'claimed')
         and not exists (select 1 from app.work_item k
                          where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                            and k.state = 'ready' and k.id < w.id)))
    order by w.priority, w.not_before, w.id
    limit least($3::int, e.room)
  ) c
  union all
  -- expired leases: reclaim (the previous worker is presumed dead; fencing protects the record)
  select x.id, x.priority, null::timestamptz, x.not_before from app.work_item x
  where x.pool = $1 and x.state = 'claimed' and x.lease_until < now()
),
-- priority class first, then the tenant served least recently, then item age
chosen as (select id from picked order by priority, last_served nulls first, not_before, id limit $2),
locked as (
  select w.id from app.work_item w join chosen using (id)
  -- re-checked on the newest row version when the lock is taken (READ COMMITTED): it must
  -- repeat the whole eligibility rule, or a concurrent dispatcher re-claims a live claim
  where (w.state = 'ready' and w.not_before <= now())
     or (w.state = 'claimed' and w.lease_until < now())
  for update of w skip locked
)
update app.work_item w
   set state = 'claimed', attempt = w.attempt + 1, claimed_by = $5,
       claimed_at = now(), lease_until = now() + make_interval(secs => $6)
  from locked where w.id = locked.id
returning w.id, w.tenant_id, w.kind, w.priority, w.ordering_key, w.attempt, w.drop_after`;

async function claim(pool, { batch = 8, perTenant = 2, inflightCap = 4, worker = 'w', leaseSecs = 30 } = {}) {
  for (let tries = 0; tries < 5; tries++) {
    try {
      const { rows } = await dispatcher.query(CLAIM_SQL, [pool, batch, perTenant, inflightCap, worker, leaseSecs]);
      return rows;
    } catch (e) {
      if (e.code === '23505') { continue; }   // two dispatchers raced on one ordering key: retry the round
      throw e;
    }
  }
  return [];
}

// Completion runs as the app role inside the item's tenant transaction, fenced by attempt.
async function complete(item, state = 'done') {
  const c = await app.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [item.tenant_id]);
    const r = await c.query(
      `update app.work_item set state = $3, lease_until = null
        where id = $1 and attempt = $2 and state = 'claimed'`, [item.id, item.attempt, state]);
    await c.query('commit');
    return r.rowCount;
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

async function enqueue(tenantId, items) {
  const c = await app.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    // tenant_id defaults from the context: code never sets it
    await c.query(
      `insert into app.work_item (kind, pool, priority, ordering_key, runs_when_paused, not_before, drop_after)
       select x.kind, x.pool, x.priority, x.ordering_key, x.runs_when_paused, coalesce(x.not_before, now()), x.drop_after
         from jsonb_to_recordset($1::jsonb) as x(kind text, pool text, priority smallint, ordering_key text,
              runs_when_paused boolean, not_before timestamptz, drop_after timestamptz)`,
      [JSON.stringify(items.map((i) => ({ runs_when_paused: false, ...i })))]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

async function reset() {
  await owner.query(readFileSync(new URL('./own-schema.sql', import.meta.url), 'utf8'));
}

// ---- T1 fairness ---------------------------------------------------------------------------------
async function testFairness() {
  await reset();
  const A = randomUUID(), B = randomUUID(), Cs = Array.from({ length: 100 }, () => randomUUID());
  for (let i = 0; i < 10; i++) await enqueue(A, Array.from({ length: 1000 }, () => ({ kind: 'send', pool: 'a', priority: 2 })));
  for (const t of Cs) await enqueue(t, Array.from({ length: 10 }, () => ({ kind: 'send', pool: 'a', priority: 2 })));
  await owner.query('analyze app.work_item');

  // claim-round latency with the backlog in place
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) { const rows = await claim('a', { worker: 'probe' }); for (const r of rows) await complete(r); }
  const perRound = (performance.now() - t0) / 20;

  // B enqueues one item of the same class behind A's 9,9xx backlog; 4 workers, 20 ms per item
  let bWaitMs = null; const bEnq = Date.now(); let stop = false;
  await enqueue(B, [{ kind: 'send', pool: 'a', priority: 2 }]);
  const workers = Array.from({ length: 4 }, (_, n) => (async () => {
    while (!stop) {
      const rows = await claim('a', { worker: `w${n}`, batch: 4 });
      if (!rows.length) { await sleep(5); continue; }
      for (const r of rows) {
        if (r.tenant_id === B && bWaitMs === null) bWaitMs = Date.now() - bEnq;
        await sleep(20); await complete(r);
      }
    }
  })());
  for (let i = 0; i < 200 && bWaitMs === null; i++) await sleep(25);
  stop = true; await Promise.all(workers);
  record('T1 fairness: same-class item from tenant B behind 10,000 of tenant A', bWaitMs !== null && bWaitMs < 1000,
    `B claimed after ${bWaitMs} ms; claim round with backlog ${perRound.toFixed(1)} ms (101 tenants, 10,000+ due items)`);
  return perRound;
}

// ---- T2 ordering keys under concurrent dispatchers ----------------------------------------------------
async function testOrderingKeys() {
  await reset();
  const T = randomUUID();
  const items = [];
  for (let s = 0; s < 5; s++) for (let k = 0; k < 50; k++) items.push({ kind: `op${s}`, pool: 'a', priority: 1, ordering_key: `appt:${k}` });
  await enqueue(T, items);
  const active = new Set(); let overlaps = 0; const order = new Map(); let stop = false;
  const workers = Array.from({ length: 8 }, (_, n) => (async () => {
    while (!stop) {
      const rows = await claim('a', { worker: `w${n}`, batch: 4, perTenant: 4, inflightCap: 50 });
      if (!rows.length) { await sleep(2); continue; }
      await Promise.all(rows.map(async (r) => {
        if (active.has(r.ordering_key)) overlaps++;
        active.add(r.ordering_key);
        (order.get(r.ordering_key) ?? order.set(r.ordering_key, []).get(r.ordering_key)).push(r.kind);
        await sleep(3);
        active.delete(r.ordering_key);
        await complete(r);
      }));
    }
  })());
  for (let i = 0; i < 400; i++) {
    const { rows } = await owner.query(`select count(*)::int n from app.work_item where state <> 'done'`);
    if (rows[0].n === 0) break; await sleep(25);
  }
  stop = true; await Promise.all(workers);
  const fifo = [...order.values()].every((seq) => seq.join() === 'op0,op1,op2,op3,op4');
  const { rows } = await owner.query(`select count(*)::int n from app.work_item where state = 'done'`);
  record('T2 ordering key: never two claims of one key at once, FIFO per key (8 dispatchers)',
    overlaps === 0 && fifo && rows[0].n === 250, `overlaps=${overlaps}, fifo=${fifo}, done=${rows[0].n}/250`);
}

// ---- T3 fencing --------------------------------------------------------------------------------------
async function testFencing() {
  await reset();
  const T = randomUUID();
  await enqueue(T, [{ kind: 'external_write', pool: 'a', priority: 0, ordering_key: 'appt:1' }]);
  const [first] = await claim('a', { worker: 'slow', leaseSecs: 1 });
  await sleep(1200);                              // lease expires; worker 'slow' is still running
  const [second] = await claim('a', { worker: 'fast' });
  const staleRows = await complete(first);         // the slow worker tries to record its outcome
  const freshRows = await complete(second);
  record('T3 fencing: expired lease cannot record over the next worker',
    first.attempt === 1 && second?.attempt === 2 && staleRows === 0 && freshRows === 1,
    `attempts ${first.attempt}→${second?.attempt}; stale update rows=${staleRows}, fresh=${freshRows}`);
}

// ---- T4 pause ----------------------------------------------------------------------------------------
async function testPause() {
  await reset();
  const T = randomUUID();
  await owner.query('insert into app.tenant_runtime values ($1, true)', [T]);
  await enqueue(T, [
    { kind: 'send', pool: 'b', priority: 1 },
    { kind: 'feed_sequence', pool: 'b', priority: 1, runs_when_paused: true },
  ]);
  const whilePaused = await claim('b');
  await owner.query('update app.tenant_runtime set paused = false where tenant_id = $1', [T]);
  const afterResume = await claim('b');
  record('T4 pause: paused tenant holds its items except kinds that run while paused',
    whilePaused.length === 1 && whilePaused[0].kind === 'feed_sequence' && afterResume.length === 1 && afterResume[0].kind === 'send',
    `while paused: [${whilePaused.map((r) => r.kind)}]; after resume: [${afterResume.map((r) => r.kind)}]`);
}

// ---- T5 roles and RLS --------------------------------------------------------------------------------
async function testRoles() {
  await reset();
  const A = randomUUID(), B = randomUUID();
  await enqueue(A, [{ kind: 'send', pool: 'a', priority: 1 }]);
  await enqueue(B, [{ kind: 'send', pool: 'a', priority: 1 }]);
  const tryQ = async (pool, sql, params = []) => { try { await pool.query(sql, params); return 'allowed'; } catch (e) { return e.code; } };
  const dRef = await tryQ(dispatcher, 'select ref_id from app.work_item');
  const dUpd = await tryQ(dispatcher, `update app.work_item set ref_id = gen_random_uuid()`);
  const dIns = await tryQ(dispatcher, `insert into app.work_item (tenant_id, kind, pool, priority) values (gen_random_uuid(), 'x', 'a', 0)`);
  const noCtx = (await app.query('select count(*)::int n from app.work_item')).rows[0].n;
  const c = await app.connect();
  let crossWrite;
  try {
    await c.query('begin'); await c.query(`select set_config('app.tenant_id', $1, true)`, [A]);
    const seen = (await c.query('select count(*)::int n from app.work_item')).rows[0].n;
    crossWrite = await c.query(`insert into app.work_item (tenant_id, kind, pool, priority) values ($1, 'x', 'a', 0)`, [B])
      .then(() => 'allowed', (e) => e.code);
    await c.query('rollback');
    record('T5 roles: dispatcher sees no references and writes claim columns only; app sees one tenant',
      dRef === '42501' && dUpd === '42501' && dIns === '42501' && noCtx === 0 && seen === 1 && crossWrite === '42501',
      `dispatcher ref=${dRef} upd=${dUpd} ins=${dIns}; app no-context rows=${noCtx}; tenant A sees ${seen}; write for B=${crossWrite}`);
  } finally { c.release(); }
}

try {
  await testRoles();
  await testFencing();
  await testPause();
  await testOrderingKeys();
  await testFairness();
} finally {
  await Promise.all([owner.end(), dispatcher.end(), app.end()]);
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
}
