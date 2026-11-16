// Proof A7 — Search (claude/14 §2a; PADR-053 amended, 036, 060, 029, 042).
// Release gate. Criteria:
//   1. Tiers: no health result without the health permission; health holder finds it; named-field filter → 403
//   2. Out-of-scope Location and other-tenant records never appear or count
//   3. Held records only in audited findHeld (never from findCandidates)
//   4. Erased people not found after erasure; name sweep lists mentions before erasure
//   5. Name variants: Mohammed/Muhammad, Abdul Rahman/Abdulrahman, Indian names (Krishna/Krushna, Lakshmi/Laxmi)
//   6. Phone normalization with Location's default country (UAE pack +971, India pack +91, last digits from 6)
//   7. Arabic and Indic scripts as word characters; search stays within script
//   8. No search text in logs, URLs or telemetry (privacy scan covers the rest; here: search module itself)
//   9. Statement timeout set on every search path
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { ProblemError } from '../../src/platform/http/problems.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { FieldCatalogue, Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import {
  assertFilterPermitted,
  deleteSearchRows,
  findCandidates,
  findHeld,
  nameSweep,
  SearchQueryRejected,
  setHeld,
  type Viewer,
  viewerFor,
  writeSearchRow,
  writeSearchRowWithPhone,
} from '../../src/platform/search/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { CAPTURE_DIR, recordLog } from '../support/telemetry-capture.ts';

let t: TestDb;
let AE: Awaited<ReturnType<typeof makeTenant>>;
let IN: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-10-23T09:00:00Z');

const grant = (permissions: string[], locationId?: string) =>
  new Grants(
    permissions.map((permission) => ({
      permission,
      scope: locationId ? { type: 'location' as const, locationId } : { type: 'tenant' as const },
    })),
  );
const viewer = (permissions: string[], locationId?: string): Viewer =>
  viewerFor(grant(permissions, locationId), 'locations.view');

const L1 = uuidv7();
const L2 = uuidv7();

beforeAll(async () => {
  t = await createTestDb();
  AE = await makeTenant(t.db, 'Search A7 AE', 'AE');
  IN = await makeTenant(t.db, 'Search A7 IN', 'IN');
});
afterAll(async () => t?.dispose());

const find = (q: Parameters<typeof findCandidates>[2], v: Viewer, tenant = AE.tenantId) =>
  t.db.withTenant(tenant, (tx) => findCandidates(tx, v, q));
const HELD_ACTOR = { actorId: uuidv7(), correlationId: uuidv7() };
const findH = (q: Parameters<typeof findHeld>[2], v: Viewer, tenant = AE.tenantId) =>
  t.db.withTenant(tenant, (tx) => findHeld(tx, v, q, HELD_ACTOR));
const sweep = (names: string[], v: Viewer, tenant = AE.tenantId) =>
  t.db.withTenant(tenant, (tx) => nameSweep(tx, v, names));

// ── 1. Tiers ──────────────────────────────────────────────────────────
describe('A7 tiers', () => {
  const rec = uuidv7();

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'normal',
        nameKeys: ['Asha Rao'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'health',
        nameKeys: ['Asha Rao'],
        text: 'clinical note tier-test',
        locationIds: [L1],
      });
    });
  });

  it('a viewer without health_data.view does not see health-tier rows', async () => {
    const normal = viewer(['locations.view']);
    const rows = await find({ name: 'asha' }, normal);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recordId).toBe(rec);

    const stored = await t.db.withTenant(AE.tenantId, ({ db }) =>
      db.selectFrom('platform.search_entry').select('tier').where('record_id', '=', rec).execute(),
    );
    expect(stored.map((r) => r.tier).sort()).toEqual(['health', 'normal']);
  });

  it('a viewer with health_data.view finds the health tier (one grouped result)', async () => {
    const health = viewer(['locations.view', 'health_data.view']);
    const rows = await find({ name: 'asha' }, health);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recordId).toBe(rec);
  });

  it('assertFilterPermitted throws 403 filter_not_permitted for a field the viewer cannot read', () => {
    const g = grant(['locations.view']);
    expect(() => assertFilterPermitted(g, 'contact.blood_type', 'health_data.view')).toThrow(ProblemError);
    expect(() => assertFilterPermitted(g, 'contact.blood_type', 'health_data.view')).toThrow(
      /filter_not_permitted/,
    );
  });

  it('assertFilterPermitted passes when the viewer holds the field permission', () => {
    const g = grant(['locations.view', 'health_data.view']);
    expect(() => assertFilterPermitted(g, 'contact.blood_type', 'health_data.view')).not.toThrow();
  });

  it('a health-only record is invisible without health_data.view (M1 mutation killer)', async () => {
    const healthOnly = uuidv7();
    await t.db.withTenant(AE.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: healthOnly,
        tier: 'health',
        nameKeys: ['Health Only Patient Xray'],
        locationIds: [L1],
      }),
    );
    const normal = viewer(['locations.view']);
    const rows = await find({ name: 'health only patient xray' }, normal);
    expect(rows).toEqual([]);

    const health = viewer(['locations.view', 'health_data.view']);
    const hRows = await find({ name: 'health only patient xray' }, health);
    expect(hRows).toHaveLength(1);
    expect(hRows[0]?.recordId).toBe(healthOnly);
  });
});

// ── 2. Scope and tenant isolation ─────────────────────────────────────
describe('A7 scope and tenant isolation', () => {
  const recAE = uuidv7();
  const recIN = uuidv7();

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: recAE,
        tier: 'normal',
        nameKeys: ['Scope Test'],
        locationIds: [L1],
      }),
    );
    await t.db.withTenant(IN.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: recIN,
        tier: 'normal',
        nameKeys: ['Scope Test'],
        locationIds: [L2],
      }),
    );
  });

  it('another tenant never sees this tenants records', async () => {
    const all = viewer(['locations.view']);
    const ae = await find({ name: 'scope' }, all, AE.tenantId);
    const in_ = await find({ name: 'scope' }, all, IN.tenantId);
    expect(ae.map((r) => r.recordId)).toEqual([recAE]);
    expect(in_.map((r) => r.recordId)).toEqual([recIN]);
  });

  it('a viewer scoped to L2 does not see records in L1', async () => {
    const scoped = viewer(['locations.view'], L2);
    const rows = await find({ name: 'scope' }, scoped, AE.tenantId);
    expect(rows).toEqual([]);
  });

  it('a viewer with no tiers gets an empty answer', async () => {
    const none = viewer([]);
    const rows = await find({ name: 'scope' }, none, AE.tenantId);
    expect(rows).toEqual([]);
  });
});

// ── 3. Held records ───────────────────────────────────────────────────
describe('A7 held records', () => {
  const rec = uuidv7();
  const holdViewer = viewer(['locations.view', 'retention_hold.view']);
  const normalViewer = viewer(['locations.view']);

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'normal',
        nameKeys: ['Held Person'],
        locationIds: [L1],
      });
      await setHeld(tx, clock, 'contact', rec, true);
    });
  });

  it('findCandidates never returns a held record', async () => {
    const rows = await find({ name: 'held person' }, holdViewer);
    expect(rows).toEqual([]);
  });

  it('findHeld returns the held record for a retention_hold.view holder', async () => {
    const rows = await findH({ name: 'held person' }, holdViewer);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recordId).toBe(rec);
  });

  it('findHeld rejects a viewer without retention_hold.view', async () => {
    await expect(findH({ name: 'held person' }, normalViewer)).rejects.toThrow(ProblemError);
  });

  it('findHeld returns only held records, not non-held (M5 mutation killer)', async () => {
    const nonHeld = uuidv7();
    await t.db.withTenant(AE.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: nonHeld,
        tier: 'normal',
        nameKeys: ['Held Person'],
        locationIds: [L1],
      }),
    );
    const rows = await findH({ name: 'held person' }, holdViewer);
    const ids = rows.map((r) => r.recordId);
    expect(ids).toContain(rec);
    expect(ids).not.toContain(nonHeld);
  });

  it('findHeld applies Location scope', async () => {
    const g = new Grants([
      { permission: 'retention_hold.view', scope: { type: 'tenant' as const } },
      { permission: 'locations.view', scope: { type: 'location' as const, locationId: L2 } },
    ]);
    const scoped = viewerFor(g, 'locations.view');
    const rows = await findH({ name: 'held person' }, scoped);
    expect(rows).toEqual([]);
  });

  it('findHeld returns empty for locations=none', async () => {
    const none: Viewer = viewerFor(grant(['retention_hold.view']), 'locations.view');
    const rows = await findH({ name: 'held person' }, none);
    expect(rows).toEqual([]);
  });
});

// ── 4. Erasure ────────────────────────────────────────────────────────
describe('A7 erasure', () => {
  const rec = uuidv7();
  const mention = uuidv7();
  const holdViewer = viewer(['locations.view', 'retention_hold.view']);

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'normal',
        nameKeys: ['Erasure Target'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'health',
        nameKeys: ['Erasure Target'],
        text: 'health note erasure-test',
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'note',
        recordId: mention,
        tier: 'normal',
        nameKeys: ['Note about Erasure Target'],
        locationIds: [L1],
      });
    });
  });

  it('name sweep finds records mentioning the name before erasure', async () => {
    const found = await sweep(['Erasure Target'], holdViewer);
    expect(found.map((r) => r.recordId).sort()).toEqual([mention, rec].sort());
  });

  it('after deleteSearchRows, all tiers are gone and the person is not found', async () => {
    await t.db.withTenant(AE.tenantId, (tx) => deleteSearchRows(tx, 'contact', rec));
    await t.db.withTenant(AE.tenantId, (tx) => deleteSearchRows(tx, 'note', mention));
    const all = viewer(['locations.view', 'health_data.view']);
    expect(await find({ name: 'erasure target' }, all)).toEqual([]);
    expect(await findH({ name: 'erasure target' }, holdViewer)).toEqual([]);
  });

  // Search rows are derived data, so this low-level writer indexes whatever it is given. What keeps an erased person
  // out after a restore is the rebuild that feeds it: rebuildContactSearch and copyBackContacts read the LIVE erasure
  // ledger and skip erased ids (M1-09; criterion 4, "not found after restore plus rebuild", is proven in
  // test/erasure.test.ts "restore and rebuild", with a mutation case that fails without the ledger check).
  it('the low-level search writer indexes what it is given; the ledger check lives in the rebuild', async () => {
    await t.db.withTenant(AE.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'normal',
        nameKeys: ['Erasure Target Restored'],
        locationIds: [L1],
      }),
    );
    const all = viewer(['locations.view']);
    const rows = await find({ name: 'erasure target restored' }, all);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recordId).toBe(rec);
  });

  it('nameSweep applies Location scope', async () => {
    const sweepRec = uuidv7();
    await t.db.withTenant(AE.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: sweepRec,
        tier: 'normal',
        nameKeys: ['Sweep Scope Check'],
        locationIds: [L1],
      }),
    );
    const gL2 = new Grants([
      { permission: 'retention_hold.view', scope: { type: 'tenant' as const } },
      { permission: 'locations.view', scope: { type: 'location' as const, locationId: L2 } },
    ]);
    const scopedL2 = viewerFor(gL2, 'locations.view');
    const rows = await sweep(['Sweep Scope Check'], scopedL2);
    expect(rows).toEqual([]);

    const gL1 = new Grants([
      { permission: 'retention_hold.view', scope: { type: 'tenant' as const } },
      { permission: 'locations.view', scope: { type: 'location' as const, locationId: L1 } },
    ]);
    const scopedL1 = viewerFor(gL1, 'locations.view');
    const rowsL1 = await sweep(['Sweep Scope Check'], scopedL1);
    expect(rowsL1.map((r) => r.recordId)).toContain(sweepRec);
  });

  it('nameSweep returns empty for locations=none', async () => {
    const none: Viewer = viewerFor(grant(['retention_hold.view']), 'locations.view');
    const rows = await sweep(['Erasure Target Restored'], none);
    expect(rows).toEqual([]);
  });
});

// ── 5. Name variants ──────────────────────────────────────────────────
describe('A7 name variants', () => {
  const mohammedRec = uuidv7();
  const muhammadRec = uuidv7();
  const abdulRahmanRec = uuidv7();
  const abdulrahmanRec = uuidv7();
  const krishnaRec = uuidv7();
  const laxmiRec = uuidv7();
  const all = viewer(['locations.view']);

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: mohammedRec,
        tier: 'normal',
        nameKeys: ['Mohammed Ali'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: muhammadRec,
        tier: 'normal',
        nameKeys: ['Muhammad Khan'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: abdulRahmanRec,
        tier: 'normal',
        nameKeys: ['Abdul Rahman Saeed'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: abdulrahmanRec,
        tier: 'normal',
        nameKeys: ['Abdulrahman Nasser'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: krishnaRec,
        tier: 'normal',
        nameKeys: ['Krishna Prasad'],
        locationIds: [L1],
      });
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: laxmiRec,
        tier: 'normal',
        nameKeys: ['Laxmi Devi'],
        locationIds: [L1],
      });
    });
  });

  it('Mohammed and Muhammad match each other via variant dictionary', async () => {
    const byMohammed = await find({ name: 'mohammed' }, all);
    const byMuhammad = await find({ name: 'muhammad' }, all);
    const mohammedIds = byMohammed.map((r) => r.recordId).sort();
    const muhammadIds = byMuhammad.map((r) => r.recordId).sort();
    expect(mohammedIds).toContain(mohammedRec);
    expect(mohammedIds).toContain(muhammadRec);
    expect(muhammadIds).toContain(mohammedRec);
    expect(muhammadIds).toContain(muhammadRec);
  });

  it('Abdul Rahman and Abdulrahman match via variant dictionary', async () => {
    const byAbdul = await find({ name: 'abdul' }, all);
    const abdulIds = byAbdul.map((r) => r.recordId);
    expect(abdulIds).toContain(abdulRahmanRec);
    expect(abdulIds).toContain(abdulrahmanRec);
  });

  it('Indian name variants: Krishna/Krushna, Lakshmi/Laxmi', async () => {
    const byKrushna = await find({ name: 'krushna' }, all);
    expect(byKrushna.map((r) => r.recordId)).toContain(krishnaRec);

    const byLakshmi = await find({ name: 'lakshmi' }, all);
    expect(byLakshmi.map((r) => r.recordId)).toContain(laxmiRec);
  });
});

// S17-30: every query word must match; "Abd" compounds written four ways find each other and not a bare
// second part; the erasure sweep skips particles. Own Location so earlier records cannot satisfy a check.
describe('A7 name matching (S17-30)', () => {
  const L3 = uuidv7();
  // Location-scoped viewing (only L3 records), tenant-wide hold permission (the sweep needs it)
  const v = viewerFor(
    new Grants([
      { permission: 'locations.view', scope: { type: 'location', locationId: L3 } },
      { permission: 'retention_hold.view', scope: { type: 'tenant' } },
    ]),
    'locations.view',
  );
  const ids = {
    mohammedAli: uuidv7(),
    muhammadKhan: uuidv7(),
    aliHassan: uuidv7(),
    abdulRahman: uuidv7(),
    abdulrahman: uuidv7(),
    abdelRahman: uuidv7(),
    abdAlRahman: uuidv7(),
    plainRahman: uuidv7(),
    alNoor: uuidv7(),
    aliAlMansoori: uuidv7(),
  };
  const names: Record<keyof typeof ids, string> = {
    mohammedAli: 'Mohammed Ali',
    muhammadKhan: 'Muhammad Khan',
    aliHassan: 'Ali Hassan',
    abdulRahman: 'Abdul Rahman Saeed',
    abdulrahman: 'Abdulrahman Nasser',
    abdelRahman: 'Abdel Rahman Fathi',
    abdAlRahman: 'Abd al-Rahman Qasim',
    plainRahman: 'Rahman Lateef',
    alNoor: 'Huda Al Noor',
    aliAlMansoori: 'Ali Al Mansoori',
  };
  const ids3 = (rows: { recordId: string }[]) => rows.map((r) => r.recordId).sort();

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      for (const key of Object.keys(ids) as (keyof typeof ids)[]) {
        await writeSearchRow(tx, clock, {
          entityType: 'contact',
          recordId: ids[key],
          tier: 'normal',
          nameKeys: [names[key]],
          locationIds: [L3],
        });
      }
    });
  });

  it('a two-word query matches only records holding both words (AND, not OR)', async () => {
    expect(ids3(await find({ name: 'mohammed ali' }, v))).toEqual([ids.mohammedAli]);
    // the variant still applies per word
    expect(ids3(await find({ name: 'muhammad ali' }, v))).toEqual([ids.mohammedAli]);
    // one word alone still finds every holder
    expect(ids3(await find({ name: 'ali' }, v))).toEqual(
      [ids.mohammedAli, ids.aliHassan, ids.aliAlMansoori].sort(),
    );
  });

  it('Abdul Rahman written four ways: each spelling finds all four, never a bare Rahman', async () => {
    const abd = [ids.abdulRahman, ids.abdulrahman, ids.abdelRahman, ids.abdAlRahman].sort();
    for (const q of [
      'Abdul Rahman',
      'Abdulrahman',
      'Abdel Rahman',
      'Abd al-Rahman',
      'abd al rahman',
      'abdelrahman',
    ]) {
      expect(ids3(await find({ name: q }, v)), q).toEqual(abd);
    }
    // the second part on its own is still a name word: it finds the compounds and the plain record
    expect(ids3(await find({ name: 'rahman' }, v))).toEqual([...abd, ids.plainRahman].sort());
  });

  it('a name with no word in it is refused, not sent to the database', async () => {
    await expect(find({ name: '--' }, v)).rejects.toBeInstanceOf(SearchQueryRejected);
  });

  it('the erasure sweep skips particles: "Al Noor" lists the Noor record, not every "al"', async () => {
    expect(ids3(await sweep(['Al Noor'], v))).toEqual([ids.alNoor]);
    // a particle alone sweeps nothing rather than everything
    expect(await sweep(['al'], v)).toEqual([]);
  });
});

// ── 6. Phone normalization ────────────────────────────────────────────
describe('A7 phone normalization', () => {
  const uaeRec = uuidv7();
  const indiaRec = uuidv7();
  const all = viewer(['locations.view']);

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRowWithPhone(tx, clock, {
        entityType: 'contact',
        recordId: uaeRec,
        tier: 'normal',
        nameKeys: ['Phone UAE'],
        rawPhone: '050 123 4567',
        phoneCountry: 'AE',
        locationIds: [L1],
      });
    });
    await t.db.withTenant(IN.tenantId, async (tx) => {
      await writeSearchRowWithPhone(tx, clock, {
        entityType: 'contact',
        recordId: indiaRec,
        tier: 'normal',
        nameKeys: ['Phone India'],
        rawPhone: '98765 43210',
        phoneCountry: 'IN',
        locationIds: [L2],
      });
    });
  });

  it('UAE phone: local 050-number normalized, suffix search matches last 6+ digits', async () => {
    const rows = await find({ phoneSuffix: '234567' }, all, AE.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(uaeRec);
  });

  it('India phone: local number normalized, suffix search matches last 6+ digits', async () => {
    const rows = await find({ phoneSuffix: '543210' }, all, IN.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(indiaRec);
  });

  it('fewer than 6 digits rejected', async () => {
    await expect(find({ phoneSuffix: '12345' }, all)).rejects.toThrow(SearchQueryRejected);
  });

  it('query with rawPhone and phoneCountry normalizes the phone for search', async () => {
    const rows = await find(
      { rawPhone: '050 123 4567', phoneCountry: 'AE', name: 'phone uae' },
      all,
      AE.tenantId,
    );
    expect(rows.map((r) => r.recordId)).toContain(uaeRec);
  });

  // ── S17-24 gap: phone cross-format (store in one format, find in another) ──
  const crossRec = uuidv7();
  it('cross-format: store as E.164 +971501234567, find with local 050 123 4567', async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRowWithPhone(tx, clock, {
        entityType: 'contact',
        recordId: crossRec,
        tier: 'normal',
        nameKeys: ['Cross Format Person'],
        phone: '+971501234567',
        locationIds: [L1],
      });
    });
    const rows = await find({ rawPhone: '050 123 4567', phoneCountry: 'AE' }, all, AE.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(crossRec);
  });

  it('cross-format: store as local 098765 43210, find with E.164 suffix', async () => {
    const rows = await find({ phoneSuffix: '9876543210' }, all, IN.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(indiaRec);
  });

  // ── S17-24 gap: phone search that cannot pass on the name ──
  it('phone-only search finds the record without any name in the query', async () => {
    const phoneOnlyRec = uuidv7();
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRowWithPhone(tx, clock, {
        entityType: 'contact',
        recordId: phoneOnlyRec,
        tier: 'normal',
        nameKeys: ['Unique Xylophone Zebra'],
        rawPhone: '055 999 8877',
        phoneCountry: 'AE',
        locationIds: [L1],
      });
    });
    const rows = await find({ rawPhone: '055 999 8877', phoneCountry: 'AE' }, all, AE.tenantId);
    expect(rows.map((r) => r.recordId)).toContain(phoneOnlyRec);
    const nameRows = await find({ name: 'Unique Xylophone Zebra' }, all, AE.tenantId);
    expect(nameRows.map((r) => r.recordId)).toContain(phoneOnlyRec);
    const noNameRows = await find({ phoneSuffix: '998877' }, all, AE.tenantId);
    expect(noNameRows.map((r) => r.recordId)).toContain(phoneOnlyRec);
  });
});

// ── 7. Arabic and Indic scripts ───────────────────────────────────────
describe('A7 scripts', () => {
  const arabicRec = uuidv7();
  const indicRec = uuidv7();
  const all = viewer(['locations.view']);

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      // Arabic: محمد with diacritics (مُحَمَّد) — should be normalized and found
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: arabicRec,
        tier: 'normal',
        nameKeys: ['مُحَمَّد أحمد'],
        locationIds: [L1],
      });
      // Indic: Devanagari name
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: indicRec,
        tier: 'normal',
        nameKeys: ['कृष्ण प्रसाद'],
        locationIds: [L1],
      });
    });
  });

  it('Arabic: diacritics normalized — plain محمد finds مُحَمَّد', async () => {
    const rows = await find({ name: 'محمد' }, all);
    expect(rows.map((r) => r.recordId)).toContain(arabicRec);
  });

  it('Arabic: alef forms unified — searching with أ finds ا entries', async () => {
    const rows = await find({ name: 'احمد' }, all);
    expect(rows.map((r) => r.recordId)).toContain(arabicRec);
  });

  it('Indic: Devanagari search finds Devanagari names', async () => {
    const rows = await find({ name: 'कृष्ण' }, all);
    expect(rows.map((r) => r.recordId)).toContain(indicRec);
  });

  it('cross-script: Latin search does not match Arabic or Indic entries', async () => {
    const byLatin = await find({ name: 'muhammad' }, all);
    expect(byLatin.map((r) => r.recordId)).not.toContain(arabicRec);
    expect(byLatin.map((r) => r.recordId)).not.toContain(indicRec);
  });
});

// ── 8. Privacy: no search text in telemetry ───────────────────────────
describe('A7 privacy', () => {
  it('search module does not log or expose search text (structural check)', async () => {
    // The search module has no logger import and no console calls. The privacy scan (A11) checks
    // telemetry output at runtime. Here we verify structurally that the search index module does not
    // import the logger or console, and that the test's telemetry capture does not contain search terms.
    const searchSrc = readFileSync(new URL('../../src/platform/search/index.ts', import.meta.url), 'utf8');
    expect(searchSrc).not.toMatch(/import.*from.*['"].*log/);
    expect(searchSrc).not.toMatch(/console\.(log|warn|error|info|debug)/);
  });

  it('telemetry capture from this test run contains no search terms', async () => {
    const term = 'telemetry-leak-check';
    // A search that logs would show up in the capture. Errors are NOT swallowed: a failing search fails the test.
    // The canary line proves the capture is being written, so "no leak found" cannot mean "nothing was captured".
    recordLog(JSON.stringify({ event: 'a7.canary' }));
    await t.db.withTenant(AE.tenantId, (tx) =>
      findCandidates(tx, viewer(['locations.view']), { name: term }),
    );

    const log = `${CAPTURE_DIR}/app-log.jsonl`;
    expect(existsSync(log), 'the capture directory must exist: nothing was recorded').toBe(true);
    expect(readFileSync(log, 'utf8')).toContain('a7.canary');
    for (const file of ['app-log.jsonl', 'metrics.jsonl', 'traces.jsonl', 'errors.jsonl']) {
      const path = `${CAPTURE_DIR}/${file}`;
      if (existsSync(path)) expect(readFileSync(path, 'utf8'), file).not.toContain(term);
    }
  });

  it('the leak check can fail: a term written to the capture is found', () => {
    recordLog(JSON.stringify({ event: 'a7.planted', note: 'planted-term-for-check' }));
    expect(readFileSync(`${CAPTURE_DIR}/app-log.jsonl`, 'utf8')).toContain('planted-term-for-check');
  });
});

// ── 9. Statement timeout ──────────────────────────────────────────────
describe('A7 statement timeout', () => {
  it('findCandidates sets statement_timeout to 5s (M2 mutation killer)', async () => {
    const v = viewer(['locations.view']);
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await findCandidates(tx, v, { name: 'timeout-check-nonexistent' });
      const result = await tx.db.executeQuery(
        sql`select current_setting('statement_timeout') as val`.compile(tx.db),
      );
      expect((result.rows[0] as { val: string }).val).toBe('5s');
    });
  });

  it('findHeld sets statement_timeout to 5s', async () => {
    const v = viewer(['locations.view', 'retention_hold.view']);
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await findHeld(tx, v, { name: 'timeout-check-nonexistent' }, HELD_ACTOR);
      const result = await tx.db.executeQuery(
        sql`select current_setting('statement_timeout') as val`.compile(tx.db),
      );
      expect((result.rows[0] as { val: string }).val).toBe('5s');
    });
  });

  it('nameSweep sets statement_timeout to 5s', async () => {
    const v = viewer(['locations.view', 'retention_hold.view']);
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await nameSweep(tx, v, ['Nonexistent Name Check']);
      const result = await tx.db.executeQuery(
        sql`select current_setting('statement_timeout') as val`.compile(tx.db),
      );
      expect((result.rows[0] as { val: string }).val).toBe('5s');
    });
  });
});

// ── S17-31: named-field filter and audited held search ────────────────────
describe('A7 named-field filter (PADR-036)', () => {
  const L4 = uuidv7();
  const fields = new FieldCatalogue(platformPermissions())
    .register({
      id: 'contact.city',
      module: 'crm',
      entity: 'contact',
      type: 'text',
      label: 'City',
      permission: 'locations.view',
      classification: 'normal',
    })
    .register({
      id: 'contact.blood_type',
      module: 'crm',
      entity: 'contact',
      type: 'text',
      label: 'Blood type',
      permission: 'health_data.view',
      classification: 'health',
    });
  // the field permission tenant-wide: the record read path shows a custom field only then (M8-06 audit H2), so the
  // filter asks the same; a Location-scoped grant of the field permission gets 403 (scoped viewer below)
  const plain = viewerFor(grant(['locations.view']), 'locations.view', fields);
  const scopedOnly = viewerFor(grant(['locations.view'], L4), 'locations.view', fields);
  const clinical = viewerFor(grant(['locations.view', 'health_data.view']), 'locations.view', fields);
  const noCatalogue = viewerFor(grant(['locations.view', 'health_data.view']), 'locations.view');
  const dubai = uuidv7();
  const pune = uuidv7();
  const other = uuidv7();

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      const base = { entityType: 'contact', tier: 'normal' as const, locationIds: [L4] };
      await writeSearchRow(tx, clock, {
        ...base,
        recordId: dubai,
        nameKeys: ['Filter Dubai'],
        fieldValues: { 'contact.city': 'Dubai' },
      });
      await writeSearchRow(tx, clock, {
        ...base,
        recordId: pune,
        nameKeys: ['Filter Pune'],
        fieldValues: { 'contact.city': 'Pune' },
      });
      await writeSearchRow(tx, clock, { ...base, recordId: other, nameKeys: ['Filter Other'] });
      await writeSearchRow(tx, clock, {
        ...base,
        tier: 'health',
        recordId: dubai,
        nameKeys: ['Filter Dubai'],
        fieldValues: { 'contact.blood_type': 'O+' },
      });
    });
  });

  const ids = (rows: { recordId: string }[]) => rows.map((r) => r.recordId).sort();

  it('a permitted filter is applied: only records holding the value come back (case-insensitive)', async () => {
    expect(ids(await find({ namedFieldFilter: { fieldId: 'contact.city', value: 'dubai' } }, plain))).toEqual(
      [dubai],
    );
    expect(
      ids(
        await find({ name: 'filter', namedFieldFilter: { fieldId: 'contact.city', value: 'PUNE' } }, plain),
      ),
    ).toEqual([pune]);
  });

  it('a field permission held at one Location only does not open the filter (403), as the read path hides the field', async () => {
    await expect(
      find({ namedFieldFilter: { fieldId: 'contact.city', value: 'dubai' } }, scopedOnly),
    ).rejects.toMatchObject({ code: 'filter_not_permitted' });
  });

  it('a filter on a field the viewer cannot read throws 403 filter_not_permitted from the search itself', async () => {
    await expect(
      find({ namedFieldFilter: { fieldId: 'contact.blood_type', value: 'O+' } }, plain),
    ).rejects.toMatchObject({
      code: 'filter_not_permitted',
    });
    // not silently dropped: even with a name that would otherwise match
    await expect(
      find({ name: 'filter', namedFieldFilter: { fieldId: 'contact.blood_type', value: 'O+' } }, plain),
    ).rejects.toBeInstanceOf(ProblemError);
  });

  it('the health holder can filter on the health field; the value never reaches a plain viewer', async () => {
    expect(
      ids(await find({ namedFieldFilter: { fieldId: 'contact.blood_type', value: 'o+' } }, clinical)),
    ).toEqual([dubai]);
  });

  it('fails closed: no catalogue, an unknown field and a typed external reference all give nothing', async () => {
    await expect(
      find({ namedFieldFilter: { fieldId: 'contact.city', value: 'dubai' } }, noCatalogue),
    ).rejects.toMatchObject({
      code: 'filter_not_permitted',
    });
    await expect(
      find({ namedFieldFilter: { fieldId: 'contact.nope', value: 'x' } }, plain),
    ).rejects.toMatchObject({
      code: 'filter_not_permitted',
    });
    // the stored key cannot be reached by typing it as an external reference
    expect(await find({ externalRef: 'contact.blood_type=o+' }, clinical)).toEqual([]);
  });
});

describe('A7 held search is audited', () => {
  const rec = uuidv7();
  const holdViewer = viewer(['locations.view', 'retention_hold.view']);
  const audits = (corr: string) =>
    t.db.withTenant(
      AE.tenantId,
      async (tx) =>
        (
          await sql<{ action: string; actor_id: string; data: Record<string, unknown> }>`
          select action, actor_id, data from platform.audit_log where correlation_id = ${corr}`.execute(tx.db)
        ).rows,
    );

  beforeAll(async () => {
    await t.db.withTenant(AE.tenantId, async (tx) => {
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec,
        tier: 'normal',
        nameKeys: ['Audited Holdperson'],
        locationIds: [L1],
      });
      await setHeld(tx, clock, 'contact', rec, true);
    });
  });

  it('writes one entry with the actor and the result count, and never the search text', async () => {
    const corr = uuidv7();
    const actor = { actorId: uuidv7(), correlationId: corr };
    const rows = await t.db.withTenant(AE.tenantId, (tx) =>
      findHeld(tx, holdViewer, { name: 'audited holdperson' }, actor),
    );
    expect(rows).toHaveLength(1);
    const entries = await audits(corr);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: 'search.held_read',
      actor_id: actor.actorId,
      data: { results: 1 },
    });
    expect(JSON.stringify(entries)).not.toMatch(/audited|holdperson/i);
  });

  it('is in the same transaction: a rollback removes it', async () => {
    const corr = uuidv7();
    await expect(
      t.db.withTenant(AE.tenantId, async (tx) => {
        await findHeld(
          tx,
          holdViewer,
          { name: 'audited holdperson' },
          { actorId: uuidv7(), correlationId: corr },
        );
        throw new Error('caller fails after the search');
      }),
    ).rejects.toThrow('caller fails');
    expect(await audits(corr)).toEqual([]);
  });

  it('a refused search (no permission) writes nothing', async () => {
    const corr = uuidv7();
    await expect(
      t.db.withTenant(AE.tenantId, (tx) =>
        findHeld(
          tx,
          viewer(['locations.view']),
          { name: 'audited holdperson' },
          { actorId: uuidv7(), correlationId: corr },
        ),
      ),
    ).rejects.toBeInstanceOf(ProblemError);
    expect(await audits(corr)).toEqual([]);
  });
});
