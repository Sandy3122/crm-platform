// M11-13 (PADR-021, 030, 029; proof A5 (1)): restore and move, part 2 — every exported entity type, the derived data and
// the migration-origin writer. Written from the task's criteria (docs/build/TASKS-M11.md, M11-13) and the plan
// (.orchestration/M11-13/03-plan.md). Real PostgreSQL 18, the real files helper on a temporary folder, the real export
// work kind and worker pools; synthetic data only (.invalid addresses, invented names, phone range 97150778xxxx); time
// from the TestClock.
//
// Criteria (TASKS-M11.md, M11-13):
//   1. full round trip: every entity type's count matches (export -> move into an empty tenant -> export the target);
//   2. A5 (1): every restored row has a feed entry with origin `restore`; a migration-origin write has origin `migration`.
// Plus the plan's claims: restoring a conversation sends nothing;
// audit rows are append-only (in place: same id; on a move: a derived id, the same on every run); role assignments come
// back in place and a move skips the source's people (report: invite again / reconnect); derived data (search rows, the
// typed field index, reporting, the service relationship projection) is rebuilt; a third tenant is untouched.
// Isolation review of PR #238 (2026-12-22): (1) the bookings' Unite links are restored, so the next real poll against
// a stub Unite adds no booking, no event and no work; (2) a restore never gives back access taken away: a role
// assignment only to an active member with no live role and no access change since the export (others listed for
// review, one audit row per grant), a role's permissions only into a role the restore itself inserted; (3) a contact
// erased after the export: none of its lead, referrer, deal party, task, conversation or attendee rows come back.
// Not covered: message bodies (not exported), booking resource links and occupancy, a real bucket, more than one batch
// of 500 rows (part 1 covers the batch loop).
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
  contactErasureKind,
  createContact,
  eraseContact,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { createUniteSyncApplier } from '../src/modules/integration/index.ts';
import { audit } from '../src/platform/audit/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys, removeMembership } from '../src/platform/identity/index.ts';
import { isUuid, uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  applyDataMigration,
  callListLines,
  cancelMove,
  type DataMigrationStep,
  moveTenant,
  type RestoreReport,
  restoreTenant,
  useDataMigrations,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import {
  simulatedUniteApi,
  type UniteAppointment,
  UniteSimulator,
  unitePollKind,
  uniteWatchKind,
} from '../src/platform/unite/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'conversations.view'];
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
  webhook_endpoints: 'reconnect',
  webhook_subscriptions: 'reconnect',
  whatsapp_connections: 'reconnect',
  whatsapp_templates: 'reconnect',
  lead_form_pages: 'reconnect',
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
const catalogue = registerConversationPermissions(platformPermissions());
let seq = 0;
const deps = () => ({ db: t.db, clock, registry, files });
/** the stub Unite of the poll-after-restore test (the simulator; no network, no live endpoint) */
const sim = new UniteSimulator();
/** one erasure fingerprint key for the test's erasures and the Unite sync applier, as the worker composes them */
const ERASURE_KEYS = fingerprintKeys(randomBytes(32));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-full-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db)); // eraseContact queues its follow-up as work
  // the real Unite poll and sync applier, against the simulator
  registry.register(
    unitePollKind({
      clock,
      apiFor: () => simulatedUniteApi(sim),
      applier: createUniteSyncApplier({
        clock,
        registry,
        bus: runtime.bus,
        keys: ERASURE_KEYS,
        followBooking: runtime.workflow.followBooking,
      }),
      hasPendingWrite: async () => false,
      pacerGapMs: 0,
    }),
  );
  registry.register(uniteWatchKind({ clock, apiFor: () => simulatedUniteApi(sim), pacerGapMs: 0 }));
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
  // its first admin, and nobody else: a move refuses a tenant with a second person (M12-02a)
  const membershipId = tenant.adminMembershipId as string;
  await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: membershipId }, FULL);
  return { tenantId: tenant.tenantId, membershipId };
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
  const key = await exportFileKey(files, tenantId, exportId, 'manifest.json');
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
describe('in place: conversations, audit, role assignments, relationships', () => {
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
             from platform.audit_log where tenant_id = $1
              and action not in ('tenant.restored', 'tenant.restore_started') order by id`,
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
    const exported = (
      await files.get(s.tenantId, await exportFileKey(files, s.tenantId, id, 'audit_entries.jsonl'))
    )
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
    // one audit row for the grant given back (ids and codes only)
    expect(
      await n(
        "select count(*)::int as n from platform.audit_log where tenant_id = $1 and action = 'access.role_restored' and data->>'assignment_id' = $2",
        [s.tenantId, assignments[0]],
      ),
    ).toBe(1);
    expect(inPlace.notRestored).toEqual({
      memberships: 'invite_again',
      service_clients: 'reconnect',
      webhook_endpoints: 'reconnect',
      webhook_subscriptions: 'reconnect',
      whatsapp_connections: 'reconnect',
      lead_form_pages: 'reconnect',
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
describe('the call list: restored bookings get no reminder (M11-18, PADR-058 D 4)', () => {
  /** one more booking of the world's clinic with its attendee; answers its id */
  async function booking(w: World, startsAt: Date, status: 'booked' | 'cancelled' = 'booked') {
    const id = uuidv7();
    await root.query(
      `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, cancel_reason, created_at, updated_at)
       select tenant_id, $2, location_id, service_id, $3::timestamptz, $3::timestamptz + interval '30 minutes', 1, $4, $6, created_at, updated_at
         from platform.booking where tenant_id = $1 and id = $5`,
      [w.tenantId, id, startsAt, status, w.bookingId, status === 'cancelled' ? 'patient' : null],
    );
    await root.query(
      `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id, status, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $6)`,
      [w.tenantId, uuidv7(), id, w.contactIds[1], status, clock.now()],
    );
    return id;
  }
  const ahead = (days: number) => new Date(clock.now().getTime() + days * 86_400_000);

  /** the disaster: these bookings are gone with their attendees */
  const lose = async (w: World, ids: string[]) => {
    await loseSeats(w, ids);
    await wipe.query('delete from platform.booking where tenant_id = $1 and id = any($2)', [w.tenantId, ids]);
  };
  const loseSeats = (w: World, ids: string[]) =>
    wipe.query('delete from platform.booking_attendee where tenant_id = $1 and booking_id = any($2)', [
      w.tenantId,
      ids,
    ]);

  it('lists every active booking still to come by id and time only, the restored ones marked; no past or cancelled one, none of another clinic', async () => {
    const s = await world('calls');
    const other = await world('calls-other');
    // made out of time order, so the list's order is the query's
    const far = await booking(s, ahead(200));
    const soon = await booking(s, ahead(1));
    const cancelled = await booking(s, ahead(2), 'cancelled');
    const kept = await booking(s, ahead(3));
    const seatLost = await booking(s, ahead(4));
    const noSeat = await booking(s, ahead(5)); // it had no attendee row at the export either
    await loseSeats(s, [noSeat]);
    const theirs = await booking(other, ahead(1));
    const { id } = await takeExport(s);
    await lose(s, [soon, far, cancelled, noSeat, s.bookingId]); // s.bookingId was yesterday
    await loseSeats(s, [seatLost]);
    await maintenance(s.tenantId);

    const dry = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: false });
    expect(dry.callList).toBeNull();
    const before = [await events(s.tenantId), await outbox(s.tenantId), await otherWork(s.tenantId)];
    const report = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(report.perEntity.bookings).toBe(5);
    const expected = [
      { bookingId: soon, startsAt: ahead(1), putBack: true },
      { bookingId: kept, startsAt: ahead(3), putBack: false },
      { bookingId: seatLost, startsAt: ahead(4), putBack: true },
      { bookingId: noSeat, startsAt: ahead(5), putBack: true },
      { bookingId: far, startsAt: ahead(200), putBack: true },
    ];
    expect(report.callList).toEqual(expected);
    expect(report.callList?.map((b) => b.bookingId)).not.toContain(theirs);
    expect([await events(s.tenantId), await outbox(s.tenantId), await otherWork(s.tenantId)]).toEqual(before);

    // what the operator sees: the warning, the totals, and per booking an id and a time, nothing about a person
    const lines = callListLines(report.callList);
    expect(lines[0]).toContain('REMINDERS WERE NOT SET UP AGAIN');
    expect(lines[1]).toContain('5 booking(s) still to come. This run put back 4 of them');
    expect(lines[2]).toContain('bookings whose reminders are fine');
    expect(lines.slice(4, -1)).toEqual(
      expected.map((b) => `  ${b.bookingId}  ${b.startsAt.toISOString()}${b.putBack ? '  PUT BACK' : ''}`),
    );
    const text = lines.join('\n');
    expect(text).not.toMatch(/Quillfeather|\+971/);
    for (const contactId of s.contactIds) expect(text).not.toContain(contactId);

    // a booking's seat comes back with the move too: every future booking of the source is on the target's list
    const target = await emptyTarget('calls');
    await maintenance(target.tenantId);
    const moved = await move(s, id, target.tenantId);
    expect(moved.callList).toEqual(expected.map((b) => ({ ...b, putBack: true })));
  });

  it('a run that puts back only an attendee and then crashes: the second run still lists the booking, without change-feed entries too', async () => {
    const s = await world('calls-crash');
    const seatLost = await booking(s, ahead(5));
    const whole = await booking(s, ahead(6));
    const { id } = await takeExport(s);
    await loseSeats(s, [seatLost]);
    await lose(s, [whole]);
    await maintenance(s.tenantId);
    const crash = {
      name: 'crash',
      kinds: [],
      run: async () => {
        throw new Error('injected crash');
      },
    };
    const input = { tenantId: s.tenantId, exportId: id, confirm: true };
    await expect(restoreTenant({ ...deps(), rebuilds: [crash] }, input)).rejects.toThrow('injected crash');
    // the seat is back, so the second run finds nothing to load; and the feed may have been purged meanwhile
    expect(
      await n(
        'select count(*)::int as n from platform.booking_attendee where tenant_id = $1 and booking_id = $2',
        [s.tenantId, seatLost],
      ),
    ).toBe(1);
    await wipe.query('delete from platform.change_entry where tenant_id = $1', [s.tenantId]);
    const report = await restoreTenant(deps(), input);
    expect(report.perEntity.booking_attendees).toBe(0);
    expect(report.callList?.map((b) => b.bookingId)).toEqual([seatLost, whole]);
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
    // M12-02a: a moved clinic is restored in place only after its move is cancelled
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: s.tenantId, toTenantId: target.tenantId, confirm: true },
    );
    await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await snapshot()).toEqual(before);
    // and no row of the target carries one of the third tenant's ids
    for (const e of ENTITIES) {
      const theirs = new Set(await idsOf(third.tenantId, e));
      for (const k of await idsOf(target.tenantId, e)) expect(theirs.has(k), `${e} ${k}`).toBe(false);
    }
  });
});

// ====================================================================================================================
// Isolation review of PR #238 (2026-12-22)
// ====================================================================================================================
const ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const erase = (tenantId: string, contactId: string) =>
  t.db.withTenant(tenantId, (tx) => eraseContact(ctxOf(tx), contactId, { keys: ERASURE_KEYS, grants: ALL }));
const assignmentsOf = async (tenantId: string, membershipId: string): Promise<string[]> =>
  (
    await root.query(
      'select id::text as id from iam.role_assignment where tenant_id = $1 and membership_id = $2 order by id',
      [tenantId, membershipId],
    )
  ).rows.map((r: { id: string }) => r.id);
const permissionsOfRole = async (tenantId: string, roleId: string): Promise<string[]> =>
  (
    await root.query(
      'select permission from iam.role_permission where tenant_id = $1 and role_id = $2 order by 1',
      [tenantId, roleId],
    )
  ).rows.map((r: { permission: string }) => r.permission);

describe('finding 2: an in-place restore never gives back access taken away', () => {
  it('a role taken away since the export stays away, a removed member gets nothing, a live role keeps its live permissions; only a lost grant of an active member with no role comes back, audited; the rest is listed for review', async () => {
    const s = await world('access');
    const member = async (label: string, roles: string[][]) => {
      const m = await addStaffMember(t.db, keys, {
        tenantId: s.tenantId,
        email: `restore-full-access-${label}-${++seq}@example.invalid`,
      });
      for (const r of roles)
        await grantPermissions(t.db, s.tenantId, { kind: 'membership', id: m.membershipId }, r);
      return m.membershipId;
    };
    const changed = await member('changed', [['export.run']]);
    const removed = await member('removed', [['export.run']]);
    const lost = await member('lost', [['export.run']]);
    const partial = await member('partial', [['export.run', 'health_data.view'], ['revenue.view']]);
    const [changedA] = await assignmentsOf(s.tenantId, changed);
    const [removedA] = await assignmentsOf(s.tenantId, removed);
    const [lostA] = await assignmentsOf(s.tenantId, lost);
    const roleOf = async (assignmentId: string) =>
      (await root.query('select role_id::text as r from iam.role_assignment where id = $1', [assignmentId]))
        .rows[0].r as string;
    const partialAs = await assignmentsOf(s.tenantId, partial);
    const partialRoles = await Promise.all(partialAs.map(roleOf));
    const wideRole = (
      await Promise.all(
        partialRoles.map(async (r) => ((await permissionsOfRole(s.tenantId, r)).length === 2 ? r : null)),
      )
    ).find((r) => r !== null) as string;
    const otherPartial = partialAs[partialRoles.indexOf(wideRole) === 0 ? 1 : 0] as string;
    // a role nobody holds, deleted after the export: it may come back whole (the restore inserts it)
    const goneRole = uuidv7();
    await root.query('insert into iam.role (tenant_id, id, name) values ($1, $2, $3)', [
      s.tenantId,
      goneRole,
      `gone-${s.tag}`,
    ]);
    await root.query(
      "insert into iam.role_permission (tenant_id, role_id, permission) values ($1, $2, 'export.run')",
      [s.tenantId, goneRole],
    );
    const { id } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });

    // after the export: an admin takes a role away (as the members route does: the change and its audit row)
    await t.db.withTenant(s.tenantId, async (tx) => {
      await tx.db.deleteFrom('iam.role_assignment').where('membership_id', '=', changed).execute();
      await audit(tx, {
        actorType: 'membership',
        actorId: s.membershipId,
        action: 'membership.roles_changed',
        entityType: 'membership',
        entityId: changed,
        correlationId: uuidv7(),
        data: { role_ids: [] },
      });
      // a member removed (status removed, roles dropped)
      await removeMembership(tx, removed, clock.now());
      // a permission taken from a live role
      await tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', wideRole)
        .where('permission', '=', 'health_data.view')
        .execute();
    });
    // the disaster: a lost grant (no audit), one of two grants of another member lost, and the unused role
    await wipe.query('delete from iam.role_assignment where id = any($1)', [[lostA, otherPartial]]);
    await wipe.query('delete from iam.role_permission where tenant_id = $1 and role_id = $2', [
      s.tenantId,
      goneRole,
    ]);
    await wipe.query('delete from iam.role where id = $1', [goneRole]);
    const liveBefore = (
      await root.query('select id::text as id from iam.role_assignment where tenant_id = $1', [s.tenantId])
    ).rows.map((r: { id: string }) => r.id);

    await maintenance(s.tenantId);
    const report = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });

    // only the lost grant of an active member with no live role comes back
    expect(report.perEntity.role_assignments).toBe(1);
    expect(await assignmentsOf(s.tenantId, lost)).toEqual([lostA]);
    expect(await assignmentsOf(s.tenantId, changed)).toEqual([]);
    expect(await assignmentsOf(s.tenantId, removed)).toEqual([]);
    expect(await assignmentsOf(s.tenantId, partial)).toEqual(partialAs.filter((a) => a !== otherPartial));
    // nothing live was taken away or changed (the last-admin and mirror rules have nothing to guard): only one added
    const liveAfter = (
      await root.query('select id::text as id from iam.role_assignment where tenant_id = $1', [s.tenantId])
    ).rows.map((r: { id: string }) => r.id);
    expect(liveAfter.sort()).toEqual([...liveBefore, lostA as string].sort());
    // the others are listed for an administrator, ids only
    expect([...(report.heldForReview.role_assignments ?? [])].sort()).toEqual(
      [changedA, removedA, otherPartial].sort(),
    );
    for (const x of report.heldForReview.role_assignments ?? []) expect(isUuid(x)).toBe(true);
    // one audit row per grant restored
    const audits = (
      await root.query(
        "select entity_id::text as m, data->>'assignment_id' as a from platform.audit_log where tenant_id = $1 and action = 'access.role_restored'",
        [s.tenantId],
      )
    ).rows as { m: string; a: string }[];
    expect(audits).toEqual([{ m: lost, a: lostA }]);
    // a live role keeps its live permissions; the role the restore put back has its exported ones
    expect(await permissionsOfRole(s.tenantId, wideRole)).toEqual(['export.run']);
    expect(await permissionsOfRole(s.tenantId, goneRole)).toEqual(['export.run']);
    // a second run gives nothing more
    const again = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(again.perEntity.role_assignments).toBe(0);
    expect(again.perEntity.role_permissions).toBe(0);
  });
});

describe('finding 3: a contact erased after the export', () => {
  it('none of its lead, referrer, deal party, task, conversation or booking attendee rows come back, in place or on a move; the erased person is counted', async () => {
    const s = await world('erased');
    const loc = s.tenant.locationIds[0] as string;
    let x = '';
    await t.db.withTenant(s.tenantId, async (tx) => {
      x = (await createContact(ctxOf(tx), { name: `Quillfeather ${s.tag} Erased`, locationId: loc })).id;
    });
    const one = async (text: string) => (await root.query(text, [s.tenantId])).rows[0].id as string;
    const stage = await one('select id from inquiry.stage where tenant_id = $1 and is_initial');
    const deal = await one('select id from deal.deal where tenant_id = $1 limit 1');
    const service = await one('select id from platform.booking_service where tenant_id = $1 limit 1');
    const rows = {
      inquiries: uuidv7(),
      referrers: uuidv7(),
      deal_parties: uuidv7(),
      tasks: uuidv7(),
      conversations: uuidv7(),
      booking_attendees: uuidv7(),
    };
    const booking = uuidv7();
    const at = clock.now();
    const q = (text: string, args: unknown[]) => root.query(text, [s.tenantId, ...args]);
    await q(
      `insert into inquiry.inquiry (tenant_id, id, contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at, custom_values, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'open', 'new', $6, '{}', $6, $6)`,
      [rows.inquiries, x, loc, stage, at],
    );
    await q(
      `insert into inquiry.referrer (tenant_id, id, contact_id, status, created_at) values ($1, $2, $3, 'active', $4)`,
      [rows.referrers, x, at],
    );
    await q(
      `insert into deal.deal_party (tenant_id, id, deal_id, contact_id, role, visibility, created_at) values ($1, $2, $3, $4, 'payer', 'none', $5)`,
      [rows.deal_parties, deal, x, at],
    );
    await q(
      `insert into task.task (tenant_id, id, location_id, contact_id, due_at, state, type_code, title, origin, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'open', 'call_back', 'Call back', 'user', $5, $5)`,
      [rows.tasks, loc, x, at],
    );
    await q(
      `insert into conversation.conversation (tenant_id, id, channel, contact_id, identity_state, location_id, status, created_at, updated_at)
       values ($1, $2, 'whatsapp', $3, 'resolved', $4, 'open', $5, $5)`,
      [rows.conversations, x, loc, at],
    );
    await q(
      `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, 1, 'booked', $7, $7)`,
      [booking, loc, service, new Date(at.getTime() + 86_400_000), new Date(at.getTime() + 88_200_000), at],
    );
    await q(
      `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id, status, created_at, updated_at)
       values ($1, $2, $3, $4, 'booked', $5, $5)`,
      [rows.booking_attendees, booking, x, at],
    );
    const { id, manifest } = await takeExport({ tenantId: s.tenantId, membershipId: s.membershipId });
    expect(manifest.files.length).toBeGreaterThan(0);

    await erase(s.tenantId, x);
    await drain(); // the erasure's own follow-up work
    // the disaster after the erasure: whatever of the person's rows the erasure left is lost too
    const tables: Record<keyof typeof rows, string> = {
      inquiries: 'inquiry.inquiry',
      referrers: 'inquiry.referrer',
      deal_parties: 'deal.deal_party',
      tasks: 'task.task',
      conversations: 'conversation.conversation',
      booking_attendees: 'platform.booking_attendee',
    };
    for (const [e, table] of Object.entries(tables))
      await wipe.query(`delete from ${table} where tenant_id = $1 and id = $2`, [
        s.tenantId,
        rows[e as keyof typeof rows],
      ]);
    const present = async (tenantId: string) => {
      const out: string[] = [];
      for (const [e, table] of Object.entries(tables))
        if (
          (await n(`select count(*)::int as n from ${table} where tenant_id = $1 and id = $2`, [
            tenantId,
            rows[e as keyof typeof rows],
          ])) > 0
        )
          out.push(e);
      return out;
    };

    await maintenance(s.tenantId);
    const inPlace = await restoreTenant(deps(), { tenantId: s.tenantId, exportId: id, confirm: true });
    expect(await present(s.tenantId)).toEqual([]);
    expect(inPlace.skippedErasedIds).toBe(1);
    expect(JSON.stringify(inPlace)).not.toContain(x);

    const target = await emptyTarget('erased');
    await maintenance(target.tenantId);
    const moved = await move(s, id, target.tenantId);
    expect(await present(target.tenantId)).toEqual([]);
    expect(
      await n('select count(*)::int as n from contact.contact where tenant_id = $1 and id = $2', [
        target.tenantId,
        x,
      ]),
    ).toBe(0);
    expect(moved.skippedErasedIds).toBe(1);
    // not vacuous: the rest of the tenant came across
    expect((await idsOf(target.tenantId, 'tasks')).length).toBe(1);
    expect((await idsOf(target.tenantId, 'conversations')).length).toBe(1);
  });
});

// ---- a tenant whose Location is bound to a (simulated) Unite clinic, its bookings made by the real poll ----------------
async function uniteWorld(label: string, appointments: [string, string][]) {
  const tag = randomBytes(3).toString('hex');
  const tenant = await makeTenant(t.db, `Restore Unite ${label} ${tag}`, 'AE');
  const tenantId = tenant.tenantId;
  const loc = tenant.locationIds[0] as string;
  const m = await addStaffMember(t.db, keys, {
    tenantId,
    email: `restore-full-unite-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, FULL);
  const clinic = `C-R${tag}`;
  const ids = appointments.map(([name]) => `${name}-${tag}`);
  const appt = (aid: string, start: string): UniteAppointment => ({
    AppointmentId: aid,
    ClinicId: clinic,
    DoctorId: `D-R${tag}`,
    PatientPIN: `P-${aid}`,
    PatientName: `Quillfeather ${aid}`,
    PatientMobile: `+97150778${String(9000 + ++seq).slice(-4)}`,
    StartTime: start,
    EndTime: start.replace(/:00$/, ':30'),
    StatusCode: 'AAC',
    VisitType: 'Check-up',
  });
  sim.seedClinics([{ ClinicId: clinic, Name: 'Clinic R' }]);
  sim.seedDoctors([{ DoctorId: `D-R${tag}`, ClinicId: clinic, Name: 'Dr R' }]);
  sim.seed(
    clinic,
    appointments.map(([, start], i) => appt(ids[i] as string, start)),
  );
  await t.db.withTenant(tenantId, async (tx) => {
    const c = {
      ...ctxOf(tx),
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
    };
    const conn = await createConnection(c, {
      name: `Restore Unite ${tag}`,
      environment: 'sandbox',
      credentialRef: `sec_unite_connection_${'0'.repeat(32)}`,
    });
    await bindLocation(c, conn.id, { locationId: loc, externalClinicId: clinic });
  });
  const count = (table: string, where = 'true') =>
    n(`select count(*)::int as n from ${table} where tenant_id = $1 and ${where}`, [tenantId]);
  const links = async () =>
    (
      await root.query(
        'select id::text as id, booking_id::text as b, appointment_id as a from platform.booking_external_link where tenant_id = $1 order by id',
        [tenantId],
      )
    ).rows as { id: string; b: string; a: string }[];
  const windows = async () =>
    (
      await root.query(
        'select max(last_complete_at) as at, max(consecutive_failures)::int as f from platform.unite_window_state where tenant_id = $1',
        [tenantId],
      )
    ).rows[0] as { at: Date; f: number };
  /** the booking and the Contact the poll made for an appointment */
  const madeFor = async (aid: string) =>
    (
      await root.query(
        `select l.booking_id::text as booking, a.contact_id::text as contact
           from platform.booking_external_link l join platform.booking_attendee a on a.booking_id = l.booking_id
          where l.tenant_id = $1 and l.appointment_id = $2`,
        [tenantId, aid],
      )
    ).rows[0] as { booking: string; contact: string };
  /** the disaster: every booking, attendee and Unite link of the tenant is lost */
  const loseBookings = async () => {
    await wipe.query('delete from platform.booking_external_link where tenant_id = $1', [tenantId]);
    await wipe.query('delete from platform.booking_attendee where tenant_id = $1', [tenantId]);
    await wipe.query('delete from platform.booking where tenant_id = $1', [tenantId]);
  };
  return { tenantId, membershipId: m.membershipId, ids, count, links, windows, madeFor, loseBookings };
}
/** the next scheduled polls: 20 minutes of the clock, the worker run after each 5 */
async function polls(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    clock.advance(5 * 60_000);
    await drain();
  }
}

describe('finding 1: the Unite poll after a restore', () => {
  it('the restored bookings keep their Unite links: the next poll against Unite returning the same appointments adds no booking, no business event and no sending or automation work; with the links deleted the same poll adds them again', async () => {
    const u = await uniteWorld('links', [
      ['R1', '2026-12-22 16:00'],
      ['R2', '2026-12-22 17:00'],
    ]);
    await polls(); // the first load: two bookings, each linked to its appointment
    const linked = await u.links();
    expect(linked).toHaveLength(2);
    const { id } = await takeExport({ tenantId: u.tenantId, membershipId: u.membershipId });

    await u.loseBookings();
    await maintenance(u.tenantId);
    const report = await restoreTenant(deps(), { tenantId: u.tenantId, exportId: id, confirm: true });
    expect(report.perEntity.booking_external_links).toBe(2);
    expect(report.rebuilt).not.toContain('unite_confirmation_sweep');
    expect(await u.links()).toEqual(linked);
    await normal(u.tenantId);
    await drain(); // the rebuilds the restore queued
    const before = {
      bookings: await u.count('platform.booking'),
      events: await events(u.tenantId),
      outbox: await outbox(u.tenantId),
      work: (
        await root.query('select id::text as id from platform.work_item where tenant_id = $1', [u.tenantId])
      ).rows.map((r: { id: string }) => r.id),
      lastComplete: (await u.windows()).at,
    };
    expect(before.bookings).toBe(2);

    await polls(); // the next scheduled polls read the same two appointments from Unite
    expect((await u.windows()).at.getTime()).toBeGreaterThan(before.lastComplete.getTime()); // the poll really ran
    expect(await u.count('platform.booking')).toBe(2);
    expect(await u.links()).toEqual(linked);
    expect(await events(u.tenantId)).toBe(before.events);
    expect(await outbox(u.tenantId)).toBe(before.outbox);
    const newKinds = (
      await root.query(
        'select distinct kind from platform.work_item where tenant_id = $1 and not (id::text = any($2)) order by 1',
        [u.tenantId, before.work],
      )
    ).rows.map((r: { kind: string }) => r.kind);
    for (const k of newKinds) expect(['platform.feed_sequence', 'unite.poll', 'unite.watch']).toContain(k);

    // the check that the links are what keeps it quiet: without them the same poll adds both appointments again
    await wipe.query('delete from platform.booking_external_link where tenant_id = $1', [u.tenantId]);
    await polls();
    expect(await u.count('platform.booking')).toBe(4);
  });

  it('an erased Unite patient (erased before the export, and after it): neither booking nor link comes back; after Unite changes their appointments the poll completes, moves the other booking and brings back nothing of them', async () => {
    const u = await uniteWorld('erased', [
      ['EB', '2026-12-22 16:00'], // erased before the export
      ['EA', '2026-12-22 17:00'], // erased after the export
      ['OK', '2026-12-22 18:00'], // nobody erased
    ]);
    const [before, after, kept] = u.ids as [string, string, string];
    await polls();
    expect(await u.links()).toHaveLength(3);
    const madeBefore = await u.madeFor(before);
    const madeAfter = await u.madeFor(after);
    const madeKept = await u.madeFor(kept);
    await erase(u.tenantId, madeBefore.contact);
    await drain();
    const { id } = await takeExport({ tenantId: u.tenantId, membershipId: u.membershipId });
    await erase(u.tenantId, madeAfter.contact);
    await drain();

    await u.loseBookings();
    await maintenance(u.tenantId);
    const report = await restoreTenant(deps(), { tenantId: u.tenantId, exportId: id, confirm: true });
    // only the booking of the person nobody erased comes back, with its link; the two erased people are counted
    expect((await u.links()).map((l) => l.a)).toEqual([kept]);
    expect(
      (await root.query('select id::text as id from platform.booking where tenant_id = $1', [u.tenantId]))
        .rows,
    ).toEqual([{ id: madeKept.booking }]);
    expect(report.skippedErasedIds).toBe(2);
    for (const x of [madeBefore.contact, madeAfter.contact, madeBefore.booking, madeAfter.booking])
      expect(JSON.stringify(report)).not.toContain(x);
    await normal(u.tenantId);
    await drain();

    // Unite changes all three appointments; the poll must complete and keep syncing the Location
    sim.editAppointment(before, { StartTime: '2026-12-22 19:00', EndTime: '2026-12-22 19:30' });
    sim.editAppointment(after, { StartTime: '2026-12-22 20:00', EndTime: '2026-12-22 20:30' });
    sim.editAppointment(kept, { StartTime: '2026-12-22 21:00', EndTime: '2026-12-22 21:30' });
    const last = (await u.windows()).at;
    await polls();
    const w = await u.windows();
    expect(w.at.getTime()).toBeGreaterThan(last.getTime());
    expect(w.f).toBe(0);
    expect(
      await n('select count(*)::int as n from platform.work_item where tenant_id = $1 and state = $2', [
        u.tenantId,
        'dead',
      ]),
    ).toBe(0);
    // the other booking moved with Unite
    const moved = (
      await root.query('select starts_at from platform.booking where tenant_id = $1 and id = $2', [
        u.tenantId,
        madeKept.booking,
      ])
    ).rows[0].starts_at as Date;
    expect(moved.toISOString()).toBe('2026-12-22T17:00:00.000Z'); // 21:00 in Dubai
    // nothing of the erased people came back: one booking, one link, no active Contact of theirs
    expect(await u.count('platform.booking')).toBe(1);
    expect((await u.links()).map((l) => l.a)).toEqual([kept]);
    expect(await u.count('contact.contact', `status = 'active' and name like 'Quillfeather E%'`)).toBe(0);
    expect(
      await u.count('platform.booking_external_link', `appointment_id = any(array['${before}', '${after}'])`),
    ).toBe(0);
  });
});
