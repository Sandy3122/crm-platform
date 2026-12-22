// M11-13 (PADR-021, 030, 029; proof A5 (1)): restore and move, part 2 — every exported entity type, the derived data and
// the migration-origin writer. Written from the task's criteria (docs/build/TASKS-M11.md, M11-13) and the plan
// (.orchestration/M11-13/03-plan.md). Real PostgreSQL 18, the real files helper on a temporary folder, the real export
// work kind and worker pools; synthetic data only (.invalid addresses, invented names, phone range 97150778xxxx); time
// from the TestClock.
//
// Criteria (TASKS-M11.md, M11-13):
//   1. full round trip: every entity type's count matches (export -> move into an empty tenant -> export the target);
//   2. A5 (1): every restored row has a feed entry with origin `restore`; a migration-origin write has origin `migration`.
// Plus the plan's claims: the Unite confirmation sweep is queued after a restore; restoring a conversation sends nothing;
// audit rows are append-only (in place: same id; on a move: a derived id, the same on every run); role assignments come
// back in place and a move skips the source's people (report: invite again / reconnect); derived data (search rows, the
// typed field index, reporting, the service relationship projection) is rebuilt; a third tenant is untouched.
// Not covered: message bodies (not exported), booking resource links, occupancy and Unite booking links (not exported:
// a gap of the task), a real bucket, more than one batch of 500 rows (part 1 covers the batch loop).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RESTORE_REBUILDS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { createCompany, linkContact } from '../src/modules/company/index.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import {
  applyDataMigration,
  type DataMigrationStep,
  moveTenant,
  type RestoreReport,
  restoreTenant,
  useDataMigrations,
} from '../src/platform/restore/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view'];
/** the work kinds a restore may queue: the feed sequencer and the derived-data rebuilds, nothing else */
const ALLOWED_KINDS = ['platform.feed_sequence', ...new Set(RESTORE_REBUILDS.flatMap((r) => [...r.kinds]))];

/** Every entity type of part 2, its table and the SQL naming one row (the export's key). */
const PART2 = {
  inquiry_stages: { table: 'inquiry.stage', key: 't.id::text' },
  inquiry_lost_reasons: { table: 'inquiry.lost_reason', key: 't.id::text' },
  inquiry_sources: { table: 'inquiry.source', key: 't.id::text' },
  referrers: { table: 'inquiry.referrer', key: 't.id::text' },
  inquiries: { table: 'inquiry.inquiry', key: 't.id::text' },
  inquiry_stage_changes: { table: 'inquiry.stage_change', key: 't.id::text' },
  products: { table: 'deal.product', key: 't.id::text' },
  deals: { table: 'deal.deal', key: 't.id::text' },
  deal_parties: { table: 'deal.deal_party', key: 't.id::text' },
  tasks: { table: 'task.task', key: 't.id::text' },
  conversations: { table: 'conversation.conversation', key: 't.id::text' },
  booking_services: { table: 'platform.booking_service', key: 't.id::text' },
  bookable_resources: { table: 'platform.bookable_resource', key: 't.id::text' },
  bookings: { table: 'platform.booking', key: 't.id::text' },
  booking_attendees: { table: 'platform.booking_attendee', key: 't.id::text' },
  contacts: { table: 'contact.contact', key: 't.id::text' },
  companies: { table: 'company.company', key: 't.id::text' },
  custom_field_definitions: { table: 'platform.field_definition', key: 't.id::text' },
  role_assignments: { table: 'iam.role_assignment', key: 't.id::text' },
} as const;
type Entity = keyof typeof PART2;
const ENTITIES = Object.keys(PART2) as Entity[];
/** feed entity types of the restored tables (the change feed's entity_type per export entity) */
const FEED: Partial<Record<Entity, string>> = {
  contacts: 'contact',
  companies: 'company',
  referrers: 'referrer',
  inquiries: 'inquiry',
  deals: 'deal',
  tasks: 'task',
  conversations: 'conversation',
  bookings: 'booking',
  booking_services: 'booking_service',
  bookable_resources: 'bookable_resource',
};
/** the entity types whose rows name the source's Membership (cleared on a move), as seeded below */
const CLEARED_ON_MOVE = new Set(['inquiries', 'bookable_resources', 'tasks', 'inquiry_stage_changes']);
/** entity types a move never loads (the report says why) */
const MOVE_SKIPS: Record<string, string> = {
  memberships: 'invite_again',
  role_assignments: 'invite_again',
  service_clients: 'reconnect',
  whatsapp_connections: 'reconnect',
};

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** a superuser session with triggers off: it plays the disaster that deletes rows (never used to read) */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
const clock = new TestClock('2026-12-22T09:00:00Z');
const keys: IdentityKeys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = platformPermissions();
let seq = 0;
const deps = () => ({ db: t.db, clock, registry, files });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-full-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry, { clock, bus: runtime.bus });
}, 90_000);
afterAll(async () => {
  useDataMigrations([]);
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- the world: one tenant with every exportable entity type ------------------------------------------------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  tag: string;
  membershipId: string;
  contactIds: string[];
  companyIds: string[];
  fieldId: string;
  conversationId: string;
  taskId: string;
  bookingId: string;
  windowId: string;
}

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

async function world(label: string): Promise<World> {
  const tag = randomBytes(4).toString('hex');
  const tenant = await makeTenant(t.db, `Restore full ${label} ${tag}`, 'AE');
  const tenantId = tenant.tenantId;
  const loc = tenant.locationIds[0] as string;
  const member = await addStaffMember(t.db, keys, {
    tenantId,
    email: `restore-full-${label}-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: member.membershipId }, FULL);
  const contactIds: string[] = [];
  const companyIds: string[] = [];
  let fieldId = '';
  await t.db.withTenant(tenantId, async (tx) => {
    const c = ctxOf(tx);
    fieldId = (
      await createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'contact',
          key: `tier_${tag}`,
          label: 'Tier',
          type: 'text',
          permission: null,
          filterable: true,
        },
      )
    ).id;
    for (let i = 0; i < 4; i++) {
      const contact = await createContact(c, {
        name: `Quillfeather ${tag} Person ${i}`,
        locationId: loc,
      });
      contactIds.push(contact.id);
      const point = await addContactPoint(c, contact.id, {
        kind: 'phone',
        value: `+97150778${String(1000 + ++seq * 4 + i).slice(-4)}`,
      });
      await recordConsent(c, {
        contactPointId: point.id,
        contactId: contact.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
    }
    const co = await createCompany(c, { name: `Nightjar ${tag} Supplies` });
    companyIds.push(co.id);
    await linkContact(c, co.id, contactIds[0] as string, 'employee');
  });
  // custom values on three contacts, written as stored (the field index rows are derived data)
  await root.query(
    `update contact.contact set custom_values = jsonb_build_object($2::text, 'gold') where tenant_id = $1 and id = any($3)`,
    [tenantId, fieldId, contactIds.slice(0, 3)],
  );

  // the Lead configuration, referrer, two Leads (one lost by inactivity), a stage change; product, Deal, party; Task;
  // Conversation; booking setup, a Booking, its Resource link and an attendee; a Unite connection with its sweep window
  const id = () => uuidv7();
  const [stOpen, stLost, lost, source, ref, inqOpen, inqLost, change, product, deal, party, task, conv] = [
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
  ];
  const [service, resource, booking, bres, attendee, conn, windowId] = [
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
    id(),
  ];
  const at = clock.now();
  const q = (text: string, args: unknown[]) => root.query(text, [tenantId, ...args]);
  await q(
    `insert into inquiry.stage (tenant_id, id, key, label, category, position, is_initial, is_inactivity_target, created_at, updated_at)
     values ($1, $2, 'new_enquiry', 'New', 'open', 0, true, false, $4, $4), ($1, $3, 'gone_quiet', 'Gone quiet', 'lost', 1, false, true, $4, $4)`,
    [stOpen, stLost, at],
  );
  await q(
    `insert into inquiry.lost_reason (tenant_id, id, key, label, created_at) values ($1, $2, 'too_far', 'Too far', $3)`,
    [lost, at],
  );
  await q(
    `insert into inquiry.source (tenant_id, id, key, label, category, created_at) values ($1, $2, 'site_form', 'Site form', 'website', $3)`,
    [source, at],
  );
  await q(
    `insert into inquiry.referrer (tenant_id, id, contact_id, status, created_at) values ($1, $2, $3, 'active', $4)`,
    [ref, contactIds[3], at],
  );
  await q(
    `insert into inquiry.inquiry (tenant_id, id, contact_id, location_id, stage_id, outcome, assignee_membership_id, patient_kind, referrer_id, last_activity_at, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'open', $6, 'new', $7, $8, '{}', $8, $8)`,
    [inqOpen, contactIds[0], loc, stOpen, member.membershipId, ref, at],
  );
  await q(
    `insert into inquiry.inquiry (tenant_id, id, contact_id, location_id, stage_id, outcome, closed_at, outcome_reason, outcome_rule_version, outcome_rule_value, patient_kind, last_activity_at, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'lost', $6, 'inactivity', 1, 30, 'existing', $6, '{}', $6, $6)`,
    [inqLost, contactIds[1], loc, stLost, at],
  );
  await q(
    `insert into inquiry.stage_change (tenant_id, id, inquiry_id, from_stage_id, to_stage_id, outcome, origin, membership_id, changed_at)
     values ($1, $2, $3, $4, $5, 'open', 'user', $6, $7)`,
    [change, inqOpen, stOpen, stOpen, member.membershipId, at],
  );
  await q(
    `insert into deal.product (tenant_id, id, name, sku, price_minor, currency, created_at, updated_at) values ($1, $2, 'Aligners', $3, 900000, 'AED', $4, $4)`,
    [product, `sku-${tag}`, at],
  );
  await q(
    `insert into deal.deal (tenant_id, id, inquiry_id, primary_contact_id, location_id, product_id, amount_minor, currency, outcome, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 900000, 'AED', 'open', '{}', $7, $7)`,
    [deal, inqOpen, contactIds[0], loc, product, at],
  );
  await q(
    `insert into deal.deal_party (tenant_id, id, deal_id, company_id, role, visibility, created_at) values ($1, $2, $3, $4, 'payer', 'none', $5)`,
    [party, deal, companyIds[0], at],
  );
  await q(
    `insert into platform.booking_service (tenant_id, id, name, duration_minutes, created_at, updated_at) values ($1, $2, 'Check-up', 30, $3, $3)`,
    [service, at],
  );
  await q(
    `insert into platform.bookable_resource (tenant_id, id, location_id, name, membership_id, created_at, updated_at) values ($1, $2, $3, 'Chair one', $4, $5, $5)`,
    [resource, loc, member.membershipId, at],
  );
  await q(
    `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 1, 'booked', $7, $7)`,
    [booking, loc, service, new Date(at.getTime() - 86_400_000), new Date(at.getTime() - 84_600_000), at],
  );
  await q(
    `insert into platform.booking_resource (tenant_id, id, booking_id, resource_id) values ($1, $2, $3, $4)`,
    [bres, booking, resource],
  );
  await q(
    `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id, status, attended_at, created_at, updated_at)
     values ($1, $2, $3, $4, 'attended', $5, $5, $5)`,
    [attendee, booking, contactIds[0], at],
  );
  await q(
    `insert into task.task (tenant_id, id, location_id, contact_id, inquiry_id, assignee_membership_id, due_at, state, type_code, title, origin, booking_id, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'open', 'call_back', 'Call back', 'user', $8, $7, $7)`,
    [task, loc, contactIds[0], inqOpen, member.membershipId, at, booking],
  );
  await q(
    `insert into conversation.conversation (tenant_id, id, channel, contact_id, identity_state, location_id, inquiry_id, status, created_at, updated_at)
     values ($1, $2, 'whatsapp', $3, 'resolved', $4, $5, 'open', $6, $6)`,
    [conv, contactIds[0], loc, inqOpen, at],
  );
  await q(
    `insert into platform.unite_connection (tenant_id, id, name, credential_ref) values ($1, $2, 'Unite test', 'secret-ref-test')`,
    [conn],
  );
  await q(
    `insert into platform.unite_window_state (tenant_id, id, unite_connection_id, location_id, window_kind, next_due_at)
     values ($1, $2, $3, $4, 'sweep', $5)`,
    [windowId, conn, loc, new Date(at.getTime() + 7 * 86_400_000)],
  );
  // a few audit rows of the tenant's history (ids and codes only)
  for (const action of ['contact.created', 'inquiry.created', 'deal.created'])
    await q(
      `insert into platform.audit_log (tenant_id, at, actor_type, actor_id, action, entity_type, entity_id, correlation_id, data)
       values ($1, $2, 'membership', $3, $4, 'contact', $5, $6, '{"n": 1}')`,
      [at, member.membershipId, action, contactIds[0], uuidv7()],
    );
  return {
    tenant,
    tenantId,
    tag,
    membershipId: member.membershipId,
    contactIds,
    companyIds,
    fieldId,
    conversationId: conv,
    taskId: task,
    bookingId: booking,
    windowId,
  };
}

/** a new tenant with only its own admin member, put into maintenance (the move's target) */
async function emptyTarget(label: string): Promise<{ tenantId: string; membershipId: string }> {
  const tenant = await makeTenant(
    t.db,
    `Restore full target ${label} ${randomBytes(3).toString('hex')}`,
    'AE',
  );
  const member = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `restore-full-target-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: member.membershipId }, FULL);
  return { tenantId: tenant.tenantId, membershipId: member.membershipId };
}

// ---- states, worker, export, counters -----------------------------------------------------------------------------------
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

async function drain(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `restore-full-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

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
const rowsIn = (m: ExportManifest, entity: string): number =>
  m.files.find((f) => f.entity === entity)?.rows ?? 0;
const shaOf = (m: ExportManifest, entity: string): string | undefined =>
  m.files.find((f) => f.entity === entity)?.sha256;

const n = async (text: string, args: unknown[]): Promise<number> =>
  Number((await root.query(text, args)).rows[0].n);
const idsOf = async (tenantId: string, e: Entity): Promise<string[]> =>
  (
    await root.query(
      `select ${PART2[e].key} as k from ${PART2[e].table} t where t.tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((r: { k: string }) => r.k);
async function fingerprint(tenantId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of ENTITIES)
    out[e] = (
      await root.query(
        `select coalesce(md5(string_agg(row_to_json(t)::text, ',' order by ${PART2[e].key})), 'empty') as h
           from ${PART2[e].table} t where t.tenant_id = $1`,
        [tenantId],
      )
    ).rows[0].h as string;
  return out;
}
const events = (tenantId: string) =>
  n('select count(*)::int as n from platform.business_event where tenant_id = $1', [tenantId]);
const outbox = (tenantId: string) =>
  n('select count(*)::int as n from inbound.message_outbox where tenant_id = $1', [tenantId]);
const messages = (tenantId: string) =>
  n('select count(*)::int as n from conversation.message_stub where tenant_id = $1', [tenantId]);
/** work items other than the feed sequencer's and the derived-data rebuilds' */
const otherWork = (tenantId: string) =>
  n('select count(*)::int as n from platform.work_item where tenant_id = $1 and kind <> all($2)', [
    tenantId,
    ALLOWED_KINDS,
  ]);
const workKinds = async (tenantId: string): Promise<string[]> =>
  (
    await root.query('select distinct kind from platform.work_item where tenant_id = $1 order by 1', [
      tenantId,
    ])
  ).rows.map((r: { kind: string }) => r.kind);

async function move(s: { tenantId: string }, exportId: string, targetId: string): Promise<RestoreReport> {
  return moveTenant(deps(), { fromTenantId: s.tenantId, exportId, toTenantId: targetId, confirm: true });
}

/** rewrites the export's manifest (file and row alike) with `change`, so the checksum checks still pass */
async function resignManifest(
  tenantId: string,
  exportId: string,
  change: (m: ExportManifest) => ExportManifest,
): Promise<void> {
  const key = `exports/${exportId}/manifest.json`;
  const m = change(JSON.parse((await files.get(tenantId, key)).toString('utf8')) as ExportManifest);
  await files.delete(tenantId, key);
  await files.put(tenantId, key, Buffer.from(JSON.stringify(m)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(m),
  ]);
}

// ====================================================================================================================
describe('criterion 1: full round trip — export, move into an empty tenant, export the target', () => {
  it("every entity type's row count matches (the target's own rows aside, the documented skips named in the report); unchanged rows give the same checksum", async () => {
    const s = await world('trip');
    const source = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const target = await emptyTarget('trip');
    const before = await takeExport(target); // the target's own rows (its admin, role, Location, audit)
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);

    const report = await move(s, source.id, target.tenantId);
    expect(report.notLoaded).toEqual([]); // every exported entity type is loaded or named with its reason
    expect(report.notRestored).toEqual(MOVE_SKIPS);
    expect(report.rebuilt).toEqual(RESTORE_REBUILDS.map((r) => r.name));

    await normal(target.tenantId);
    const after = await takeExport(target);
    for (const f of source.manifest.files) {
      const e = f.entity;
      const own = rowsIn(before.manifest, e);
      if (e === 'audit_entries') {
        // append-only history: every source row is there (under a derived id), plus the target's own and the marker's
        expect(rowsIn(after.manifest, e), e).toBeGreaterThanOrEqual(own + f.rows);
        continue;
      }
      const expected = MOVE_SKIPS[e] ? own : own + f.rows;
      expect(rowsIn(after.manifest, e), `rows of ${e}`).toBe(expected);
      // the same bytes when the target had none of its own and no column was cleared on the way
      if (own === 0 && !MOVE_SKIPS[e] && !CLEARED_ON_MOVE.has(e) && f.rows > 0)
        expect(shaOf(after.manifest, e), `checksum of ${e}`).toBe(f.sha256);
    }
    // not vacuous: every part-2 entity type had rows in the source
    for (const e of ENTITIES) expect(rowsIn(source.manifest, e), `source ${e}`).toBeGreaterThan(0);
    // the cleared columns are empty in the target (the source's Membership means nothing there)
    expect(
      await n(
        'select count(*)::int as n from inquiry.inquiry where tenant_id = $1 and assignee_membership_id is not null',
        [target.tenantId],
      ),
    ).toBe(0);
    expect(
      await n(
        'select count(*)::int as n from platform.bookable_resource where tenant_id = $1 and membership_id is not null',
        [target.tenantId],
      ),
    ).toBe(0);
    // the Lead closed by inactivity came across with its rule (the export carries it since M11-13)
    expect(
      await n(
        "select count(*)::int as n from inquiry.inquiry where tenant_id = $1 and outcome_reason = 'inactivity' and outcome_rule_value = 30",
        [target.tenantId],
      ),
    ).toBe(1);
  });
});

// ====================================================================================================================
describe('criterion 2 / A5 (1): restore and migration origins', () => {
  it('a move gives every restored row of a feed entity type exactly one feed entry with origin restore, and nothing else; no business event, no other work', async () => {
    const s = await world('a5');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const target = await emptyTarget('a5');
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);
    const feedBefore = await n('select count(*)::int as n from platform.change_entry where tenant_id = $1', [
      target.tenantId,
    ]);
    const counters = [
      await events(target.tenantId),
      await outbox(target.tenantId),
      await otherWork(target.tenantId),
    ];

    await move(s, id, target.tenantId);

    expect(feedBefore).toBe(0);
    expect(
      await n(
        "select count(*)::int as n from platform.change_entry where tenant_id = $1 and origin <> 'restore'",
        [target.tenantId],
      ),
    ).toBe(0);
    for (const [entity, type] of Object.entries(FEED)) {
      const ids = await idsOf(target.tenantId, entity as Entity);
      expect(ids.length, entity).toBeGreaterThan(0);
      const entries = (
        await root.query(
          `select entity_id::text as id, count(*)::int as c from platform.change_entry
            where tenant_id = $1 and entity_type = $2 group by 1 order by 1`,
          [target.tenantId, type],
        )
      ).rows as { id: string; c: number }[];
      // exactly the restored rows, each once
      expect(
        entries.map((e) => e.id),
        entity,
      ).toEqual(ids);
      for (const e of entries) expect(e.c, `${entity} ${e.id}`).toBe(1);
    }
    expect([
      await events(target.tenantId),
      await outbox(target.tenantId),
      await otherWork(target.tenantId),
    ]).toEqual(counters);
    for (const k of await workKinds(target.tenantId)) expect(ALLOWED_KINDS).toContain(k);
  });

  it('an export of an older schema gets the data steps through the real writer: each changed row has one migration entry next to its restore entry; no business event', async () => {
    const s = await world('migr');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const schema = Number(
      (await root.query('select platform.schema_version() as v')).rows[0].v as number | string,
    );
    // the export says it was written one schema version back
    await resignManifest(s.tenantId, id, (m) => ({ ...m, schema_version: schema - 1 }));
    // a test-only data step registered through the composition root's seam: every loaded Contact gets version + 1
    const step: DataMigrationStep = {
      name: 'test.contact_touch',
      since: schema,
      entity: 'contacts',
      feed: 'contact',
      async apply(tx, ids) {
        const r = await tx.db
          .updateTable('contact.contact')
          .set((eb) => ({ version: eb('version', '+', 1) }))
          .where('id', 'in', [...ids])
          .returning(['id', 'version'])
          .execute();
        return r.map((x) => ({ id: x.id, version: Number(x.version) }));
      },
    };
    const target = await emptyTarget('migr');
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);
    const eventsBefore = await events(target.tenantId);
    useDataMigrations([step]);
    let report: RestoreReport;
    try {
      report = await move(s, id, target.tenantId);
    } finally {
      useDataMigrations([]);
    }
    expect(report.migrated).toEqual({ 'test.contact_touch': s.contactIds.length });
    const rows = (
      await root.query(
        `select entity_id::text as id, origin, entity_version::int as v from platform.change_entry
          where tenant_id = $1 and entity_type = 'contact' order by entity_id, origin`,
        [target.tenantId],
      )
    ).rows as { id: string; origin: string; v: number }[];
    for (const c of s.contactIds) {
      const mine = rows.filter((r) => r.id === c);
      expect(
        mine.map((r) => r.origin),
        c,
      ).toEqual(['migration', 'restore']);
      expect((mine[0] as { v: number }).v).toBe((mine[1] as { v: number }).v + 1);
    }
    expect(await events(target.tenantId)).toBe(eventsBefore);
    for (const k of await workKinds(target.tenantId)) expect(ALLOWED_KINDS).toContain(k);
  });

  it('applyDataMigration writes origin migration only for the rows its step changed, and refuses a step that reports a row it was not given', async () => {
    const s = await world('migr-direct');
    const changed: DataMigrationStep = {
      name: 'test.first_only',
      since: 1,
      entity: 'contacts',
      feed: 'contact',
      async apply(tx, ids) {
        const first = [...ids].sort()[0] as string;
        const r = await tx.db
          .updateTable('contact.contact')
          .set((eb) => ({ version: eb('version', '+', 1) }))
          .where('id', '=', first)
          .returning(['id', 'version'])
          .execute();
        return r.map((x) => ({ id: x.id, version: Number(x.version) }));
      },
    };
    const before = await n(
      "select count(*)::int as n from platform.change_entry where tenant_id = $1 and origin = 'migration'",
      [s.tenantId],
    );
    const count = await applyDataMigration(deps(), {
      tenantId: s.tenantId,
      step: changed,
      ids: s.contactIds,
      correlationId: uuidv7(),
    });
    expect(count).toBe(1);
    expect(
      await n(
        "select count(*)::int as n from platform.change_entry where tenant_id = $1 and origin = 'migration'",
        [s.tenantId],
      ),
    ).toBe(before + 1);
    const stranger: DataMigrationStep = {
      ...changed,
      name: 'test.stranger',
      apply: async () => [{ id: uuidv7(), version: 1 }],
    };
    await expect(
      applyDataMigration(deps(), {
        tenantId: s.tenantId,
        step: stranger,
        ids: s.contactIds,
        correlationId: uuidv7(),
      }),
    ).rejects.toThrow(/unknown row/);
    expect(
      await n(
        "select count(*)::int as n from platform.change_entry where tenant_id = $1 and origin = 'migration'",
        [s.tenantId],
      ),
    ).toBe(before + 1);
  });
});

// ====================================================================================================================
describe('in place: Unite sweep, conversations, audit, role assignments, relationships', () => {
  it('after a restore the Unite confirmation sweep is due now and queued; it holds while the tenant is in maintenance', async () => {
    const s = await world('sweep');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    await maintenance(s.tenantId);
    const polls = () =>
      root.query(
        "select state, not_before from platform.work_item where tenant_id = $1 and kind = 'unite.poll' and ref_id = $2",
        [s.tenantId, s.windowId],
      );
    expect((await polls()).rows).toHaveLength(0);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    const items = (await polls()).rows as { state: string; not_before: Date }[];
    expect(items).toHaveLength(1);
    expect(items[0]?.state).toBe('ready');
    expect(items[0]?.not_before.getTime()).toBeLessThanOrEqual(clock.now().getTime());
    const due = (
      await root.query('select next_due_at from platform.unite_window_state where id = $1', [s.windowId])
    ).rows[0].next_due_at as Date;
    expect(due.getTime()).toBeLessThanOrEqual(clock.now().getTime());
    // still in maintenance: the worker does not run it
    await drain();
    expect(((await polls()).rows as { state: string }[]).map((r) => r.state)).toEqual(['ready']);
  });

  it('a lost conversation and task come back with their ids and send nothing: no outbox row, no message, no event, no other work', async () => {
    const s = await world('quiet');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    await wipe.query('delete from task.task where tenant_id = $1 and id = $2', [s.tenantId, s.taskId]);
    await wipe.query('delete from conversation.conversation where tenant_id = $1 and id = $2', [
      s.tenantId,
      s.conversationId,
    ]);
    await maintenance(s.tenantId);
    const before = [
      await events(s.tenantId),
      await outbox(s.tenantId),
      await messages(s.tenantId),
      await otherWork(s.tenantId),
    ];

    const report = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(report.perEntity.conversations).toBe(1);
    expect(report.perEntity.tasks).toBe(1);
    expect(await idsOf(s.tenantId, 'conversations')).toContain(s.conversationId);
    expect(await idsOf(s.tenantId, 'tasks')).toContain(s.taskId);
    expect([
      await events(s.tenantId),
      await outbox(s.tenantId),
      await messages(s.tenantId),
      await otherWork(s.tenantId),
    ]).toEqual(before);
  });

  it('audit rows are append-only: a lost row comes back with its id and values, the rest are untouched; a move gives derived ids and a second move adds none', async () => {
    const s = await world('audit');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const all = async (tenantId: string) =>
      (
        await root.query(
          `select id::text, at, actor_type, actor_id::text, action, entity_type, entity_id::text, correlation_id::text, data::text
             from platform.audit_log where tenant_id = $1 and action <> 'tenant.restored' order by id`,
          [tenantId],
        )
      ).rows as Record<string, unknown>[];
    const original = await all(s.tenantId);
    const lost = original.find((r) => r.action === 'inquiry.created') as Record<string, unknown>;
    await wipe.query('delete from platform.audit_log where id = $1', [lost.id]);
    await maintenance(s.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    // the export holds what existed when it was taken: those rows are back exactly; later rows are untouched
    const now = await all(s.tenantId);
    expect(now).toContainEqual(lost);
    for (const r of original) expect(now).toContainEqual(r);

    const target = await emptyTarget('audit');
    await maintenance(target.tenantId);
    await move(s, id, target.tenantId);
    const moved = await all(target.tenantId);
    const derived = (x: string) =>
      createHash('md5')
        .update(`${target.tenantId}:${x}`)
        .digest('hex')
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    const exported = (await files.get(s.tenantId, `exports/${id}/audit_entries.jsonl`))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: string; action: string });
    expect(exported.length).toBeGreaterThan(0);
    for (const e of exported) {
      const row = moved.find((r) => r.id === derived(e.id));
      expect(row?.action, e.id).toBe(e.action);
    }
    const count = moved.length;
    await move(s, id, target.tenantId);
    expect((await all(target.tenantId)).length).toBe(count);
  });

  it('role assignments come back in place; a move skips the source people (report: invite again, reconnect) and writes none of their ids', async () => {
    const s = await world('people');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const assignments = await idsOf(s.tenantId, 'role_assignments');
    expect(assignments.length).toBeGreaterThan(0);
    await wipe.query('delete from iam.role_assignment where tenant_id = $1 and id = $2', [
      s.tenantId,
      assignments[0],
    ]);
    await maintenance(s.tenantId);
    const inPlace = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await idsOf(s.tenantId, 'role_assignments')).toEqual(assignments);
    expect(inPlace.perEntity.role_assignments).toBe(1);
    expect(inPlace.notRestored).toEqual({
      memberships: 'invite_again',
      service_clients: 'reconnect',
      whatsapp_connections: 'reconnect',
    });

    const target = await emptyTarget('people');
    await maintenance(target.tenantId);
    const moved = await move(s, id, target.tenantId);
    expect(moved.notRestored).toEqual(MOVE_SKIPS);
    expect(moved.perEntity.role_assignments).toBeUndefined();
    const targetAssignments = await idsOf(target.tenantId, 'role_assignments');
    for (const a of assignments) expect(targetAssignments).not.toContain(a);
    expect(
      await n('select count(*)::int as n from iam.membership where tenant_id = $1 and id = $2', [
        target.tenantId,
        s.membershipId,
      ]),
    ).toBe(0);
  });

  it('the service relationship projection is rebuilt in the restore itself (in place, from the bookings)', async () => {
    const s = await world('rel');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    await wipe.query('delete from iam.service_relationship where tenant_id = $1', [s.tenantId]);
    await maintenance(s.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    const rel = (
      await root.query('select contact_id::text as c from iam.service_relationship where tenant_id = $1', [
        s.tenantId,
      ])
    ).rows.map((r: { c: string }) => r.c);
    expect(rel).toEqual([s.contactIds[0]]);
  });
});

// ====================================================================================================================
describe('derived data after a move', () => {
  it('once maintenance ends, the moved contacts and companies are searchable, the custom field index is complete and the reporting rebuild has run', async () => {
    const s = await world('derived');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const target = await emptyTarget('derived');
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);
    await move(s, id, target.tenantId);
    const search = (type: string) =>
      n('select count(*)::int as n from platform.search_entry where tenant_id = $1 and entity_type = $2', [
        target.tenantId,
        type,
      ]);
    expect(await search('contact')).toBe(0); // derived data never travels in the export
    await normal(target.tenantId);
    await drain();
    expect(
      await n(
        "select count(distinct record_id)::int as n from platform.search_entry where tenant_id = $1 and entity_type = 'contact'",
        [target.tenantId],
      ),
    ).toBe(s.contactIds.length);
    expect(
      await n(
        "select count(distinct record_id)::int as n from platform.search_entry where tenant_id = $1 and entity_type = 'company'",
        [target.tenantId],
      ),
    ).toBe(s.companyIds.length);
    expect(
      await n(
        'select count(*)::int as n from platform.field_value_index where tenant_id = $1 and field_id = $2',
        [target.tenantId, s.fieldId],
      ),
    ).toBe(3);
    // the field is ready again (the backfill cleared its "building" mark)
    expect(
      await n(
        "select count(*)::int as n from platform.field_definition where tenant_id = $1 and id = $2 and validation ? '_index_build'",
        [target.tenantId, s.fieldId],
      ),
    ).toBe(0);
    const rebuilds = (
      await root.query(
        "select state from platform.work_item where tenant_id = $1 and kind = 'reporting.rollup_rebuild'",
        [target.tenantId],
      )
    ).rows.map((r: { state: string }) => r.state);
    expect(rebuilds.length).toBeGreaterThan(0);
    expect(rebuilds.every((st) => st === 'done')).toBe(true);
    expect(
      await n("select count(*)::int as n from platform.work_item where tenant_id = $1 and state = 'dead'", [
        target.tenantId,
      ]),
    ).toBe(0);
  });
});

// ====================================================================================================================
describe('isolation: a third tenant', () => {
  it("a move and an in-place restore leave a third tenant's rows, feed, events and work as they were", async () => {
    const s = await world('iso');
    const third = await world('iso-third');
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    const target = await emptyTarget('iso');
    await maintenance(s.tenantId);
    await maintenance(target.tenantId);
    const snapshot = async () => [
      await fingerprint(third.tenantId),
      await n('select count(*)::int as n from platform.change_entry where tenant_id = $1', [third.tenantId]),
      await n('select count(*)::int as n from platform.work_item where tenant_id = $1', [third.tenantId]),
      await n('select count(*)::int as n from platform.audit_log where tenant_id = $1', [third.tenantId]),
      await events(third.tenantId),
    ];
    const before = await snapshot();
    await move(s, id, target.tenantId);
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await snapshot()).toEqual(before);
    // and no row of the target carries one of the third tenant's ids
    for (const e of ENTITIES) {
      const theirs = new Set(await idsOf(third.tenantId, e));
      for (const k of await idsOf(target.tenantId, e)) expect(theirs.has(k), `${e} ${k}`).toBe(false);
    }
  });
});
