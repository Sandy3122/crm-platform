// M8-03 (PADR-053): ranked name search. Exact keys rank first, then prefixes, then similar spellings (typos); the
// typo threshold is checked against misspellings that must be found and different names that must not; the cursor
// (rank, id) pages through both stages without a skip or a repeat. Synthetic names only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import {
  type Candidate,
  findCandidates,
  type Query,
  TYPO_THRESHOLD,
  type Viewer,
  viewerFor,
  writeSearchRow,
} from '../src/platform/search/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-16T09:00:00Z');
const all: Viewer = viewerFor(
  new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' } }]),
  'contacts.view',
);

const ids = new Map<string, string>();
async function put(tenantId: string, label: string, name: string) {
  const id = uuidv7();
  ids.set(label, id);
  await t.db.withTenant(tenantId, (tx) =>
    writeSearchRow(tx, clock, { entityType: 'contact', recordId: id, tier: 'normal', nameKeys: [name] }),
  );
  return id;
}
const find = (q: Query, tenantId = A.tenantId) =>
  t.db.withTenant(tenantId, (tx) => findCandidates(tx, all, { entityType: 'contact', ...q }));
const labelsOf = (rows: Candidate[]) => {
  const byId = new Map([...ids].map(([k, v]) => [v, k]));
  return rows.map((r) => byId.get(r.recordId));
};

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Ranking A', 'AE');
  B = await makeTenant(t.db, 'Ranking B', 'IN');
  await put(A.tenantId, 'exact', 'Venkatesh Iyer');
  await put(A.tenantId, 'prefix', 'Venkateshwara Rao');
  await put(A.tenantId, 'other', 'Suresh Menon');
  await put(A.tenantId, 'ramesh', 'Ramesh Pillai');
  await put(A.tenantId, 'kavya', 'Kavya Nair');
  // the same spelling in another tenant never appears, whichever stage would find it
  await put(B.tenantId, 'b-exact', 'Venkatesh Iyer');
});
afterAll(async () => t?.dispose());

describe('rank order', () => {
  it('an exact key ranks above a prefix of a longer name', async () => {
    const rows = await find({ name: 'venkatesh' });
    expect(labelsOf(rows)).toEqual(['exact', 'prefix']);
    expect((rows[0] as Candidate).score).toBeGreaterThan((rows[1] as Candidate).score);
  });

  it('a misspelling is found only when nothing matches as written, and ranks below every prefix', async () => {
    const rows = await find({ name: 'venkatsh' });
    expect(labelsOf(rows)).toEqual(['exact', 'prefix']);
    for (const r of rows) expect(r.score).toBeLessThan(2); // stage 2: below one prefix word
  });

  it('two words: both must match, a misspelt word still pairs with an exact one', async () => {
    expect(labelsOf(await find({ name: 'venkatesh iyer' }))).toEqual(['exact']);
    expect(labelsOf(await find({ name: 'venkatesh iyar' }))).toEqual([]); // "iyar" is 4 letters: no typo search
    expect(labelsOf(await find({ name: 'venkatsh iyer' }))).toEqual(['exact']);
  });

  it('another tenant never contributes a result or a rank', async () => {
    const rows = await find({ name: 'venkatsh' });
    expect(rows.map((r) => r.recordId)).not.toContain(ids.get('b-exact'));
    expect(labelsOf(await find({ name: 'venkatsh' }, B.tenantId))).toEqual(['b-exact']);
  });
});

// The threshold, checked rather than assumed (PADR-053: set by measurement). Each pair: the stored name, the query.
const MUST_FIND: [string, string][] = [
  ['Venkatesh', 'venkatsh'], // a letter missing
  ['Venkatesh', 'venkateesh'], // a letter extra
  ['Subramanian', 'subramaniyan'], // a letter changed and one added
  ['Lakshmanan', 'lakshmana'], // the end missing (also a prefix)
  ['Ganapathy', 'ganapathi'], // the last letter changed
  ['Krishnamurthy', 'krishnamurty'],
  ['Mohammed', 'mohamad'], // also a variant; found either way
];
// Known misses at 0.6, kept visible: one vowel more or less in a short word scores 0.50-0.55, the same as different
// names that must not match (ashok/asha 0.50, stalehold/stale 0.50). Lowering the threshold would show strangers.
const KNOWN_MISSES: [string, string][] = [
  ['Fatima', 'fatma'],
  ['Rasheida', 'rashida'],
  ['Prianka', 'priyanka'],
];
const MUST_NOT_FIND: [string, string][] = [
  ['Suresh', 'ramesh'],
  ['Rajesh', 'ramesh'],
  ['Kavya', 'kavitha'],
  ['Pillai', 'pallavi'],
  ['Menon', 'mohan'],
  ['Rajesh', 'rakesh'], // the closest different names measured (0.40)
  ['Ramesh', 'mahesh'],
  ['Ramesh', 'naresh'],
  ['Asha', 'ashok'], // 0.50: why the threshold is not lower
  ['Stale', 'stalehold'],
];

describe(`the typo threshold (${TYPO_THRESHOLD})`, () => {
  let C: Awaited<ReturnType<typeof makeTenant>>;
  beforeAll(async () => {
    C = await makeTenant(t.db, 'Ranking C', 'IN');
  });

  it.each(MUST_FIND)('stored %s is found by %s', async (stored, query) => {
    const id = await put(C.tenantId, `find-${query}`, stored);
    const rows = await find({ name: query }, C.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(id);
  });

  it.each(KNOWN_MISSES)('known miss: stored %s is not found by %s', async (stored, query) => {
    const tenant = await makeTenant(t.db, `Ranking miss ${query} ${stored}`, 'IN');
    await put(tenant.tenantId, `miss-${query}-${stored}`, stored);
    expect(await find({ name: query }, tenant.tenantId)).toEqual([]);
  });

  it.each(MUST_NOT_FIND)('stored %s is not found by %s', async (stored, query) => {
    const tenant = await makeTenant(t.db, `Ranking not ${query} ${stored}`, 'IN');
    await put(tenant.tenantId, `not-${query}-${stored}`, stored);
    expect(await find({ name: query }, tenant.tenantId)).toEqual([]);
  });
});

describe('paging through both stages', () => {
  it('pages of 7 return every match once, in non-increasing rank', async () => {
    const P = await makeTenant(t.db, 'Ranking paging', 'AE');
    const expected = new Set<string>();
    for (let i = 0; i < 6; i++) expected.add(await put(P.tenantId, `p-exact-${i}`, 'Venkatesh Khan'));
    for (let i = 0; i < 6; i++) expected.add(await put(P.tenantId, `p-prefix-${i}`, 'Venkateshwara Bello'));
    for (let i = 0; i < 6; i++) expected.add(await put(P.tenantId, `p-typo-${i}`, 'Venkateesh Omar'));
    await put(P.tenantId, 'p-none', 'Kavya Nair');

    const seen: Candidate[] = [];
    let after: Query['after'];
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const rows = await find({ name: 'venkatesh', limit: 7, ...(after ? { after } : {}) }, P.tenantId);
      seen.push(...rows);
      if (rows.length < 7) break;
      const last = rows.at(-1) as Candidate;
      after = { entityType: last.entityType, recordId: last.recordId, score: last.score };
    }
    const seenIds = seen.map((r) => r.recordId);
    expect(new Set(seenIds).size).toBe(seenIds.length); // no repeats
    // exact and prefix always; the "Venkateesh" spellings come from the typo stage
    for (const id of expected) expect(seenIds).toContain(id);
    for (let i = 1; i < seen.length; i++) {
      expect((seen[i] as Candidate).score).toBeLessThanOrEqual((seen[i - 1] as Candidate).score);
    }
    expect(seen.length).toBe(18);
  });
});

describe('independent review fixes (H2, M4)', () => {
  it('H2: a three-word query pages through both stages without a repeat, a skip or a rising rank', async () => {
    const P = await makeTenant(t.db, 'Ranking three words', 'IN');
    const expected = new Set<string>();
    for (let i = 0; i < 3; i++)
      expected.add(await put(P.tenantId, `tw-exact-${i}`, 'Anand Venkat Subramanian'));
    for (let i = 0; i < 3; i++)
      expected.add(await put(P.tenantId, `tw-typo-${i}`, 'Anand Venkat Subramaniyam'));
    const seen: Candidate[] = [];
    let after: Query['after'];
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const rows = await find(
        { name: 'anand venkat subramanian', limit: 2, ...(after ? { after } : {}) },
        P.tenantId,
      );
      seen.push(...rows);
      if (rows.length < 2) break;
      const last = rows.at(-1) as Candidate;
      after = { entityType: last.entityType, recordId: last.recordId, score: last.score };
    }
    const seenIds = seen.map((r) => r.recordId);
    expect(new Set(seenIds).size).toBe(seenIds.length);
    for (const id of expected) expect(seenIds).toContain(id);
    for (let i = 1; i < seen.length; i++) {
      expect((seen[i] as Candidate).score).toBeLessThanOrEqual((seen[i - 1] as Candidate).score);
    }
  });

  it.each([
    ['Khalid Haddad', 'khalida'],
    ['Samir Nasr', 'samira'],
    ['Rashid Saleh', 'rashida'],
    ['Sultan Omar', 'sultana'],
  ])(
    'M4: stored %s is never a typo match for %s (a different person, not a misspelling)',
    async (stored, query) => {
      const tenant = await makeTenant(t.db, `Ranking shorter ${query}`, 'AE');
      await put(tenant.tenantId, `short-${query}`, stored);
      expect(await find({ name: query }, tenant.tenantId)).toEqual([]);
    },
  );
});
