// M8-01 search benchmark (PADR-053: index choice and thresholds are set by measurement). NOT part of `npm test`:
//   node test/bench/search-bench.ts [contacts=100000] [runs=40] [--explain] [--route]
//
// `--route` adds the ROUTE-level numbers (M8-12 milestone review, medium M1). The numbers above time ONE
// findCandidates call, and that is not what a user waits for: POST /v1/search reads batches of candidates in a
// loop, re-checking each against its record, until the page is full, the candidates run out, 40 batches have been
// read or the 4 s page budget is spent. The corpus here has search rows and NO Contact records, so every candidate
// is discarded by the re-check - which is the worst case on purpose: it is the one case that reaches the batch cap
// and the budget, and the only one that says what the route costs when it does.
// Builds a throwaway database from the migrated template (committed migrations + current.sql), writes a seeded
// synthetic corpus of Contact search rows for one tenant through the search layer, then times each query kind and
// prints p50 and p95 in milliseconds. Every name and phone is invented (seeded generator); nothing is logged but the
// query KIND and the timings.
import { performance } from 'node:perf_hooks';
import { registerContactPermissions, registerContactSearchRoutes } from '../../src/modules/contact/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import { findCandidates, type Query, viewerFor, writeSearchRow } from '../../src/platform/search/index.ts';
import { makeSession, startApi, withSession } from '../support/api.ts';
import { createTestDb, makeTenant } from '../support/db.ts';
import setup from '../support/global-setup.ts';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const N = Number(args[0] ?? 100_000);
const RUNS = Number(args[1] ?? 40);
const EXPLAIN = process.argv.includes('--explain');
const ROUTE = process.argv.includes('--route');
const KEEP = process.argv.includes('--keep'); // keep the database for EXPLAIN experiments; prints its name

// A tiny deterministic generator (mulberry32): the same seed gives the same corpus on every machine.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261116);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;

const ARABIC_LATIN = [
  'Mohammed',
  'Muhammad',
  'Ahmed',
  'Omar',
  'Yousef',
  'Fatima',
  'Aisha',
  'Khalid',
  'Layla',
  'Maryam',
  'Hassan',
  'Ibrahim',
  'Abdul Rahman',
  'Abdulrahman',
  'Tariq',
  'Nasser',
  'Rashid',
  'Faisal',
];
const ARABIC_FAMILY = [
  'Al Noor',
  'Al Mansoori',
  'Haddad',
  'Khoury',
  'Al Zaabi',
  'Saleh',
  'Al Suwaidi',
  'Nasr',
  'Bin Hamad',
];
const INDIAN = [
  'Suresh',
  'Rajesh',
  'Krishna',
  'Lakshmi',
  'Priya',
  'Ramesh',
  'Venkatesh',
  'Anand',
  'Srinivas',
  'Deepa',
  'Kavya',
  'Arjun',
  'Meera',
  'Rohan',
];
const INDIAN_FAMILY = [
  'Patel',
  'Iyer',
  'Nair',
  'Reddy',
  'Sharma',
  'Menon',
  'Rao',
  'Gupta',
  'Pillai',
  'Subramanian',
];
const WESTERN = ['Anna', 'James', 'Sofia', 'Lucas', 'Emma', 'Noah', 'Olivia', 'Liam'];
const WESTERN_FAMILY = ['Smith', 'Novak', 'Garcia', 'Rossi', 'Muller', 'Brown'];
const ARABIC_SCRIPT = ['محمد', 'أحمد', 'فاطمة', 'عمر', 'يوسف', 'خالد', 'ليلى'];
const ARABIC_SCRIPT_FAMILY = ['الحداد', 'المنصوري', 'الزعابي', 'صالح'];
const DEVANAGARI = ['सुरेश', 'राजेश', 'कृष्ण', 'लक्ष्मी', 'प्रिया', 'आनंद'];
const DEVANAGARI_FAMILY = ['पटेल', 'शर्मा', 'गुप्ता', 'राव'];

function syntheticName(): string {
  const r = rand();
  if (r < 0.4) return `${pick(ARABIC_LATIN)} ${pick(ARABIC_FAMILY)}`;
  if (r < 0.75) return `${pick(INDIAN)} ${pick(INDIAN_FAMILY)}`;
  if (r < 0.88) return `${pick(WESTERN)} ${pick(WESTERN_FAMILY)}`;
  if (r < 0.95) return `${pick(ARABIC_SCRIPT)} ${pick(ARABIC_SCRIPT_FAMILY)}`;
  return `${pick(DEVANAGARI)} ${pick(DEVANAGARI_FAMILY)}`;
}
const syntheticPhone = () =>
  rand() < 0.5
    ? `+97150${String(Math.floor(rand() * 1e7)).padStart(7, '0')}`
    : `+9198${String(Math.floor(rand() * 1e8)).padStart(8, '0')}`;

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] as number;
};

async function main() {
  await setup();
  const t = await createTestDb({ appPoolSize: 4 });
  try {
    const tenant = await makeTenant(t.db, 'Search bench', 'AE');
    // a second tenant of the same size shares the table: the timings must not depend on rows the tenant cannot see
    const other = await makeTenant(t.db, 'Search bench other', 'IN');
    const clock = new TestClock('2026-11-16T09:00:00Z');
    const locations = [uuidv7(), uuidv7(), uuidv7()];
    const phones: string[] = [];
    const refs: string[] = [];
    const t0 = performance.now();
    for (const tid of [other.tenantId, tenant.tenantId]) {
      for (let i = 0; i < N; i += 1000) {
        await t.db.withTenant(tid, async (tx) => {
          for (let j = i; j < Math.min(N, i + 1000); j++) {
            const phone = syntheticPhone();
            const ref = `C${j % 3}:${100000 + j}`;
            if (tid === tenant.tenantId && j % 997 === 0) phones.push(phone);
            if (tid === tenant.tenantId && j % 991 === 0) refs.push(ref);
            await writeSearchRow(tx, clock, {
              entityType: 'contact',
              recordId: uuidv7(),
              tier: 'normal',
              nameKeys: [syntheticName()],
              phone,
              externalRefs: [ref],
              locationIds: [pick(locations)],
            });
          }
        });
      }
    }
    // statistics as the superuser: crm_app does not own the table, so its ANALYZE would be skipped
    const root = await t.raw('postgres');
    await root.query('analyze platform.search_entry');
    console.log(
      JSON.stringify({
        corpus_per_tenant: N,
        tenants: 2,
        seconds: Math.round((performance.now() - t0) / 1000),
      }),
    );

    const viewer = viewerFor(
      new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' } }]),
      'contacts.view',
    );
    const scoped = viewerFor(
      new Grants([
        { permission: 'contacts.view', scope: { type: 'location', locationId: locations[0] as string } },
      ]),
      'contacts.view',
    );
    const kinds: { kind: string; q: () => Query; v?: typeof viewer }[] = [
      { kind: 'name_common_token', q: () => ({ name: 'mohammed' }) },
      { kind: 'name_two_tokens', q: () => ({ name: `${pick(INDIAN)} ${pick(INDIAN_FAMILY)}` }) },
      { kind: 'name_two_tokens_scoped', q: () => ({ name: `${pick(ARABIC_LATIN)} al` }), v: scoped },
      { kind: 'name_prefix_short', q: () => ({ name: 'ka' }) },
      { kind: 'name_rare_prefix', q: () => ({ name: 'subram' }) },
      { kind: 'name_typo', q: () => ({ name: 'venkatsh' }) },
      { kind: 'name_arabic_script', q: () => ({ name: pick(ARABIC_SCRIPT) }) },
      { kind: 'name_devanagari', q: () => ({ name: pick(DEVANAGARI) }) },
      { kind: 'phone_suffix_7', q: () => ({ phoneSuffix: pick(phones).slice(-7) }) },
      { kind: 'phone_full_e164', q: () => ({ rawPhone: pick(phones), phoneCountry: 'AE' }) },
      { kind: 'external_ref', q: () => ({ externalRef: pick(refs) }) },
    ];
    for (const k of kinds) {
      const times: number[] = [];
      let hits = 0;
      for (let r = 0; r < RUNS; r++) {
        const q = { entityType: 'contact', ...k.q() };
        const s = performance.now();
        const rows = await t.db.withTenant(tenant.tenantId, (tx) => findCandidates(tx, k.v ?? viewer, q));
        times.push(performance.now() - s);
        hits += rows.length;
      }
      console.log(
        JSON.stringify({
          kind: k.kind,
          p50: Math.round(pct(times, 50)),
          p95: Math.round(pct(times, 95)),
          avg_hits: Math.round(hits / RUNS),
        }),
      );
    }
    if (ROUTE) await routeTimings(t, tenant, clock);
    if (EXPLAIN) {
      const plan = await t.db.withTenant(tenant.tenantId, (tx) =>
        tx.db.executeQuery(
          sql`explain (analyze, buffers, costs off) select record_id from platform.search_entry
              where held = false and exists (select 1 from unnest(name_keys) k where k like 'mohammed%') limit 50`.compile(
            tx.db,
          ),
        ),
      );
      for (const row of plan.rows as { 'QUERY PLAN': string }[]) console.log(row['QUERY PLAN']);
    }
  } finally {
    if (KEEP) console.log(JSON.stringify({ kept: t.name, tenant: 'Search bench' }));
    else await t.dispose();
  }
}

/**
 * The route's own p95 (M8-12 review, medium M1). Times POST /v1/search end to end: the session check, the
 * permission read, the candidate loop with its re-checks, and the answer. Reported with the number of batches the
 * page read, because that is the number the budget and the 40-batch cap act on; a page that stops early answers
 * with a null cursor and is counted as capped in the telemetry.
 */
async function routeTimings(
  t: Awaited<ReturnType<typeof createTestDb>>,
  tenant: Awaited<ReturnType<typeof makeTenant>>,
  clock: TestClock,
): Promise<void> {
  const permissions = registerContactPermissions(platformPermissions());
  const api = await startApi(t.db, clock, {
    permissions,
    configure: (server) => {
      registerContactSearchRoutes(server.app, server.pipeline, { clock, permissions });
    },
  });
  try {
    const cookie = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), [
      'locations.view',
      'contacts.view',
      'contacts.manage',
    ]);
    const bodies: { kind: string; body: Record<string, unknown> }[] = [
      { kind: 'route_name_common_token', body: { entity_type: 'contact', name: 'mohammed' } },
      { kind: 'route_name_prefix_short', body: { entity_type: 'contact', name: 'ka' } },
      { kind: 'route_name_typo', body: { entity_type: 'contact', name: 'venkatsh' } },
    ];
    for (const b of bodies) {
      const times: number[] = [];
      let nulls = 0;
      for (let r = 0; r < RUNS; r++) {
        const s = performance.now();
        const res = await fetch(`${api.base}/v1/search`, {
          method: 'POST',
          ...withSession(cookie, { 'content-type': 'application/json' }),
          body: JSON.stringify(b.body),
        });
        const json = (await res.json()) as { next_cursor: string | null };
        times.push(performance.now() - s);
        if (res.status !== 200) throw new Error(`${b.kind}: ${res.status}`);
        if (json.next_cursor === null) nulls++;
      }
      console.log(
        JSON.stringify({
          kind: b.kind,
          p50: Math.round(pct(times, 50)),
          p95: Math.round(pct(times, 95)),
          max: Math.round(Math.max(...times)),
          // a null cursor here means the page ENDED: either the candidates ran out or the budget did
          ended: nulls,
          runs: RUNS,
          note: 'every candidate is discarded by the re-check: the worst case',
        }),
      );
    }
  } finally {
    await api.stop();
  }
}

await main();
