// M11-12 (PADR-021, 030, 029): restore and move, part 1 (configuration, contacts, companies). Written from the task's
// criteria (docs/build/TASKS-M11.md, M11-12) and the approved plan (.orchestration/M11-12/03-plan.md), BEFORE the code
// exists: every test is red until `src/platform/restore/index.ts` (restoreTenant, moveTenant, RestoreRefused) and the
// tenant restore marker (platform.tenant.last_restore_at, last_restore_export) exist. Real PostgreSQL 18, the real files
// helper on a temporary folder, the real export work kind and worker pools; synthetic data only (.invalid addresses,
// invented names, phone range 97150777xxxx); time from the TestClock. The names these tests rely on are listed in
// .orchestration/M11-12/05-tests.md.
//
// Criteria (TASKS-M11.md, M11-12):
//   1. export -> restore of configuration and contacts into an empty tenant gives the same counts; an erased id is skipped
//   2. no business event and no sending work item is created
//   plus the plan's own claims: both modes (restore into the same tenant, move into another), maintenance required,
//   a deleted (tombstoned) tenant refused, a changed export file refused before any write, a second run changes nothing,
//   writes carry origin `restore` in the change feed, the restore marker, another tenant untouched.
// No HTTP: the tool is a library function plus tools/ops/restore-tenant.ts, so there is no route and no new Problem code
// (nothing for the oasdiff gate in GitHub CI to flag).
// Not covered here: the CLI (its dry-run flag and --confirm parsing), inquiries, deals, tasks, conversations, bookings and
// audit rows (M11-13), custom field definitions and roles (not asserted: the plan leaves their restore to the builder),
// more than one batch of 500 rows, a real bucket, rebuilt search and relationship projections.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RESTORE_REBUILDS,
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { createCompany, linkContact } from '../src/modules/company/index.ts';
import {
  addContactPoint,
  addContactTag,
  type ContactCtx,
  contactErasureKind,
  createContact,
  createRelationship,
  createTagDefinition,
  eraseContact,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  cancelMove,
  RestoreRefused,
  type RestoreSink,
  restoreTenant,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
// a whole-tenant export needs export.run AND every field-read right, tenant-wide (M11-11)
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'conversations.view'];

/** The part-1 entity types, their tables and the SQL that names one row (the key columns of the export). */
const PART1 = {
  locations: { table: 'platform.location', key: 't.id::text' },
  tag_definitions: { table: 'contact.tag_definition', key: 't.id::text' },
  contacts: { table: 'contact.contact', key: 't.id::text' },
  contact_points: { table: 'contact.contact_point', key: 't.id::text' },
  contact_point_links: {
    table: 'contact.contact_point_link',
    key: "t.contact_id::text || ':' || t.contact_point_id::text",
  },
  consents: { table: 'contact.consent', key: 't.id::text' },
  contact_tags: { table: 'contact.contact_tag', key: "t.contact_id::text || ':' || t.tag_id::text" },
  relationships: { table: 'contact.relationship', key: 't.id::text' },
  companies: { table: 'company.company', key: 't.id::text' },
  company_contacts: {
    table: 'company.company_contact',
    key: "t.company_id::text || ':' || t.contact_id::text",
  },
} as const;
type Entity = keyof typeof PART1;
const ENTITIES = Object.keys(PART1) as Entity[];

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** a second superuser session that switches the triggers off: it plays the disaster that deletes rows (never used to read) */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
const clock = new TestClock('2026-12-22T09:00:00Z');
const keys: IdentityKeys = testKeys();
/** a move of a clinic that erased somebody needs the key of those erasures (M12-02f) */
const ERASURE_KEYS = fingerprintKeys(randomBytes(32));
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
let seq = 0;
const deps = () => ({ db: t.db, clock, registry, files });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registry.register(contactErasureKind(t.db)); // eraseContact queues its follow-up as work
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: ERASURE_KEYS });
  // M11-13: the kinds the restore's derived-data rebuilds queue (the restore checks them before it writes)
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- the world: a tenant with contacts (points, consents, tags, relationships) and companies with links ----------------
interface World {
  tenant: Tenant;
  tenantId: string;
  tag: string;
  membershipId: string;
  contactIds: string[];
  contactNames: string[];
  /** the phone number of each contact (its only contact point) */
  phones: string[];
  pointIds: string[];
  companyIds: string[];
}

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

async function world(label: string): Promise<World> {
  const tag = randomBytes(4).toString('hex').toUpperCase();
  const tenant = await makeTenant(t.db, `Restore ${label} ${tag}`, 'AE');
  const tenantId = tenant.tenantId;
  const member = await addStaffMember(t.db, keys, {
    tenantId,
    email: `restore-${label}-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: member.membershipId }, FULL);
  const contactNames = Array.from({ length: 4 }, (_, i) => `Quillfeather ${tag} Contact ${i}`);
  const phones = contactNames.map((_, i) => `+97150777${String(1000 + ++seq * 4 + i).slice(-4)}`);
  const contactIds: string[] = [];
  const pointIds: string[] = [];
  const companyIds: string[] = [];
  await t.db.withTenant(tenantId, async (tx) => {
    const c = ctxOf(tx);
    const vip = await createTagDefinition(c, { code: `vip_${tag.toLowerCase()}`, label: `Vip ${tag}` });
    for (const [i, name] of contactNames.entries()) {
      const contact = await createContact(c, { name, locationId: tenant.locationIds[0] as string });
      contactIds.push(contact.id);
      const point = await addContactPoint(c, contact.id, { kind: 'phone', value: phones[i] as string });
      pointIds.push(point.id);
      await recordConsent(c, {
        contactPointId: point.id,
        contactId: contact.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
      await addContactTag(c, contact.id, vip.id);
    }
    await createRelationship(c, {
      type: 'spouse_of',
      fromContactId: contactIds[0] as string,
      toContactId: contactIds[1] as string,
    });
    await createRelationship(c, {
      type: 'spouse_of',
      fromContactId: contactIds[2] as string,
      toContactId: contactIds[3] as string,
    });
    const co0 = await createCompany(c, { name: `Nightjar ${tag} Dental Supplies` });
    const co1 = await createCompany(c, { name: `Nightjar ${tag} Imaging` });
    companyIds.push(co0.id, co1.id);
    await linkContact(c, co0.id, contactIds[0] as string, 'employee');
    await linkContact(c, co0.id, contactIds[1] as string, 'employee');
    await linkContact(c, co1.id, contactIds[2] as string, 'employee');
    await linkContact(c, co1.id, contactIds[3] as string, 'employee');
  });
  return {
    tenant,
    tenantId,
    tag,
    membershipId: member.membershipId,
    contactIds,
    contactNames,
    phones,
    pointIds,
    companyIds,
  };
}

/** a new tenant with nothing of the source's in it, put into maintenance (the move's target) */
async function emptyTarget(label: string, o: { maintenance?: boolean } = {}): Promise<Tenant> {
  const tenant = await makeTenant(t.db, `Restore target ${label} ${randomBytes(3).toString('hex')}`, 'AE');
  if (o.maintenance !== false) await maintenance(tenant.tenantId);
  return tenant;
}

// ---- states, export, snapshots -----------------------------------------------------------------------------------------
/** M12-02a: a moved clinic is never restored in place, or moved elsewhere, before its move is cancelled */
const undoMove = (from: string, to: string) =>
  cancelMove({ db: t.db, clock }, { fromTenantId: from, toTenantId: to, confirm: true });
const maintenance = (tenantId: string) =>
  root.query(
    "update platform.tenant set state = 'active', mode = 'maintenance', maintenance_since = $1, state_changed_at = $1 where id = $2",
    [clock.now(), tenantId],
  );
const normal = (tenantId: string) =>
  root.query(
    "update platform.tenant set state = 'active', mode = 'normal', maintenance_since = null, state_changed_at = $1 where id = $2",
    [clock.now(), tenantId],
  );
const tombstone = (tenantId: string) =>
  root.query(
    "update platform.tenant set state = 'deleted', mode = 'normal', maintenance_since = null, state_changed_at = $1 where id = $2",
    [clock.now(), tenantId],
  );

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `restore-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({
              tx,
              catalogue,
              actor: { kind: 'membership', id: membershipId },
              clock,
            }).can(permission, locationId ?? undefined),
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

/** an export of the tenant, taken the way the product takes it: the request, then the worker */
async function takeExport(w: { tenantId: string; membershipId: string }): Promise<{
  id: string;
  manifest: ExportManifest;
}> {
  const { id } = await t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.membershipId, correlationId: uuidv7() }),
  );
  await drain();
  const row = (
    await root.query('select state, error_code, manifest from platform.tenant_export where id = $1', [id])
  ).rows[0] as { state: string; error_code: string | null; manifest: ExportManifest };
  expect({ state: row.state, error: row.error_code }).toEqual({ state: 'done', error: null });
  return { id, manifest: row.manifest };
}
const manifestRows = (m: ExportManifest, entity: string): number =>
  m.files.find((f) => f.entity === entity)?.rows ?? -1;

const idsOf = async (tenantId: string, entity: Entity): Promise<string[]> => {
  const e = PART1[entity];
  const r = await root.query(`select ${e.key} as k from ${e.table} t where t.tenant_id = $1 order by 1`, [
    tenantId,
  ]);
  return r.rows.map((x: { k: string }) => x.k);
};
async function allIds(tenantId: string): Promise<Record<Entity, string[]>> {
  const out = {} as Record<Entity, string[]>;
  for (const e of ENTITIES) out[e] = await idsOf(tenantId, e);
  return out;
}
/** a hash of every column of every row of every part-1 table: it changes when any value of any row changes */
async function fingerprint(tenantId: string): Promise<Record<Entity, string>> {
  const out = {} as Record<Entity, string>;
  for (const e of ENTITIES) {
    const def = PART1[e];
    const r = await root.query(
      `select coalesce(md5(string_agg(row_to_json(t)::text, ',' order by ${def.key})), 'empty') as h
         from ${def.table} t where t.tenant_id = $1`,
      [tenantId],
    );
    out[e] = r.rows[0].h as string;
  }
  return out;
}
const n = async (sqlText: string, args: unknown[]): Promise<number> =>
  Number((await root.query(sqlText, args)).rows[0].n);
const feedCount = (tenantId: string, where = 'true') =>
  n(`select count(*)::int as n from platform.change_entry where tenant_id = $1 and ${where}`, [tenantId]);
const events = (tenantId: string) =>
  n('select count(*)::int as n from platform.business_event where tenant_id = $1', [tenantId]);
const outbox = (tenantId: string) =>
  n('select count(*)::int as n from inbound.message_outbox where tenant_id = $1', [tenantId]);
/**
 * every work item except the feed sequencer's own (every change entry queues one) and, since M11-13, the derived-data
 * rebuilds a restore queues (search rows, field index, reporting, the Unite sweep): neither sends nor automates anything
 */
const QUIET_KINDS = ['platform.feed_sequence', ...RESTORE_REBUILDS.flatMap((r) => [...r.kinds])];
const work = (tenantId: string) =>
  n('select count(*)::int as n from platform.work_item where tenant_id = $1 and kind <> all($2)', [
    tenantId,
    QUIET_KINDS,
  ]);
const marker = async (tenantId: string) =>
  (
    await root.query('select last_restore_at, last_restore_export from platform.tenant where id = $1', [
      tenantId,
    ])
  ).rows[0] as { last_restore_at: Date | null; last_restore_export: string | null };

/** deletes the contacts and everything that belongs to them (their own points, links, consents, tags, relationships) */
async function wipeContacts(tenantId: string, contactIds: string[]): Promise<void> {
  const c = [tenantId, contactIds];
  const points = (
    await wipe.query(
      `select contact_point_id as id from contact.contact_point_link where tenant_id = $1 and contact_id = any($2)
       union select contact_point_id from contact.consent where tenant_id = $1 and contact_id = any($2)`,
      c,
    )
  ).rows.map((r: { id: string }) => r.id);
  for (const stmt of [
    'delete from company.company_contact where tenant_id = $1 and contact_id = any($2)',
    'delete from contact.contact_tag where tenant_id = $1 and contact_id = any($2)',
    'delete from contact.consent where tenant_id = $1 and contact_id = any($2)',
    'delete from contact.relationship where tenant_id = $1 and (from_contact_id = any($2) or to_contact_id = any($2))',
    'delete from contact.contact_point_link where tenant_id = $1 and contact_id = any($2)',
  ])
    await wipe.query(stmt, c);
  await wipe.query('delete from contact.contact_point where tenant_id = $1 and id = any($2)', [
    tenantId,
    points,
  ]);
  await wipe.query('delete from contact.contact where tenant_id = $1 and id = any($2)', [
    tenantId,
    contactIds,
  ]);
}

const ALL = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const erase = (tenantId: string, contactId: string) =>
  t.db.withTenant(tenantId, (tx) => eraseContact(ctxOf(tx), contactId, { keys: ERASURE_KEYS, grants: ALL }));

async function refusedWith(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RestoreRefused);
    return (e as RestoreRefused).code;
  }
  throw new Error('the restore was not refused');
}

// ====================================================================================================================
describe('criterion 1: export -> move into an empty tenant gives the same counts and the same ids', () => {
  it("a dry run writes nothing; the move then loads configuration, contacts and companies: per entity the count equals the manifest's and the source's, the ids are the source's, the marker is set", async () => {
    const s = await world('move');
    const { id, manifest } = await takeExport(s);
    const target = await emptyTarget('move');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)
    const before = await allIds(target.tenantId);
    const sourceBefore = await fingerprint(s.tenantId);

    // dry run: counts only, no write at all
    const dry = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: false,
    });
    expect(await allIds(target.tenantId)).toEqual(before);
    expect((await marker(target.tenantId)).last_restore_export).toBeNull();
    expect(dry.skippedErasedIds).toBe(0);

    const report = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    const source = await allIds(s.tenantId);
    const after = await allIds(target.tenantId);
    for (const e of ENTITIES) {
      expect(source[e].length, `the source has ${e}`).toBeGreaterThan(0); // not vacuous
      expect(report.perEntity[e], `restored ${e}`).toBe(manifestRows(manifest, e));
      expect(dry.perEntity[e], `dry run counted ${e}`).toBe(manifestRows(manifest, e));
      expect(manifestRows(manifest, e), `manifest ${e}`).toBe(source[e].length);
      // the same stable ids: every id of the source is in the target (the target's own Location stays beside them)
      for (const key of source[e]) expect(after[e], `${e} ${key}`).toContain(key);
      if (e !== 'locations') expect(after[e]).toEqual(source[e]); // nothing else crept in
    }
    expect(report.skippedErasedIds).toBe(0);
    // the contacts keep their values and their place in the source's Location; the target has them only under ITS tenant
    const names = (
      await root.query('select name from contact.contact where tenant_id = $1 order by name', [
        target.tenantId,
      ])
    ).rows.map((r: { name: string }) => r.name);
    expect(names).toEqual([...s.contactNames].sort());
    const phones = (
      await root.query('select value from contact.contact_point where tenant_id = $1 order by value', [
        target.tenantId,
      ])
    ).rows.map((r: { value: string }) => r.value);
    expect(phones).toEqual([...s.phones].sort());
    // the source is untouched by the move
    expect(await fingerprint(s.tenantId)).toEqual(sourceBefore);
    // the marker on the target (the source is not restored)
    const m = await marker(target.tenantId);
    expect(m.last_restore_export).toBe(id);
    expect(m.last_restore_at?.getTime()).toBe(clock.now().getTime());
    expect((await marker(s.tenantId)).last_restore_export).toBeNull();
    // audited with ids and counts only (no name, no number)
    const audits = (
      await root.query(
        "select data::text as data from platform.audit_log where tenant_id = $1 and action = 'tenant.restored'",
        [target.tenantId],
      )
    ).rows as { data: string }[];
    expect(audits.length).toBeGreaterThanOrEqual(1);
    for (const a of audits) for (const v of [...s.contactNames, ...s.phones]) expect(a.data).not.toContain(v);
  });
});

// ====================================================================================================================
describe('restore into the same tenant', () => {
  it('contacts deleted after the export come back with the same ids and their owned rows; an erased contact stays erased and is counted; the marker is set', async () => {
    const s = await world('inplace');
    const { id, manifest } = await takeExport(s);
    const idsBefore = await allIds(s.tenantId);
    const [, , lost, erased] = s.contactIds as [string, string, string, string];
    await wipeContacts(s.tenantId, [lost]); // the disaster
    await erase(s.tenantId, erased); // a person erased after the export: the ledger wins over the export
    await drain(); // the erasure's own follow-up work removes the owned rows before maintenance holds it
    expect((await idsOf(s.tenantId, 'contacts')).length).toBe(idsBefore.contacts.length - 1);
    await maintenance(s.tenantId);

    const report = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    const after = await allIds(s.tenantId);
    // the lost contact is back under the same id, with its own point, link, consent, tag and relationship
    expect(after.contacts).toContain(lost);
    expect(after.contact_points).toContain(s.pointIds[2]);
    expect(
      (
        await root.query('select name from contact.contact where tenant_id = $1 and id = $2', [
          s.tenantId,
          lost,
        ])
      ).rows[0].name,
    ).toBe(s.contactNames[2]);
    for (const e of ['contact_point_links', 'contact_tags'] as const)
      expect(
        after[e].filter((k) => k.includes(lost)),
        e,
      ).toHaveLength(1);
    expect(
      await n('select count(*)::int as n from contact.consent where tenant_id = $1 and contact_id = $2', [
        s.tenantId,
        lost,
      ]),
    ).toBe(1);
    // the erased contact is not written back: the row stays erased, no value of the person returns, one id counted
    const row = (
      await root.query('select status, name from contact.contact where tenant_id = $1 and id = $2', [
        s.tenantId,
        erased,
      ])
    ).rows[0] as { status: string; name: string };
    expect(row.status).toBe('erased');
    expect(row.name).not.toBe(s.contactNames[3]);
    expect(
      await n('select count(*)::int as n from contact.contact_point where tenant_id = $1 and value = $2', [
        s.tenantId,
        s.phones[3],
      ]),
    ).toBe(0);
    expect(report.skippedErasedIds).toBe(1);
    expect(JSON.stringify(report)).not.toContain(s.contactNames[3] as string);
    expect(JSON.stringify(report)).not.toContain(s.phones[3] as string);
    expect(report.perEntity.contacts).toBeLessThanOrEqual(manifestRows(manifest, 'contacts') - 1);
    // the marker
    const m = await marker(s.tenantId);
    expect(m.last_restore_export).toBe(id);
    expect(m.last_restore_at?.getTime()).toBe(clock.now().getTime());
    // the rows that were never lost are the export's own, and the tenant's other contacts are all still there
    for (const key of idsBefore.contacts.filter((k) => k !== erased)) expect(after.contacts).toContain(key);
  });
});

// ====================================================================================================================
describe('criterion 1: an erased id is skipped (the live erasure ledger wins over the export)', () => {
  it('a contact erased in the source after the export is not moved: none of its rows or values reach the target, only its id is counted, the rest moves', async () => {
    const s = await world('erasedmove');
    const { id, manifest } = await takeExport(s);
    const erased = s.contactIds[3] as string;
    await erase(s.tenantId, erased);
    const target = await emptyTarget('erasedmove');
    await drain(); // the erasure's own follow-up work, before the source is held
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)

    const report = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    expect(report.skippedErasedIds).toBe(1);
    const after = await allIds(target.tenantId);
    expect(after.contacts).toHaveLength(manifestRows(manifest, 'contacts') - 1);
    expect(after.contacts).not.toContain(erased);
    expect(after.contacts).toContain(s.contactIds[0]); // not vacuous: the live ones moved
    expect(after.contact_points).not.toContain(s.pointIds[3]);
    expect(after.contact_points).toContain(s.pointIds[0]);
    for (const e of ['contact_point_links', 'contact_tags', 'company_contacts'] as const) {
      expect(
        after[e].filter((k) => k.includes(erased)),
        `${e} of the erased contact`,
      ).toHaveLength(0);
      expect(after[e].length, `${e} of the live ones`).toBeGreaterThan(0);
    }
    expect(
      await n('select count(*)::int as n from contact.consent where tenant_id = $1 and contact_id = $2', [
        target.tenantId,
        erased,
      ]),
    ).toBe(0);
    expect(
      await n(
        'select count(*)::int as n from contact.relationship where tenant_id = $1 and (from_contact_id = $2 or to_contact_id = $2)',
        [target.tenantId, erased],
      ),
    ).toBe(0);
    // no value of the erased person anywhere in the target's contact data
    const dump = (
      await root.query(
        `select (select coalesce(string_agg(name, ','), '') from contact.contact where tenant_id = $1)
             || (select coalesce(string_agg(value, ','), '') from contact.contact_point where tenant_id = $1) as text`,
        [target.tenantId],
      )
    ).rows[0].text as string;
    expect(dump).not.toContain(s.contactNames[3] as string);
    expect(dump).not.toContain(s.phones[3] as string);
    expect(dump).toContain(s.contactNames[0] as string);
    // the report holds a number, never an id or a value
    expect(typeof report.skippedErasedIds).toBe('number');
    expect(JSON.stringify(report)).not.toContain(erased);
  });
});

// ====================================================================================================================
describe('criterion 2: no business event, no sending or automation work item, and origin `restore` in the feed', () => {
  it('a move and a restore create no business event, no outbox row and no work item (the feed sequencer apart); every restored contact, company, consent and relationship has a feed entry with origin restore, and nothing else is in the target feed', async () => {
    const s = await world('quiet');
    const { id } = await takeExport(s);
    const target = await emptyTarget('quiet');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)
    const feedBefore = await feedCount(target.tenantId);
    const watch = [s.tenantId, target.tenantId];
    const before = await Promise.all(
      watch.map(async (x) => [await events(x), await outbox(x), await work(x)]),
    );

    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    await undoMove(s.tenantId, target.tenantId);
    await wipeContacts(s.tenantId, [s.contactIds[2] as string]);
    await maintenance(s.tenantId);
    // M12-10: a restore in place keeps the feed: same id, same numbers, every old entry; so clients' cursors stay good
    const feedOf = async () =>
      (
        await root.query(
          `select f.feed_id, f.last_seq, f.purged_through_seq,
                  (select md5(string_agg(c.id::text || ':' || coalesce(c.seq::text, ''), ',' order by c.id))
                     from platform.change_entry c where c.tenant_id = f.tenant_id and c.id = any($2)) as entries
             from platform.feed_state f where f.tenant_id = $1`,
          [s.tenantId, oldEntries],
        )
      ).rows[0];
    const oldEntries = (
      await root.query('select id from platform.change_entry where tenant_id = $1', [s.tenantId])
    ).rows.map((r: { id: string }) => r.id);
    expect(oldEntries.length).toBeGreaterThan(0);
    const feedState = await feedOf();
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await feedOf()).toEqual(feedState);

    const afterCounts = await Promise.all(
      watch.map(async (x) => [await events(x), await outbox(x), await work(x)]),
    );
    // the wipe does not touch the counters, and the restore adds none: equal to the start
    expect(afterCounts).toEqual(before);

    // the feed of the target: every entry is a restore, and every restored record of a feed entity type is in it
    expect(feedBefore).toBe(0); // not vacuous: the target started with an empty feed
    expect(await feedCount(target.tenantId, "origin <> 'restore'")).toBe(0);
    const entries = (
      await root.query(
        'select entity_type, entity_id from platform.change_entry where tenant_id = $1 and origin = $2',
        [target.tenantId, 'restore'],
      )
    ).rows as { entity_type: string; entity_id: string }[];
    const fed = (type: string) =>
      new Set(entries.filter((e) => e.entity_type === type).map((e) => e.entity_id));
    const sourceIds = await allIds(s.tenantId);
    for (const key of sourceIds.contacts) expect(fed('contact'), `contact ${key}`).toContain(key);
    for (const key of sourceIds.companies) expect(fed('company'), `company ${key}`).toContain(key);
    for (const key of sourceIds.consents) expect(fed('consent'), `consent ${key}`).toContain(key);
    for (const key of sourceIds.relationships)
      expect(fed('relationship'), `relationship ${key}`).toContain(key);
    // the in-place restore wrote origin restore too (the lost contact is in the source's feed as a restore)
    expect(
      await feedCount(
        s.tenantId,
        `origin = 'restore' and entity_type = 'contact' and entity_id = '${s.contactIds[2]}'`,
      ),
    ).toBeGreaterThanOrEqual(1);
  });
});

// ====================================================================================================================
describe('a restore needs the target in maintenance', () => {
  it('restore into an active tenant and a move into an active tenant are refused and write nothing; the same calls work once the target is in maintenance', async () => {
    const s = await world('mode');
    const { id } = await takeExport(s);
    const lost = s.contactIds[2] as string;
    await wipeContacts(s.tenantId, [lost]);
    const target = await emptyTarget('mode', { maintenance: false }); // active, mode normal

    // in place, the tenant is active
    const inPlace = await fingerprint(s.tenantId);
    expect(
      await refusedWith(restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true })),
    ).toBe('not_in_maintenance');
    expect(await fingerprint(s.tenantId)).toEqual(inPlace);
    expect((await marker(s.tenantId)).last_restore_export).toBeNull();
    await maintenance(s.tenantId); // the source is held now: only the target's mode can refuse
    // a move, the target is active
    const empty = await fingerprint(target.tenantId);
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: target.tenantId,
          confirm: true,
        }),
      ),
    ).toBe('not_in_maintenance');
    expect(await fingerprint(target.tenantId)).toEqual(empty);
    expect((await marker(target.tenantId)).last_restore_export).toBeNull();

    // the control: the refusal was the mode, nothing else
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await idsOf(s.tenantId, 'contacts')).toContain(lost);
    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    expect((await idsOf(target.tenantId, 'contacts')).length).toBeGreaterThan(0);
    // and back to normal, the tenant is refused again (the mode is read each time, not remembered)
    await normal(s.tenantId);
    expect(
      await refusedWith(restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true })),
    ).toBe('not_in_maintenance');
  });
});

// ====================================================================================================================
describe('a deleted (tombstoned) tenant is refused', () => {
  it('a deleted source, a deleted target and a deleted tenant restored in place are all refused with tenant_deleted and write nothing; moving a tenant onto itself is refused', async () => {
    const s = await world('tomb');
    const { id } = await takeExport(s);
    const target = await emptyTarget('tomb');
    const goodTarget = await emptyTarget('tomb-good');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)

    // the control: the same move into the other, live target works
    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: goodTarget.tenantId,
      confirm: true,
    });
    expect((await idsOf(goodTarget.tenantId, 'contacts')).length).toBeGreaterThan(0);

    const empty = await fingerprint(target.tenantId);
    // a deleted target
    await tombstone(target.tenantId);
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: target.tenantId,
          confirm: true,
        }),
      ),
    ).toBe('tenant_deleted');
    expect(await fingerprint(target.tenantId)).toEqual(empty);
    // a deleted tenant restored in place
    expect(
      await refusedWith(restoreTenant(deps(), { tenantId: target.tenantId, exportId: id, confirm: true })),
    ).toBe('tenant_deleted');
    // a deleted source
    const live = await emptyTarget('tomb-live');
    await tombstone(s.tenantId);
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: live.tenantId,
          confirm: true,
        }),
      ),
    ).toBe('tenant_deleted');
    expect((await idsOf(live.tenantId, 'contacts')).length).toBe(0);
    // a tenant onto itself (a clone of its own rows is not a move)
    const other = await world('tomb-self');
    const otherExport = await takeExport(other);
    await maintenance(other.tenantId);
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: other.tenantId,
          exportId: otherExport.id,
          toTenantId: other.tenantId,
          confirm: true,
        }),
      ),
    ).toBe('same_tenant');
  });
});

// ====================================================================================================================
describe('a changed export is refused before any write', () => {
  it('a file with a changed value (same row count), a file with an extra line, and a manifest of a newer schema each refuse the move with nothing written; the untouched export then moves', async () => {
    const s = await world('tamper');
    const { id } = await takeExport(s);
    const target = await emptyTarget('tamper');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)
    const empty = await fingerprint(target.tenantId);
    const move = () =>
      moveTenant(deps(), {
        fromTenantId: s.tenantId,
        exportId: id,
        toTenantId: target.tenantId,
        confirm: true,
      });
    const refusedAndEmpty = async (code: string) => {
      expect(await refusedWith(move())).toBe(code);
      // nothing at all was written: not the configuration that is checked first, not the companies that come last
      expect(await fingerprint(target.tenantId)).toEqual(empty);
      expect(await feedCount(target.tenantId)).toBe(0);
      expect((await marker(target.tenantId)).last_restore_export).toBeNull();
    };
    const key = await exportFileKey(files, s.tenantId, id, 'contacts.jsonl');
    const original = await files.get(s.tenantId, key);
    const put = async (bytes: Buffer) => {
      await files.delete(s.tenantId, key);
      await files.put(s.tenantId, key, bytes);
    };

    // 1. a value changed, the same number of lines: only the checksum can tell
    await put(
      Buffer.from(original.toString('utf8').replace(s.contactNames[0] as string, 'Forged Name'), 'utf8'),
    );
    await refusedAndEmpty('export_mismatch');
    // 2. a line added: the row count and the checksum differ
    await put(
      Buffer.concat([original, Buffer.from(`${JSON.stringify({ id: uuidv7(), name: 'Forged' })}\n`)]),
    );
    await refusedAndEmpty('export_mismatch');
    // 3. a file taken away
    await files.delete(s.tenantId, key);
    await refusedAndEmpty('export_mismatch');
    // 4. a manifest of a newer schema than this build (row and file both say so: the refusal does not depend on which is read)
    await files.put(s.tenantId, key, original);
    const manifestKey = await exportFileKey(files, s.tenantId, id, 'manifest.json');
    const manifestFile = JSON.parse((await files.get(s.tenantId, manifestKey)).toString('utf8')) as Record<
      string,
      unknown
    >;
    const newer = { ...manifestFile, schema_version: Number(manifestFile.schema_version) + 1000 };
    await files.delete(s.tenantId, manifestKey);
    await files.put(s.tenantId, manifestKey, Buffer.from(JSON.stringify(newer)));
    await root.query(
      "update platform.tenant_export set manifest = jsonb_set(manifest, '{schema_version}', to_jsonb($2::int)) where id = $1",
      [id, newer.schema_version],
    );
    await refusedAndEmpty('restore_schema_newer');

    // the control: put the original manifest back and the same export moves
    await files.delete(s.tenantId, manifestKey);
    await files.put(s.tenantId, manifestKey, Buffer.from(JSON.stringify(manifestFile)));
    await root.query(
      "update platform.tenant_export set manifest = jsonb_set(manifest, '{schema_version}', to_jsonb($2::int)) where id = $1",
      [id, manifestFile.schema_version],
    );
    const report = await move();
    expect(report.perEntity.contacts).toBe(s.contactIds.length);
    expect((await idsOf(target.tenantId, 'contacts')).length).toBe(s.contactIds.length);
  });
});

// ====================================================================================================================
describe('a second run changes nothing', () => {
  it('moving the same export again, and restoring it again in place, leave every row, the feed entities and the counters as they were', async () => {
    const s = await world('twice');
    const { id } = await takeExport(s);
    const target = await emptyTarget('twice');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)
    const run = () =>
      moveTenant(deps(), {
        fromTenantId: s.tenantId,
        exportId: id,
        toTenantId: target.tenantId,
        confirm: true,
      });
    const first = await run();
    const afterFirst = await fingerprint(target.tenantId);
    const entities = (
      await root.query(
        'select count(distinct (entity_type, entity_id))::int as n from platform.change_entry where tenant_id = $1',
        [target.tenantId],
      )
    ).rows[0].n as number;
    const feedRows = async () =>
      (
        await root.query('select count(*)::int as n from platform.change_entry where tenant_id = $1', [
          target.tenantId,
        ])
      ).rows[0].n as number;
    const entriesAfterFirst = await feedRows();
    const counters = [
      await events(target.tenantId),
      await outbox(target.tenantId),
      await work(target.tenantId),
    ];

    const second = await run();
    expect(await fingerprint(target.tenantId)).toEqual(afterFirst);
    expect(
      (
        await root.query(
          'select count(distinct (entity_type, entity_id))::int as n from platform.change_entry where tenant_id = $1',
          [target.tenantId],
        )
      ).rows[0].n,
    ).toBe(entities);
    // and not even a duplicate entry: a second run writes no feed row at all
    expect(await feedRows()).toBe(entriesAfterFirst);
    expect([
      await events(target.tenantId),
      await outbox(target.tenantId),
      await work(target.tenantId),
    ]).toEqual(counters);
    expect(second.skippedErasedIds).toBe(first.skippedErasedIds);
    // not vacuous: the first run did write the rows the second one left alone
    expect(first.perEntity.contacts).toBe(s.contactIds.length);

    // the same in place: a restore of an untouched tenant (nothing was lost) changes no row
    await undoMove(s.tenantId, target.tenantId);
    await maintenance(s.tenantId);
    const sourceFingerprint = await fingerprint(s.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await fingerprint(s.tenantId)).toEqual(sourceFingerprint);
  });
});

// ====================================================================================================================
describe("isolation: a third tenant, and another tenant's export", () => {
  it("a third tenant's rows, feed and work are untouched by a move and a restore, and it still sees its own data; the target sees only the source's data; an export of another tenant answers as unknown", async () => {
    const s = await world('iso-s');
    const third = await world('iso-third'); // not involved in any call below
    const thirdExport = await takeExport(third);
    const { id } = await takeExport(s);
    const target = await emptyTarget('iso');
    await maintenance(s.tenantId); // a move needs a source that no longer takes writes (source_live otherwise)
    const thirdRows = await fingerprint(third.tenantId);
    const thirdIds = await allIds(third.tenantId);
    const thirdCounters = [
      await feedCount(third.tenantId),
      await events(third.tenantId),
      await outbox(third.tenantId),
      await work(third.tenantId),
      await n('select count(*)::int as n from platform.tenant_export where tenant_id = $1', [third.tenantId]),
    ];

    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    await undoMove(s.tenantId, target.tenantId);
    await wipeContacts(s.tenantId, [s.contactIds[1] as string]);
    await maintenance(s.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });

    // the third tenant: every row, the feed, the work and its marker as they were
    expect(await fingerprint(third.tenantId)).toEqual(thirdRows);
    expect([
      await feedCount(third.tenantId),
      await events(third.tenantId),
      await outbox(third.tenantId),
      await work(third.tenantId),
      await n('select count(*)::int as n from platform.tenant_export where tenant_id = $1', [third.tenantId]),
    ]).toEqual(thirdCounters);
    expect((await marker(third.tenantId)).last_restore_export).toBeNull();
    // ... and it can still read its own contacts (not a pass by seeing nothing), as can the target its own
    const readable = (tenantId: string) =>
      t.db.withTenant(tenantId, async (tx) =>
        (await tx.db.selectFrom('contact.contact').select('id').execute()).map((r) => r.id as string),
      );
    expect((await readable(third.tenantId)).sort()).toEqual(thirdIds.contacts);
    const targetSees = await readable(target.tenantId);
    expect(targetSees.length).toBe(s.contactIds.length);
    for (const key of thirdIds.contacts) expect(targetSees).not.toContain(key);
    // no row of the source or the target carries the third tenant's ids
    for (const key of thirdIds.contacts) {
      expect(await idsOf(target.tenantId, 'contacts')).not.toContain(key);
      expect(await idsOf(s.tenantId, 'contacts')).not.toContain(key);
    }

    // another tenant's export is unknown to the tenant that asks: in place and as the source of a move
    const fresh = await emptyTarget('iso-fresh'); // the first target's move was cancelled: nothing may be loaded there
    const moved = await fingerprint(target.tenantId);
    expect(
      await refusedWith(
        restoreTenant(deps(), { tenantId: s.tenantId, exportId: thirdExport.id, confirm: true }),
      ),
    ).toBe('export_not_found');
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: thirdExport.id,
          toTenantId: fresh.tenantId,
          confirm: true,
        }),
      ),
    ).toBe('export_not_found');
    expect(
      await refusedWith(restoreTenant(deps(), { tenantId: s.tenantId, exportId: uuidv7(), confirm: true })),
    ).toBe(
      'export_not_found', // the identical answer for an id nobody has
    );
    expect(await fingerprint(target.tenantId)).toEqual(moved);
    expect(await idsOf(fresh.tenantId, 'contacts')).toHaveLength(0);
    expect(await fingerprint(third.tenantId)).toEqual(thirdRows);
  });
});

// ====================================================================================================================
// Isolation review of M11-12: the findings the first tests did not cover.

/** Writes `name` of an export again with the rows `change` returns and signs it anew: the manifest file and the export row
 * carry the new row count, byte count and SHA-256, so the checksum check passes. Returns what puts everything back. */
async function resign(
  tenantId: string,
  exportId: string,
  entity: string,
  change: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
): Promise<() => Promise<void>> {
  const name = `${entity}.jsonl`;
  const fileKey = await exportFileKey(files, tenantId, exportId, name);
  const manifestKey = await exportFileKey(files, tenantId, exportId, 'manifest.json');
  const originalFile = await files.get(tenantId, fileKey);
  const originalManifest = await files.get(tenantId, manifestKey);
  const manifest = JSON.parse(originalManifest.toString('utf8')) as ExportManifest;
  const rows = originalFile
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const body = Buffer.from(
    `${change(rows)
      .map((r) => JSON.stringify(r))
      .join('\n')}\n`,
    'utf8',
  );
  const signed: ExportManifest = {
    ...manifest,
    files: manifest.files.map((f) =>
      f.name === name
        ? {
            ...f,
            rows: body.toString('utf8').split('\n').filter(Boolean).length,
            bytes: body.length,
            sha256: createHash('sha256').update(body).digest('hex'),
          }
        : f,
    ),
  };
  const writeBoth = async (file: Buffer, m: ExportManifest, manifestBytes: Buffer) => {
    await files.delete(tenantId, fileKey);
    await files.put(tenantId, fileKey, file);
    await files.delete(tenantId, manifestKey);
    await files.put(tenantId, manifestKey, manifestBytes);
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
  };
  await writeBoth(body, signed, Buffer.from(JSON.stringify(signed)));
  return () => writeBoth(originalFile, manifest, originalManifest);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** everything a thrown error shows, however it is printed */
const shown = (e: unknown): string =>
  `${(e as Error).message}\n${inspect(e, { depth: 8 })}\n${JSON.stringify(e)}`;

describe('review (a): the tenant changes state while a restore runs', () => {
  it('maintenance ended after the first batch: the run refuses not_in_maintenance, writes nothing after the change and sets no marker', async () => {
    const s = await world('midrun');
    const { id } = await takeExport(s);
    await maintenance(s.tenantId);
    const target = await emptyTarget('midrun');
    let fired = 0;
    // the one seam the tool has: the sinks. The first sink that loads rows ends the maintenance right after its batch.
    const sinks: RestoreSink[] = RESTORE_SINKS.map((sink) => ({
      ...sink,
      async load(tx, rows, ctx) {
        const result = await sink.load(tx, rows, ctx);
        if (rows.length > 0 && fired++ === 0) {
          // another connection, committed as soon as the batch lets go of the tenant row (or after 300 ms at the latest)
          await Promise.race([normal(target.tenantId), sleep(300)]);
        }
        return result;
      },
    }));
    expect(
      await refusedWith(
        moveTenant(
          { ...deps(), sinks, batchSize: 1 },
          { fromTenantId: s.tenantId, exportId: id, toTenantId: target.tenantId, confirm: true },
        ),
      ),
    ).toBe('not_in_maintenance');
    expect(fired).toBeGreaterThanOrEqual(1);
    await sleep(350); // the pending state change has landed
    expect(await idsOf(target.tenantId, 'contacts')).toHaveLength(0); // everything after the first batch is missing
    expect(await idsOf(target.tenantId, 'companies')).toHaveLength(0);
    expect(await idsOf(target.tenantId, 'consents')).toHaveLength(0);
    expect((await marker(target.tenantId)).last_restore_export).toBeNull();
    expect(
      await n(
        "select count(*)::int as n from platform.audit_log where tenant_id = $1 and action = 'tenant.restored'",
        [target.tenantId],
      ),
    ).toBe(0);
    // M12-02a: a target that was opened gets nothing more, also when it is back in maintenance
    await maintenance(target.tenantId);
    const again = (to: string) =>
      moveTenant(
        { ...deps(), batchSize: 1 },
        { fromTenantId: s.tenantId, exportId: id, toTenantId: to, confirm: true },
      );
    expect(await refusedWith(again(target.tenantId))).toBe('target_opened');
    expect(await idsOf(target.tenantId, 'contacts')).toHaveLength(0);
    // control: the same export with the maintenance left alone runs through in batches of one. Only a superuser can open a
    // half loaded target as this test did, so the source's mark is taken off the same way
    await root.query(
      'update platform.tenant set moved_out_at = null, moved_to = null, moved_target_changes = null where id = $1',
      [s.tenantId],
    );
    const fresh = await emptyTarget('midrun-fresh');
    expect((await again(fresh.tenantId)).perEntity.contacts).toBe(s.contactIds.length);
    expect((await marker(fresh.tenantId)).last_restore_export).toBe(id);
  });
});

describe('review (b): a move needs a source that is no longer live', () => {
  it('a source that is active in normal mode is refused source_live and nothing is written; once it is in maintenance the same move works', async () => {
    const s = await world('live');
    const { id } = await takeExport(s);
    const target = await emptyTarget('live');
    const empty = await fingerprint(target.tenantId);
    const move = () =>
      moveTenant(deps(), {
        fromTenantId: s.tenantId,
        exportId: id,
        toTenantId: target.tenantId,
        confirm: true,
      });
    expect(await refusedWith(move())).toBe('source_live');
    expect(await fingerprint(target.tenantId)).toEqual(empty);
    expect(await feedCount(target.tenantId)).toBe(0);
    expect((await marker(target.tenantId)).last_restore_export).toBeNull();
    // a dry run is refused alike (it is the same check)
    expect(
      await refusedWith(
        moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: target.tenantId,
          confirm: false,
        }),
      ),
    ).toBe('source_live');
    await maintenance(s.tenantId);
    expect((await move()).perEntity.contacts).toBe(s.contactIds.length);
  });

  it('M12-02a: a suspended source is refused source_suspended (its reminders still go out), dry run and confirmed, and nothing is written in either tenant', async () => {
    const s = await world('susp-source');
    const { id } = await takeExport(s);
    const target = await emptyTarget('susp-source');
    await root.query("update platform.tenant set state = 'suspended', suspended_at = $1 where id = $2", [
      clock.now(),
      s.tenantId,
    ]);
    const before = { source: await fingerprint(s.tenantId), target: await fingerprint(target.tenantId) };
    for (const confirm of [false, true])
      expect(
        await refusedWith(
          moveTenant(deps(), {
            fromTenantId: s.tenantId,
            exportId: id,
            toTenantId: target.tenantId,
            confirm,
          }),
        ),
        `confirm ${confirm}`,
      ).toBe('source_suspended');
    expect(await fingerprint(s.tenantId)).toEqual(before.source);
    expect(await fingerprint(target.tenantId)).toEqual(before.target);
    expect((await marker(target.tenantId)).last_restore_export).toBeNull();
  });
});

describe('review (c): a load error carries no value', () => {
  it('a value that breaks a check constraint (the checksum re-signed) gives load_failed with no name, number or value in the message, the printed error or its JSON', async () => {
    const s = await world('badvalue');
    const { id } = await takeExport(s);
    await maintenance(s.tenantId);
    const secrets = [...s.contactNames, ...s.phones, 'bogus_status'];
    const cases: [string, (rows: Record<string, unknown>[]) => Record<string, unknown>[]][] = [
      // the failing row of the database's own message would hold the contact's name
      ['contacts', (rows) => rows.map((r, i) => (i === 0 ? { ...r, status: 'bogus_status' } : r))],
      // ... and here the contact's phone number (an e-mail kind with a phone value breaks the check)
      ['contact_points', (rows) => rows.map((r, i) => (i === 0 ? { ...r, kind: 'email' } : r))],
    ];
    for (const [entity, change] of cases) {
      const target = await emptyTarget(`badvalue-${entity}`);
      const undo = await resign(s.tenantId, id, entity, change);
      let seen: unknown;
      try {
        await moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: target.tenantId,
          confirm: true,
        });
      } catch (e) {
        seen = e;
      }
      expect(seen, `${entity}: refused`).toBeInstanceOf(RestoreRefused);
      expect((seen as RestoreRefused).code, entity).toBe('load_failed');
      const text = shown(seen);
      for (const v of secrets) expect(text, `${entity}: the error shows ${v}`).not.toContain(v);
      expect((await marker(target.tenantId)).last_restore_export, entity).toBeNull();
      expect(await idsOf(target.tenantId, 'contacts'), entity).toHaveLength(0);
      await undoMove(s.tenantId, target.tenantId); // the source is marked even when the load failed
      await undo();
    }
    // control: the untouched export moves, so the refusals above were the corrupt values and nothing else
    const good = await emptyTarget('badvalue-good');
    const report = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: good.tenantId,
      confirm: true,
    });
    expect(report.perEntity.contacts).toBe(s.contactIds.length);
  });
});

describe("review (d): a row of the file cannot reach another tenant's data or name its ids", () => {
  it("a row with a tenant_id column, a link naming another tenant's contact and a contact in another tenant's Location are refused or left out: none reaches the target and the other tenant is unchanged", async () => {
    const s = await world('fk-s');
    const other = await world('fk-other');
    const { id } = await takeExport(s);
    await maintenance(s.tenantId);
    const otherRows = await fingerprint(other.tenantId);
    const otherContact = other.contactIds[0] as string;
    const otherLocation = other.tenant.locationIds[0] as string;
    const injected = uuidv7();
    const cases: [string, string, number, (rows: Record<string, unknown>[]) => Record<string, unknown>[]][] =
      [
        [
          'a contact row that names the other tenant in a tenant_id column',
          'contacts',
          s.contactIds.length, // the four real ones at most: the injected fifth is never written
          (rows) => [
            ...rows,
            { ...(rows[0] as object), id: injected, name: 'Injected Person', tenant_id: other.tenantId },
          ],
        ],
        [
          "a link row naming the other tenant's contact",
          'contact_point_links',
          s.contactIds.length - 1,
          (rows) => rows.map((r, i) => (i === 0 ? { ...r, contact_id: otherContact } : r)),
        ],
        [
          "a contact placed in the other tenant's Location",
          'contacts',
          s.contactIds.length - 1,
          (rows) => rows.map((r, i) => (i === 0 ? { ...r, location_id: otherLocation } : r)),
        ],
      ];
    for (const [label, entity, mostWritten, change] of cases) {
      const target = await emptyTarget('fk');
      const undo = await resign(s.tenantId, id, entity, change);
      let report: Awaited<ReturnType<typeof moveTenant>> | undefined;
      try {
        report = await moveTenant(deps(), {
          fromTenantId: s.tenantId,
          exportId: id,
          toTenantId: target.tenantId,
          confirm: true,
        });
      } catch (e) {
        expect(e, label).toBeInstanceOf(RestoreRefused); // refused is as good as left out
      }
      const rows = await allIds(target.tenantId);
      expect(rows.contacts, label).not.toContain(injected);
      expect(
        await n("select count(*)::int as n from contact.contact where name = 'Injected Person'", []),
        label,
      ).toBe(0);
      for (const key of rows.contact_point_links) expect(key, label).not.toContain(otherContact);
      expect(
        await n('select count(*)::int as n from contact.contact where tenant_id = $1 and location_id = $2', [
          target.tenantId,
          otherLocation,
        ]),
        label,
      ).toBe(0);
      expect(
        await n('select count(*)::int as n from platform.location where tenant_id = $1 and id = $2', [
          target.tenantId,
          otherLocation,
        ]),
        label,
      ).toBe(0);
      // left out, never written: the poisoned row is not among the rows written
      if (report) expect(report.perEntity[entity] ?? 0, label).toBeLessThanOrEqual(mostWritten);
      // the other tenant: not one row changed, and it still sees its own contacts (not a pass by seeing nothing)
      expect(await fingerprint(other.tenantId), label).toEqual(otherRows);
      expect(await idsOf(other.tenantId, 'contacts'), label).toHaveLength(other.contactIds.length);
      await undo();
    }
  });
});

describe('review (e): who recorded it does not travel to another tenant', () => {
  it('on a move consent.recorded_by and relationship.created_by are null in the target; restored in place they are kept', async () => {
    const s = await world('who');
    const who = s.membershipId;
    // the source's people: a consent recorded by, and a relationship created by, a staff member
    await wipe.query('update contact.consent set recorded_by = $2 where tenant_id = $1', [s.tenantId, who]);
    await wipe.query('update contact.relationship set created_by = $2 where tenant_id = $1', [
      s.tenantId,
      who,
    ]);
    const { id } = await takeExport(s);
    await maintenance(s.tenantId);
    const target = await emptyTarget('who');
    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    const column = (tenantId: string, sqlText: string) =>
      root.query(sqlText, [tenantId]).then((r) => r.rows as { n: number; named: number }[]);
    const moved = await column(
      target.tenantId,
      `select (select count(*) from contact.consent where tenant_id = $1)::int as n,
              (select count(*) from contact.consent where tenant_id = $1 and recorded_by is not null)::int as named`,
    );
    expect(moved[0]?.n).toBe(s.contactIds.length); // not vacuous: the consents moved
    expect(moved[0]?.named).toBe(0);
    const movedRel = await column(
      target.tenantId,
      `select (select count(*) from contact.relationship where tenant_id = $1)::int as n,
              (select count(*) from contact.relationship where tenant_id = $1 and created_by is not null)::int as named`,
    );
    expect(movedRel[0]?.n).toBe(2);
    expect(movedRel[0]?.named).toBe(0);

    // in place the people are the same tenant's own: a lost contact comes back with its consent and relationship as they were
    const lost = s.contactIds[2] as string;
    await undoMove(s.tenantId, target.tenantId);
    await wipeContacts(s.tenantId, [lost]);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(
      await n(
        'select count(*)::int as n from contact.consent where tenant_id = $1 and contact_id = $2 and recorded_by = $3',
        [s.tenantId, lost, who],
      ),
    ).toBe(1);
    expect(
      await n(
        'select count(*)::int as n from contact.relationship where tenant_id = $1 and (from_contact_id = $2 or to_contact_id = $2) and created_by = $3',
        [s.tenantId, lost, who],
      ),
    ).toBe(1);
  });
});
