// Mixed scripts (M8 gap 7; PADR-053 amendment): text that mixes scripts is split into script runs and each run is
// normalised with its own pack, in the stored row and in the query, so a name or a note written partly in Latin
// letters, partly in Arabic and partly in Devanagari is found by the part written in each script. Single-script text
// reads exactly as before, there is still no cross-script matching, and rows of the previous engine version keep
// matching free text while the rebuild rewrites them. Synthetic names and words only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import {
  findCandidates,
  INDEX_VERSION,
  nameSweepReview,
  normalizeForScript,
  scriptRuns,
  viewerFor,
  writeSearchRow,
} from '../src/platform/search/index.ts';
import { READABLE_INDEX_VERSIONS } from '../src/platform/search/packs.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-07T09:00:00Z');
const viewer = viewerFor(
  new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' } }]),
  'contacts.view',
);

beforeAll(async () => {
  t = await createTestDb();
  tenant = await makeTenant(t.db, 'Mixed scripts', 'AE');
});
afterAll(async () => t?.dispose());

const write = (row: { nameKeys?: string[]; text?: string }) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const id = uuidv7();
    await writeSearchRow(tx, clock, { entityType: 'contact', recordId: id, tier: 'normal', ...row });
    return id;
  });
const byName = async (name: string) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      findCandidates(tx, viewer, { entityType: 'contact', name }),
    )
  ).map((c) => c.recordId);
const byText = async (text: string) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      findCandidates(tx, viewer, { entityType: 'contact', text }),
    )
  ).map((c) => c.recordId);

describe('script runs', () => {
  it('splits mixed text into runs and normalises each with its own pack; single-script text is unchanged', () => {
    expect(scriptRuns('Zafirah زَفيرة ज़फ़ीरा').map((r) => r.script)).toEqual(['latin', 'arabic', 'indic']);
    // Latin lowercased, Arabic diacritics and taa marbuta unified, Devanagari NFKC; runs written together are parted
    expect(normalizeForScript('Zafirah زَفيرة')).toBe('zafirah زفيره');
    expect(normalizeForScript('Zafirahزفيرة')).toBe('zafirah زفيره');
    // one script: exactly the old single-pack forms
    expect(normalizeForScript('  ÉLODIE Varncombe ')).toBe('élodie varncombe');
    expect(normalizeForScript('مُحَمَّد الحدّاد')).toBe('محمد الحداد');
    expect(normalizeForScript('सुरेश पटेल')).toBe('सुरेश पटेल');
    expect(scriptRuns('1234 - 5678')).toEqual([{ script: 'latin', text: '1234 - 5678' }]);
  });
});

describe('mixed-script names and free text on the database', () => {
  it('a name in three scripts is found by the part in each script, and by a mixed query', async () => {
    const id = await write({ nameKeys: ['Mohammed مُحَمَّد मोहन'] });
    expect(await byName('muhammad')).toContain(id); // the Latin run keeps its variant keys
    expect(await byName('محمد')).toContain(id); // the Arabic run, normalised
    expect(await byName('مُحَمَّد')).toContain(id);
    expect(await byName('मोहन')).toContain(id); // the Devanagari run
    expect(await byName('Muhammad محمد')).toContain(id); // each run of the query with its own pack
    expect(await byName('Muhammad सुरेश')).not.toContain(id); // every word must still match
  });

  it('free text mixing English, Arabic and Hindi is found by a word of each script', async () => {
    const id = await write({ nameKeys: ['Quorinda Vell'], text: 'Penicillin ALLERGY حساسية शहद' });
    expect(await byText('penicillin')).toEqual([id]); // the Latin run lowercased (it was kept as written before)
    expect(await byText('حساسيه')).toEqual([id]);
    expect(await byText('शहद')).toEqual([id]);
  });

  it('single-script search is unchanged and stays within its script', async () => {
    const latin = await write({ nameKeys: ['Yousef Brindlecombe'] });
    const arabic = await write({ nameKeys: ['يوسف'] });
    const indic = await write({ nameKeys: ['सुरेश पटेल'] });
    expect(await byName('joseph')).toContain(latin);
    expect(await byName('joseph')).not.toContain(arabic);
    expect(await byName('يوسف')).toEqual([arabic]);
    expect(await byName('पटेल')).toEqual([indic]);
    expect(await byName('suresh')).not.toContain(indic);
  });

  it('rows of the previous engine version still match free text; a row marked stale does not', async () => {
    expect(READABLE_INDEX_VERSIONS[0]).toBe(INDEX_VERSION);
    const previous = READABLE_INDEX_VERSIONS[1] as string;
    expect(previous).not.toBe(INDEX_VERSION);
    const old = await write({ nameKeys: ['Tamsin Orrell'], text: 'quillwort' });
    const stale = await write({ nameKeys: ['Tamsin Orrell'], text: 'quillwort' });
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      await sql`update platform.search_entry set index_version = ${previous} where record_id = ${old}`.execute(
        tx.db,
      );
      await sql`update platform.search_entry set index_version = '' where record_id = ${stale}`.execute(
        tx.db,
      );
    });
    expect(await byText('quillwort')).toEqual([old]);
  });

  it('the erasure review list finds an old row that stored mixed text as one script (capitals kept)', async () => {
    const previous = READABLE_INDEX_VERSIONS[1] as string;
    const id = uuidv7();
    // a row as the previous engine wrote it: the note's Arabic made the whole text one Arabic run, so the Latin
    // words kept their capitals
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, { entityType: 'note', recordId: id, tier: 'normal' });
      await sql`update platform.search_entry set index_version = ${previous},
          trigram_text = 'Visited with Zafirah Quillon زارت'
        where record_id = ${id}`.execute(tx.db);
    });
    const sweeper = viewerFor(
      new Grants(
        ['contacts.view', 'retention_hold.view'].map((permission) => ({
          permission,
          scope: { type: 'tenant' as const },
        })),
      ),
      'contacts.view',
    );
    const review = await t.db.withTenant(tenant.tenantId, (tx) =>
      nameSweepReview(tx, sweeper, ['Zafirah Quillon'], { excludeEntityTypes: ['contact'] }),
    );
    expect(review.records.map((r) => r.recordId)).toEqual([id]);
  });
});
