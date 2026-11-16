// M8-02 (PADR-053 amendment): "Arabic letters count as word characters for pg_trgm and full-text" must be proven on the
// database itself, per supported script (Arabic for the UAE pack, Devanagari for the India pack). Runs as crm_app,
// which also proves migration 000037's privileges (crm_app calls pg_trgm only through two platform wrappers). Synthetic words only.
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

  it('the letters are word characters for pg_trgm, through the platform wrappers crm_app may call', async () => {
    const app = await t.raw('crm_app');
    const r = await app.query(
      'select platform.word_similarity($1, $2) as same, platform.word_similarity($1, $3) as other, platform.word_similarity($4, $1) as part',
      [first, `${first} ${family}`, family, [...first].slice(0, 3).join('')],
    );
    expect(Number(r.rows[0].same)).toBe(1);
    expect(Number(r.rows[0].other)).toBeLessThan(0.6);
    expect(Number(r.rows[0].part)).toBeGreaterThan(0); // trigrams of these letters exist: they are word characters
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

describe('migration 000037: privileges and the derived name_text', () => {
  it('crm_app has no USAGE on schema public (the extensions stay closed; only the two wrappers are granted)', async () => {
    const app = await t.raw('crm_app');
    const r = await app.query("select has_schema_privilege('public', 'USAGE') as u");
    expect(r.rows[0].u).toBe(false);
    await expect(app.query("select public.word_similarity('a', 'b')")).rejects.toThrow(/permission denied/);
  });

  it('a writer that leaves name_text out (an older build) still gets it from name_keys', async () => {
    const id = uuidv7();
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      await tx.db
        .insertInto('platform.search_entry')
        .values({
          entity_type: 'contact',
          record_id: id,
          tier: 'normal',
          name_keys: ['olderbuild', 'writer'],
          updated_at: clock.now(),
        })
        .execute();
      await tx.db
        .updateTable('platform.search_entry')
        .set({ name_keys: ['renamed', 'writer'] })
        .where('record_id', '=', id)
        .execute();
    });
    const row = await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.search_entry')
        .select('name_text')
        .where('record_id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.name_text).toBe('renamed writer');
    const found = await t.db.withTenant(tenant.tenantId, (tx) =>
      findCandidates(tx, viewer, { entityType: 'contact', name: 'renamed' }),
    );
    expect(found.map((r) => r.recordId)).toContain(id);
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
