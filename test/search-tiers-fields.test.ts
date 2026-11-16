// M8-06 (A7 criterion 1 on product code; PADR-036): Contacts are indexed per tier with their searchable custom fields.
// A word that exists only in a health-tier field finds nothing for a receptionist (no result, no count, no rank) and
// finds the record for a holder of health_data.view; a hidden named-field filter answers 403; a field flagged not
// searchable, or with a permission of its own, never reaches the free text. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, registerContactPermissions } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import {
  type Actor,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { findCandidates, type Query, viewerFor } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-16T09:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const perms = registerContactPermissions(platformPermissions());
const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };
const grants = (...p: string[]) =>
  new Grants(
    ['contacts.view', ...p].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
  );
const RECEPTION = grants();
const DENTIST = grants('health_data.view');
const WRITER = grants('health_data.view', 'sensitive_data.view', 'contacts.manage', 'clinical_record.view');
const CLINICAL_ONLY = grants('clinical_record.view');

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const f: Record<string, string> = {};
const ids: Record<string, string> = {};

async function person(tenant: typeof A, name: string, custom: Record<string, unknown>) {
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const catalogue = await catalogueFor(tx, perms, 'contact');
    const c = await createContact(ctx(tx), {
      name,
      locationId: tenant.locationIds[0] as string,
      custom: { changes: custom, grants: WRITER, catalogue },
    });
    return c.id;
  });
}
const find = async (g: Grants, q: Query, tenant = A) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const viewer = viewerFor(g, 'contacts.view', await catalogueFor(tx, perms, 'contact'));
    return (await findCandidates(tx, viewer, { entityType: 'contact', ...q })).map((r) => r.recordId);
  });

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Tiers A', 'AE');
  B = await makeTenant(t.db, 'Tiers B', 'IN');
  for (const tenant of [A, B]) {
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      const mk = (i: Parameters<typeof createFieldDefinition>[4]) =>
        createFieldDefinition(tx, clock, perms, actor, i);
      const suffix = tenant === A ? '' : '_b';
      f[`note${suffix}`] = (
        await mk({
          entityType: 'contact',
          key: 'front_note',
          label: 'Front desk note',
          type: 'text',
          permission: null,
        })
      ).id;
      f[`health${suffix}`] = (
        await mk({
          entityType: 'contact',
          key: 'clinical_flag',
          label: 'Clinical flag',
          type: 'text',
          permission: 'health_data.view',
          classification: 'health',
          searchable: true,
        })
      ).id;
      f[`healthOff${suffix}`] = (
        await mk({
          entityType: 'contact',
          key: 'clinical_private',
          label: 'Clinical private',
          type: 'text',
          permission: 'health_data.view',
          classification: 'health',
        })
      ).id;
      f[`clinical${suffix}`] = (
        await mk({
          entityType: 'contact',
          key: 'clinical_code',
          label: 'Clinical code',
          type: 'text',
          permission: 'clinical_record.view',
          classification: 'health',
          searchable: true,
        })
      ).id;
      f[`own${suffix}`] = (
        await mk({
          entityType: 'contact',
          key: 'billing_code',
          label: 'Billing code',
          type: 'text',
          permission: 'contacts.manage',
        })
      ).id;
    });
  }
  ids.health = await person(A, 'Tiervo Alpha', {
    [f.note as string]: 'prefers mornings',
    [f.health as string]: 'bruxism night guard',
    [f.healthOff as string]: 'zygomaxwrd',
    [f.own as string]: 'billcodeqx',
    [f.clinical as string]: 'periocodeqz',
  });
  ids.plain = await person(A, 'Tiervo Beta', { [f.note as string]: 'prefers evenings' });
  ids.otherTenant = await person(B, 'Tiervo Gamma', { [f.health_b as string]: 'bruxism night guard' });
});
afterAll(async () => t?.dispose());

describe('a word only in a health-tier field', () => {
  it('a receptionist finds nothing: no result, not even with a name that matches', async () => {
    expect(await find(RECEPTION, { text: 'bruxism' })).toEqual([]);
    expect(await find(RECEPTION, { name: 'tiervo', text: 'bruxism' })).toEqual([]);
  });

  it('a dentist with health_data.view finds the record, and only in their own tenant', async () => {
    expect(await find(DENTIST, { text: 'bruxism' })).toEqual([ids.health]);
    expect(await find(DENTIST, { name: 'tiervo', text: 'brux' })).toEqual([ids.health]);
    expect(await find(DENTIST, { text: 'bruxism' }, B)).toEqual([ids.otherTenant]);
  });

  it('the rank a receptionist sees does not change because of a hidden tier', async () => {
    const asReception = await t.db.withTenant(A.tenantId, async (tx) =>
      findCandidates(tx, viewerFor(RECEPTION, 'contacts.view'), { entityType: 'contact', name: 'tiervo' }),
    );
    const scores = new Set(asReception.map((r) => r.score));
    expect(scores.size).toBe(1); // both Contacts rank the same on the name: the health row adds nothing
  });
});

describe('what reaches the free text', () => {
  it('normal searchable text is found by everyone who may see the Contact', async () => {
    expect(await find(RECEPTION, { text: 'evenings' })).toEqual([ids.plain]);
    expect((await find(RECEPTION, { text: 'prefers' })).sort()).toEqual([ids.health, ids.plain].sort());
  });

  it('a health field not flagged searchable is never found, even by the dentist', async () => {
    expect(await find(DENTIST, { text: 'zygomaxwrd' })).toEqual([]);
  });

  it('a field with a permission of its own stays out of the free text', async () => {
    expect(await find(WRITER, { text: 'billcodeqx' })).toEqual([]);
  });
});

describe('named-field filter', () => {
  it('a field the viewer may read filters by its exact value', async () => {
    const r = await find(DENTIST, {
      namedFieldFilter: {
        fieldId: catalogueId({ entityType: 'contact', id: f.health as string }),
        value: 'bruxism night guard',
      },
    });
    expect(r).toEqual([ids.health]);
  });

  it('a hidden field answers 403 filter_not_permitted, for the receptionist and for an unknown field', async () => {
    const tryFilter = (g: Grants, fieldId: string) =>
      find(g, { namedFieldFilter: { fieldId, value: 'x' } }).then(
        () => 'ok',
        (e) => (e instanceof ProblemError ? e.code : 'other'),
      );
    expect(await tryFilter(RECEPTION, catalogueId({ entityType: 'contact', id: f.health as string }))).toBe(
      'filter_not_permitted',
    );
    expect(await tryFilter(DENTIST, catalogueId({ entityType: 'contact', id: uuidv7() }))).toBe(
      'filter_not_permitted',
    );
    // another tenant's field id is unknown here: the same answer, never a hint that it exists
    expect(await tryFilter(DENTIST, catalogueId({ entityType: 'contact', id: f.health_b as string }))).toBe(
      'filter_not_permitted',
    );
  });
});

describe('migration and audit review fixes (H1, H2, M1)', () => {
  it('H1: the health tier opens to two permissions; each protected word answers only to its own one', async () => {
    // health_data.view field: clinical_record.view alone never matches it
    expect(await find(CLINICAL_ONLY, { text: 'bruxism' })).toEqual([]);
    // clinical_record.view field: found by its holder, not by a health_data.view holder
    expect(await find(CLINICAL_ONLY, { text: 'periocodeqz' })).toEqual([ids.health]);
    expect(await find(DENTIST, { text: 'periocodeqz' })).toEqual([]);
    // a query word can never match the stored tag itself
    expect(await find(DENTIST, { text: 'health' })).toEqual([]);
    expect(await find(DENTIST, { text: 'clinical' })).toEqual([]);
  });

  it('H2: a field permission held at one Location only does not open the named filter (the read path needs tenant-wide)', async () => {
    const loc = A.locationIds[0] as string;
    const scoped = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: loc } },
      { permission: 'health_data.view', scope: { type: 'location', locationId: loc } },
    ]);
    const code = await find(scoped, {
      namedFieldFilter: {
        fieldId: catalogueId({ entityType: 'contact', id: f.health as string }),
        value: 'bruxism night guard',
      },
    }).then(
      () => 'ok',
      (e) => (e instanceof ProblemError ? e.code : 'other'),
    );
    expect(code).toBe('filter_not_permitted');
  });

  it('M1: archiving a field stops its words matching at once (before any rebuild)', async () => {
    const id = await person(A, 'Archivo Delta', { [f.note as string]: 'archivewordzz' });
    expect(await find(RECEPTION, { text: 'archivewordzz' })).toEqual([id]);
    await t.db.withTenant(A.tenantId, async (tx) => {
      const { archiveFieldDefinition } = await import('../src/platform/fields/index.ts');
      const { markSearchStale } = await import('../src/platform/search/index.ts');
      await archiveFieldDefinition(tx, clock, actor, f.note as string);
      await markSearchStale(tx, 'contact');
    });
    expect(await find(RECEPTION, { text: 'archivewordzz' })).toEqual([]);
    // the name still finds the person while the row waits for its rebuild
    expect(await find(RECEPTION, { name: 'archivo' })).toEqual([id]);
    // the rebuild rewrites the rows: the other fields' words match again, the archived field's never
    await t.db.withTenant(A.tenantId, async (tx) => {
      const { rebuildContactSearchBatch } = await import('../src/modules/contact/index.ts');
      await rebuildContactSearchBatch(tx, clock, 1000);
    });
    expect(await find(DENTIST, { text: 'bruxism' })).toEqual([ids.health]);
    expect(await find(RECEPTION, { text: 'archivewordzz' })).toEqual([]);
  });
});

describe('independent review fix H3: the tier predicate for a viewer scoped to one Location', () => {
  it('a front desk scoped to the Location finds no health-only word; with health_data.view tenant-wide it does', async () => {
    const loc = A.locationIds[0] as string;
    const frontDesk = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: loc } },
    ]);
    expect(await find(frontDesk, { text: 'bruxism' })).toEqual([]);
    expect(await find(frontDesk, { name: 'tiervo', text: 'bruxism' })).toEqual([]);
    const scopedDentist = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: loc } },
      { permission: 'health_data.view', scope: { type: 'tenant' } },
    ]);
    expect(await find(scopedDentist, { text: 'bruxism' })).toEqual([ids.health]);
  });

  it('the tier predicate itself: an untagged word in a health row is hidden from a Location-scoped front desk', async () => {
    // written straight through the search layer (no permission tag): only the tier predicate stands in the way
    const loc = A.locationIds[0] as string;
    const id = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      const { writeSearchRow } = await import('../src/platform/search/index.ts');
      await writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: id,
        tier: 'health',
        nameKeys: ['Rawtier Epsilon'],
        text: 'rawhealthwordzz',
        locationIds: [loc],
      });
    });
    const frontDesk = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: loc } },
    ]);
    expect(await find(frontDesk, { text: 'rawhealthwordzz' })).toEqual([]);
    expect(await find(frontDesk, { name: 'rawtier' })).toEqual([]);
    const scopedDentist = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: loc } },
      { permission: 'health_data.view', scope: { type: 'tenant' } },
    ]);
    expect(await find(scopedDentist, { text: 'rawhealthwordzz' })).toEqual([id]);
  });
});
