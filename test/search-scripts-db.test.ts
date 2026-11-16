// M8-02 (PADR-053 amendment): "Arabic letters count as word characters for pg_trgm and full-text" must be proven on the
// database itself, per supported script (Arabic for the UAE pack, Devanagari for the India pack). Runs as crm_app,
// which also proves the schema grant of migration 000037 (crm_app can call the pg_trgm functions). Synthetic words only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { findCandidates, viewerFor, writeSearchRow } from '../src/platform/search/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-16T09:00:00Z');
const viewer = viewerFor(
  new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' } }]),
  'contacts.view',
);

beforeAll(async () => {
  t = await createTestDb();
  tenant = await makeTenant(t.db, 'Scripts', 'AE');
});
afterAll(async () => t?.dispose());

const SCRIPTS = [
  { script: 'Arabic', first: 'سالم', family: 'الحداد' },
  { script: 'Devanagari', first: 'सुरेश', family: 'पटेल' },
] as const;

describe.each(SCRIPTS)('$script on the database', ({ first, family }) => {
  it('the letters are word characters for full-text: two words give two lexemes', async () => {
    const app = await t.raw('crm_app');
    const r = await app.query("select array_length(tsvector_to_array(to_tsvector('simple', $1)), 1) as n", [
      `${first} ${family}`,
    ]);
    expect(r.rows[0].n).toBe(2);
  });

  it('the letters are word characters for pg_trgm (crm_app may call it)', async () => {
    const app = await t.raw('crm_app');
    const r = await app.query(
      'select cardinality(public.show_trgm($1)) as n, public.word_similarity($1, $2) as same, public.word_similarity($1, $3) as other',
      [first, `${first} ${family}`, family],
    );
    expect(r.rows[0].n).toBeGreaterThan(2);
    expect(Number(r.rows[0].same)).toBe(1);
    expect(Number(r.rows[0].other)).toBeLessThan(0.6);
  });

  it('the search layer finds the word and a prefix of it, inside the script', async () => {
    const id = uuidv7();
    await t.db.withTenant(tenant.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: id,
        tier: 'normal',
        nameKeys: [`${first} ${family}`],
      }),
    );
    const find = (name: string) =>
      t.db.withTenant(tenant.tenantId, (tx) => findCandidates(tx, viewer, { entityType: 'contact', name }));
    expect((await find(first)).map((r) => r.recordId)).toContain(id);
    expect((await find(family)).map((r) => r.recordId)).toContain(id);
    expect((await find([...first].slice(0, 3).join(''))).map((r) => r.recordId)).toContain(id);
  });
});

describe('search stays within the script', () => {
  it('a Latin query never finds an Arabic-script name, and the reverse', async () => {
    const arabic = uuidv7();
    const latin = uuidv7();
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: arabic,
        tier: 'normal',
        nameKeys: ['محمد'],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: latin,
        tier: 'normal',
        nameKeys: ['Mohammed'],
      });
    });
    const find = (name: string) =>
      t.db.withTenant(tenant.tenantId, (tx) => findCandidates(tx, viewer, { entityType: 'contact', name }));
    const byLatin = (await find('mohammed')).map((r) => r.recordId);
    expect(byLatin).toContain(latin);
    expect(byLatin).not.toContain(arabic);
    const byArabic = (await find('محمد')).map((r) => r.recordId);
    expect(byArabic).toContain(arabic);
    expect(byArabic).not.toContain(latin);
  });
});
