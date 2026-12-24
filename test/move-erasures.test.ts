// M12-02f (PADR-029, 030, 042): people erased in the old clinic stay erased in the new one. Written from the task's criteria
// (docs/build/TASKS-M12.md, M12-02f). Real PostgreSQL 18, the real export, move, erasure and worker pools. Synthetic data only
// (phone range 971500055xxx, .invalid); time from the TestClock.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactTimeErasureHook } from '../src/app/compose.ts';
import { feedRules } from '../src/app/feed-rules.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { createMessageErasure, senderErasedAt } from '../src/app/message-erasure.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import {
  addContactPoint,
  type ContactCtx,
  clearErasedContact,
  contactErasureKind,
  createContact,
  eraseContact,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  registerConversationPermissions,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database, TenantTx } from '../src/platform/db/index.ts';
import { exportFolder } from '../src/platform/export/core.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { ensureFeedPurge, registerFeedPurge } from '../src/platform/feed/purge.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { scheduleSweep } from '../src/platform/inbound/sweep.ts';
import { createSimulatedLeadAds, registerLeadSweep } from '../src/platform/leadads/index.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { cancelMove, exportForMove, moveTenant, type RestoreSink } from '../src/platform/restore/index.ts';
import {
  type FingerprintKeys,
  fingerprintKeys,
  isErasedValue,
  recordErasure,
} from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { checkTransition, endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport, nothingToRelease, proofOfEarlierExport, remindersDone } from './support/move.ts';
import { bearerCall, postToken, registerClient, tokenForm } from './support/service-client.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1206' };
const ROOT_KEY = Buffer.alloc(32, 6);
const FILE_KEY = randomBytes(32);
const KEYS = fingerprintKeys(ROOT_KEY);
const clock = new TestClock('2026-12-23T06:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
/** Meta, simulated */
const pages = createSimulatedLeadAds({ clock });
const catalogue = registerConversationPermissions(registerContactPermissions(platformPermissions()));

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it writes the threads, and plays what nobody can do */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-move-erasures-test-'));
  files = createFiles({ dir, encryptionKey: FILE_KEY });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
  registerFeedPurge(registry, { clock });
  registerLeadSweep(registry, { clock, resolve: async () => pages.channel });
  runtime.inbound.leads = {
    resolve: async () => pages.channel,
    intake: createLeadIntake({ clock, keys: KEYS, bus: runtime.bus }),
  };
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a clinic, its people and their messages ------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  loc: string;
  memberId: string;
  connectionId: string;
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const digits = () => `971500055${String(++seq).padStart(3, '0')}`;
const EXPORTER = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
];

async function clinic(label: string): Promise<Clinic> {
  const { tenantId, locationIds } = await makeTenant(t.db, `Erasures ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `era-${seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, EXPORTER);
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-era-${seq}-${uuidv7()}`),
      phoneNumberId: `era-number-${seq}`,
      displayPhone: '+971500000000',
      wabaId: `era-waba-${seq}`,
    }),
  );
  return { tenantId, loc: locationIds[0] as string, memberId: m.membershipId, connectionId };
}
/** the ids are the same in both clinics of a move */
const person = (c: Clinic, values: { phone?: string; email?: string } = {}): Promise<string> =>
  t.db.withTenant(c.tenantId, async (tx) => {
    const k = await createContact(ctxOf(tx), { name: `Synthetic ${++seq}`, locationId: c.loc });
    if (values.phone) await addContactPoint(ctxOf(tx), k.id, { kind: 'phone', value: `+${values.phone}` });
    if (values.email) await addContactPoint(ctxOf(tx), k.id, { kind: 'email', value: values.email });
    return k.id;
  });
const insert = async (table: string, row: Record<string, unknown>): Promise<string> => {
  const full: Record<string, unknown> = { id: uuidv7(), ...row };
  const cols = Object.keys(full);
  await wipe.query(
    `insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(full),
  );
  return String(full.id);
};
/** a thread nobody is linked to, with one message */
async function strangerWrites(c: Clinic, key: string): Promise<void> {
  const at = new Date(clock.now().getTime() - HOUR);
  const conversation_id = await insert('conversation.conversation', {
    tenant_id: c.tenantId,
    channel: 'whatsapp',
    identity_state: 'held_for_staff',
    location_id: c.loc,
    created_at: at,
    updated_at: at,
  });
  await insert('inbound.whatsapp_conversation', {
    tenant_id: c.tenantId,
    connection_id: c.connectionId,
    contact_wa_id: key,
    sender_kind: 'phone',
    conversation_id,
    last_inbound_at: at,
    window_expires_at: at,
    created_at: at,
    updated_at: at,
  });
  await insert('conversation.message_stub', {
    tenant_id: c.tenantId,
    conversation_id,
    direction: 'inbound',
    body: 'Quorvelle words',
    provider_message_id: `era-message-${++seq}`,
    sent_at: at,
    created_at: at,
  });
}
const erase = (tenantId: string, contactId: string, keys: FingerprintKeys = KEYS) =>
  t.db.withTenant(tenantId, (tx) =>
    eraseContact(ctxOf(tx), contactId, {
      keys,
      messages: createMessageErasure(keys),
      hooks: [conversationErasureHook, contactTimeErasureHook],
      grants: new Grants(
        ['contacts.view', 'contacts.erase', 'retention_hold.view', 'retention.manage'].map((permission) => ({
          permission,
          scope: { type: 'tenant' as const },
        })),
      ),
    }),
  );

// ---- the engine -------------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `era-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Erasures target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
async function takeExport(c: Pick<Clinic, 'tenantId' | 'memberId'>): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.memberId, correlationId: uuidv7() }),
  );
  await drain();
  clock.advance(HOUR);
  return id;
}
interface MoveOptions {
  sinks?: readonly RestoreSink[];
  confirm?: boolean;
  /** the export was made by `export-for-move`: the move is the real one, without the proof the helper writes */
  real?: boolean;
  batchSize?: number;
  db?: Database;
}
const move = (from: string, exportId: string, to: string, o: MoveOptions = {}) =>
  (o.real ? moveTenant : moveEarlierExport)(
    {
      db: o.db ?? t.db,
      clock,
      registry,
      files,
      batchSize: o.batchSize ?? 3,
      ...(o.sinks ? { sinks: o.sinks } : {}),
    },
    { fromTenantId: from, exportId, toTenantId: to, confirm: o.confirm ?? true, ...OPS },
  );
/** the real sinks; right before the audit rows, when everything else is loaded, `act` runs in the old clinic */
const andThen = (act: () => Promise<unknown>): RestoreSink[] =>
  RESTORE_SINKS.map((s) =>
    s.entity === 'audit_entries'
      ? {
          ...s,
          before: async () => {
            await act();
          },
        }
      : s,
  );
/** the real database; `act` runs once, before the first tenant transaction for which `when` says yes */
function between(
  when: (tenantId: string) => boolean | Promise<boolean>,
  act: () => Promise<unknown>,
): Database {
  let done = false;
  return new Proxy(t.db, {
    get: (real, name) => {
      const value = Reflect.get(real, name, real);
      if (typeof value !== 'function') return value;
      if (name !== 'withTenant') return value.bind(real);
      return async (...args: unknown[]) => {
        if (!done && (await when(args[0] as string))) {
          done = true;
          await act();
        }
        return value.apply(real, args);
      };
    },
  });
}
/** `act` runs in the old clinic between the last batch of rows and the run's next transaction */
function afterLast(act: () => Promise<unknown>): Pick<MoveOptions, 'sinks' | 'db' | 'batchSize'> {
  let last = false;
  const sinks = RESTORE_SINKS.map(
    (s): RestoreSink =>
      s.entity === 'audit_entries'
        ? {
            ...s,
            load: async (tx, rows, ctx) => {
              last = true;
              return s.load(tx, rows, ctx);
            },
          }
        : s,
  );
  return { sinks, db: between(() => last, act), batchSize: 500 };
}
const n = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1 and ${where}`, [tenantId]))
    .rows[0].n;
const marked = async (tenantId: string): Promise<boolean> =>
  (await root.query('select move_loaded_at from platform.tenant where id = $1', [tenantId])).rows[0]
    .move_loaded_at !== null;
const LATE = { code: 'source_erased_during_move' };

describe('somebody erased in the old clinic while the move runs, after their records were loaded', () => {
  it('the move is refused, and refused again by every later run: what was loaded is still there', async () => {
    const c = await clinic('late');
    const gone = await person(c, { phone: digits() });
    await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await expect(
      move(c.tenantId, exportId, to, { sinks: andThen(() => erase(c.tenantId, gone)) }),
    ).rejects.toMatchObject(LATE);
    expect(await n('contact.contact', to, `id = '${gone}'`)).toBe(1);
    for (const confirm of [true, true, false])
      await expect(move(c.tenantId, exportId, to, { confirm })).rejects.toMatchObject(LATE);
    expect(await marked(to)).toBe(false);

    // the same with only a record that belongs to the person left in the new clinic
    await wipe.query('delete from contact.contact where tenant_id = $1 and id = $2', [to, gone]);
    expect(await n('contact.contact_point_link', to, `contact_id = '${gone}'`)).toBe(1);
    await expect(move(c.tenantId, exportId, to)).rejects.toMatchObject(LATE);
    // and with only an audit row about them, which a move stores under another id
    await wipe.query('delete from contact.contact_point_link where tenant_id = $1 and contact_id = $2', [
      to,
      gone,
    ]);
    await wipe.query('delete from contact.contact_point where tenant_id = $1', [to]);
    expect(await n('platform.audit_log', to, `entity_id = '${gone}'`)).toBe(0);
    await wipe.query(
      `insert into platform.audit_log select (jsonb_populate_record(l, jsonb_build_object('tenant_id', $1::text,
          'id', md5($1::text || ':' || l.id::text)::uuid))).* from platform.audit_log l
        where l.tenant_id = $2 and l.entity_id = $3 and l.action not like 'retention.%' order by l.id limit 1`,
      [to, c.tenantId, gone],
    );
    expect(await n('platform.audit_log', to, `entity_id = '${gone}'`)).toBe(1);
    await expect(move(c.tenantId, exportId, to)).rejects.toMatchObject(LATE);
    expect(await marked(to)).toBe(false);
  }, 120_000);

  it('only their WhatsApp history was loaded, and nothing in the export says whose it is: the same', async () => {
    const c = await clinic('late sender');
    const key = digits();
    await strangerWrites(c, key);
    await person(c); // so that the export has audit rows, where `andThen` waits
    const exportId = await takeExport(c);
    // recognised by the staff after the export
    const gone = await person(c, { phone: key });
    await enter(c.tenantId);
    const to = await target();
    await expect(
      move(c.tenantId, exportId, to, { sinks: andThen(() => erase(c.tenantId, gone)) }),
    ).rejects.toMatchObject(LATE);
    expect(await n('conversation.message_stub', to, "body like 'Quorvelle%'")).toBe(1);
    await expect(move(c.tenantId, exportId, to)).rejects.toMatchObject(LATE);
    expect(await marked(to)).toBe(false);
  }, 60_000);

  it('erased before their records were loaded: they stay out, and the move goes on, also when it is run again', async () => {
    const c = await clinic('early');
    const gone = await person(c, { phone: digits() });
    const stays = await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    await erase(c.tenantId, gone);
    await enter(c.tenantId);
    const to = await target();
    for (let i = 0; i < 2; i++) {
      const r = await move(c.tenantId, exportId, to);
      expect([r.marked, r.skippedErasedIds]).toEqual([true, 1]);
    }
    expect((await root.query('select id from contact.contact where tenant_id = $1', [to])).rows).toEqual([
      { id: stays },
    ]);
  }, 60_000);

  it('a visit of two people, one erased after the export: the visit comes with the other one, and the move goes on, also a second time; erased after the load: refused', async () => {
    const visitOf = async (c: Clinic, people: string[]): Promise<string> => {
      const at = clock.now();
      const service_id = await insert('platform.booking_service', {
        tenant_id: c.tenantId,
        name: `Synthetic service ${++seq}`,
        duration_minutes: 30,
        group_capacity: 2,
      });
      const booking_id = await insert('platform.booking', {
        tenant_id: c.tenantId,
        location_id: c.loc,
        service_id,
        starts_at: new Date(at.getTime() - 48 * HOUR),
        ends_at: new Date(at.getTime() - 47 * HOUR),
        capacity: 2,
        updated_at: at,
      });
      for (const contact_id of people)
        await insert('platform.booking_attendee', {
          tenant_id: c.tenantId,
          booking_id,
          contact_id,
          updated_at: at,
        });
      return booking_id;
    };
    const c = await clinic('shared visit');
    const phone = digits();
    const [gone, stays] = [await person(c, { phone }), await person(c, { phone: digits() })];
    const visit = await visitOf(c, [gone, stays]);
    const exportId = await takeExport(c);
    await erase(c.tenantId, gone);
    await enter(c.tenantId);
    const to = await target();
    for (let i = 0; i < 2; i++) {
      const r = await move(c.tenantId, exportId, to);
      expect([r.marked, r.skippedErasedIds]).toEqual([true, 1]);
    }
    const rows = async (table: string, column: string) =>
      (await root.query(`select ${column} as id from ${table} where tenant_id = $1`, [to])).rows;
    expect(await rows('platform.booking', 'id')).toEqual([{ id: visit }]);
    expect(await rows('platform.booking_attendee', 'contact_id')).toEqual([{ id: stays }]);
    expect(await rows('contact.contact', 'id')).toEqual([{ id: stays }]);
    expect(await known(to, 'phone', `+${phone}`)).toBe(true);

    const d = await clinic('shared visit late');
    const late = await person(d, { phone: digits() });
    await visitOf(d, [late, await person(d, { phone: digits() })]);
    const second = await takeExport(d);
    await enter(d.tenantId);
    const other = await target();
    await expect(
      move(d.tenantId, second, other, { sinks: andThen(() => erase(d.tenantId, late)) }),
    ).rejects.toMatchObject(LATE);
    await expect(move(d.tenantId, second, other)).rejects.toMatchObject(LATE);
    expect(await marked(other)).toBe(false);
  }, 120_000);
});

// ---- the erasures in the new clinic --------------------------------------------------------------------------------------
const known = (tenantId: string, kind: 'phone' | 'email', value: string) =>
  t.db.withTenant(tenantId, (tx) => isErasedValue(tx, KEYS, kind, value));
const copiedRows = async (tenantId: string): Promise<{ entries: number; prints: number }> => ({
  entries: await n('platform.erasure_ledger', tenantId),
  prints: await n('platform.erasure_fingerprint', tenantId),
});
const loadedAudit = async (tenantId: string) =>
  (
    await root.query(
      `select data from platform.audit_log where tenant_id = $1 and action = 'tenant.restored' order by id`,
      [tenantId],
    )
  ).rows.map((x) => [x.data.n_erasure_entries_copied, x.data.n_erasure_fingerprint_rows_copied]);
/** a form or a Meta lead with this phone, as the inbox processor hands it on */
const leadWith = (tenantId: string, phone: string) =>
  t.db.withTenant(tenantId, (tx) =>
    createLeadIntake({ clock, keys: KEYS, bus: runtime.bus }).createLead({
      tx,
      registry,
      correlationId: uuidv7(),
      channel: 'website',
      intake: {
        contact: { fullName: 'Synthetic Lead', firstName: null, lastName: null, phone, email: null },
        identified: true,
        inquiryFields: [],
        locationId: null,
        locationFrom: 'none',
        consents: [],
        unmapped: [],
      },
      sourceCategory: 'website',
      attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
      leadRef: uuidv7(),
      consentSource: 'website_form',
      submittedAt: clock.now(),
    }),
  );
const madeByLeads = async (tenantId: string) => ({
  people: await n('contact.contact', tenantId),
  leads: await n('inquiry.inquiry', tenantId),
  events: await n('platform.business_event', tenantId),
  jobs: await n('platform.work_item', tenantId),
  runs: await n('platform.workflow_run', tenantId),
});
const run = (tool: string, ...args: string[]) => runWith({}, tool, ...args);
const runWith = (env: Record<string, string>, tool: string, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(
      process.execPath,
      [`tools/ops/${tool}.ts`, ...args, '--operator', OPS.operator, '--ticket', OPS.ticket],
      {
        timeout: 90_000,
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'test',
          CRM_DB_HOST: t.config.host,
          CRM_DB_PORT: String(t.config.port),
          CRM_DB_NAME: t.name,
          CRM_DB_PASSWORD: DB_PASSWORD,
          CRM_DEV_SECRETS_DIR: dir,
          CRM_ERASURE_FINGERPRINT_KEY: ROOT_KEY.toString('base64'),
          FILES_ROOT: dir,
          FILES_ENCRYPTION_KEY: FILE_KEY.toString('base64'),
          ...env,
        },
      },
      (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: `${stdout}\n${stderr}` }),
    ),
  );
const open = (tenantId: string) =>
  endMaintenance(t.db, { tenantId, reason: 'move', ...OPS, clock, registry });
const readyToOpen = async (tenantId: string) => {
  await nothingToRelease(t.db, clock, tenantId);
  await remindersDone(t.db, clock, tenantId);
};

describe('the new clinic knows who was erased in the old one', () => {
  it('a lead, a message and an address of theirs are recognised; twice the same move adds nothing; a third clinic is not concerned; also after a second move and without the old clinic', async () => {
    const c = await clinic('known');
    const phone = `+${digits()}`;
    const email = `gone-${seq}@example.invalid`;
    const gone = await person(c, { phone: phone.slice(1), email });
    await person(c, { phone: digits() });
    const other = await clinic('third');
    const elsewhere = digits(); // erased in that unrelated clinic
    await erase(other.tenantId, await person(other, { phone: elsewhere }));
    await erase(c.tenantId, gone);
    const at = clock.now();
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const before = await copiedRows(c.tenantId);
    expect(before.entries).toBe(1);
    for (let i = 0; i < 2; i++) {
      await move(c.tenantId, exportId, to);
      expect(await copiedRows(to)).toEqual(before);
    }
    expect(await loadedAudit(to)).toEqual([
      [before.entries, before.prints],
      [0, 0],
    ]);
    const entry =
      'select id, record_id, related_ids, erased_at, keep_until from platform.erasure_ledger where tenant_id = $1';
    expect((await root.query(entry, [to])).rows).toEqual((await root.query(entry, [c.tenantId])).rows);
    // a person of the other clinic is not named
    expect(await n('platform.erasure_ledger', to, 'erased_by is not null')).toBe(0);

    const recognised = async (tenantId: string) => {
      expect(await known(tenantId, 'phone', phone)).toBe(true);
      expect(await known(tenantId, 'email', email)).toBe(true);
      expect(await known(tenantId, 'phone', `+${digits()}`)).toBe(false);
      // nothing an automation starts from: no event of any kind, and no job
      const before = await madeByLeads(tenantId);
      expect(await leadWith(tenantId, phone)).toEqual({ outcome: 'erased' });
      expect(await madeByLeads(tenantId)).toEqual(before);
      // what the inbox asks for a message: one sent before this moment is blanked, a later one is a new person
      const asked = await t.db.withTenant(tenantId, (tx) =>
        senderErasedAt(KEYS)(tx, { kind: 'phone', key: phone.slice(1) }),
      );
      expect(asked).toEqual(at);
    };
    await recognised(to);
    expect(await known(other.tenantId, 'phone', `+${elsewhere}`)).toBe(true);
    expect(await known(to, 'phone', `+${elsewhere}`)).toBe(false);
    // (and a person who is let in does make them all, so the look above is not an empty one)
    const had = await madeByLeads(to);
    expect((await leadWith(to, `+${elsewhere}`)).outcome).toBe('created');
    const after = await madeByLeads(to);
    expect([after.people, after.leads]).toEqual([had.people + 1, had.leads + 1]);
    expect(after.events).toBeGreaterThan(had.events);
    expect(await known(other.tenantId, 'phone', phone)).toBe(false);
    expect((await leadWith(other.tenantId, phone)).outcome).toBe('created');

    // moved on: the fingerprints still name the clinic that made them
    await readyToOpen(to);
    await open(to);
    const m = await addStaffMember(t.db, testKeys(), { tenantId: to, email: `era-${++seq}@example.invalid` });
    await grantPermissions(t.db, to, { kind: 'membership', id: m.membershipId }, EXPORTER);
    const second = await takeExport({ tenantId: to, memberId: m.membershipId });
    // no file of the export has a fingerprint or a value (the ids of the erasure are in the audit rows of the old clinic)
    const prints = (
      await root.query(
        `select encode(fingerprint, 'hex') as hex, encode(fingerprint, 'base64') as b64
           from platform.erasure_fingerprint where tenant_id = $1`,
        [to],
      )
    ).rows.flatMap((x) => Object.values(x) as string[]);
    expect(prints.length).toBeGreaterThan(0);
    const written = (await files.list(to)).filter((f) => f.includes(second));
    expect(written.length).toBeGreaterThan(5);
    const everything = (
      await Promise.all(written.map(async (f) => (await files.get(to, f)).toString('utf8')))
    ).join('\n');
    expect(everything).toContain(to); // it was read, and in clear
    for (const x of [...prints, phone.slice(1), email]) expect(everything, x).not.toContain(x);
    await enter(to);
    const third = await target();
    await move(to, second, third);
    expect(await n('platform.erasure_fingerprint', third, `key_owner = '${c.tenantId}'`)).toBe(before.prints);
    for (const table of ['platform.erasure_fingerprint', 'platform.erasure_ledger'])
      await wipe.query(`delete from ${table} where tenant_id = any($1)`, [[c.tenantId, to]]);
    await recognised(third);
  }, 180_000);

  it('the same number erased in both clinics: the later date counts, and both keys must fit', async () => {
    const c = await clinic('both');
    const phone = digits();
    await erase(c.tenantId, await person(c, { phone }));
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    // the new clinic erased somebody with this number itself, later
    const own = clock.now();
    await t.db.withTenant(to, (tx) =>
      recordErasure({ tx, clock, actor: ctxOf(tx).actor }, KEYS, {
        entityType: 'contact',
        recordId: uuidv7(),
        phones: [`+${phone}`],
      }),
    );
    await move(c.tenantId, exportId, to);
    expect((await copiedRows(to)).entries).toBe(2);
    expect(
      await t.db.withTenant(to, (tx) => senderErasedAt(KEYS)(tx, { kind: 'phone', key: phone })),
    ).toEqual(own);
  }, 60_000);

  it('with a key that is not the one of the erasures the move is refused before the old clinic closes, also in a dry run', async () => {
    const c = await clinic('key');
    await erase(c.tenantId, await person(c, { phone: digits() }));
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await wipe.query(
      `update platform.erasure_fingerprint set fingerprint = sha256(fingerprint) where tenant_id = $1`,
      [c.tenantId],
    );
    for (const confirm of [false, true])
      await expect(move(c.tenantId, exportId, to, { confirm })).rejects.toMatchObject({
        code: 'fingerprint_key_wrong',
      });
    await proofOfEarlierExport(t.db, c.tenantId, exportId);
    // no key at all: the command says what to set
    const told = await runWith(
      { CRM_ERASURE_FINGERPRINT_KEY: '' },
      'restore-tenant',
      ...['move', '--from', c.tenantId, '--export', exportId, '--to', to, '--confirm'],
    );
    expect(told.code).not.toBe(0);
    expect(told.out).toContain('fingerprint_key_missing');
    expect(told.out).toContain('Run the command with the settings of the API.');
    const mark = await root.query('select moved_to from platform.tenant where id = $1', [c.tenantId]);
    expect(mark.rows[0].moved_to).toBeNull();
  }, 60_000);

  it('stopped in the middle of the copy: no marker; the same move again finishes it', async () => {
    const c = await clinic('stopped');
    const phone = digits();
    await erase(c.tenantId, await person(c, { phone }));
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await root.query(`
      create function platform.synthetic_stop() returns trigger language plpgsql as
        $$ begin raise exception 'synthetic stop'; end $$;
      create trigger synthetic_stop before insert on platform.erasure_fingerprint
        for each row when (new.tenant_id = '${to}') execute function platform.synthetic_stop()`);
    try {
      await expect(move(c.tenantId, exportId, to)).rejects.toThrow();
    } finally {
      await root.query('drop function platform.synthetic_stop() cascade');
    }
    expect([await marked(to), await copiedRows(to)]).toEqual([false, { entries: 0, prints: 0 }]);
    await move(c.tenantId, exportId, to);
    expect([await marked(to), await known(to, 'phone', `+${phone}`)]).toEqual([true, true]);
  }, 60_000);

  it('erased between the copy and the end of the move: no marker; the same move again brings it', async () => {
    const c = await clinic('last look');
    await erase(c.tenantId, await person(c, { phone: digits() }));
    const exportId = await takeExport(c);
    const phone = digits();
    const gone = await person(c, { phone }); // after the export, so nothing of them is loaded
    await enter(c.tenantId);
    const to = await target();
    const copied = async () => (await copiedRows(to)).entries > 0;
    await expect(
      move(c.tenantId, exportId, to, { db: between(copied, () => erase(c.tenantId, gone)) }),
    ).rejects.toMatchObject({ code: 'erasures_not_copied' });
    expect(await marked(to)).toBe(false);
    await move(c.tenantId, exportId, to);
    expect([await marked(to), await known(to, 'phone', `+${phone}`)]).toEqual([true, true]);
  }, 60_000);

  it('their id answers 410 to who may see every Contact, then 404; 404 for one Location and for another clinic', async () => {
    const c = await clinic('answer');
    const gone = await person(c);
    const exportId = await takeExport(c);
    await erase(c.tenantId, gone);
    await enter(c.tenantId);
    const { tenantId: to, adminMembershipId, locationIds } = await makeTenant(t.db, `Answer ${++seq}`, 'AE');
    await enter(to);
    await move(c.tenantId, exportId, to);
    await readyToOpen(to);
    await open(to);
    const apiClock = new TestClock(clock.now().toISOString());
    const api = await startApi(t.db, apiClock, {
      registry,
      permissions: catalogue,
      configure: (server) => {
        registerContactRoutes(server.app, server.pipeline, {
          clock: apiClock,
          registry,
          permissions: catalogue,
        });
        registerErasureRoutes(server.app, server.pipeline, { clock: apiClock, registry, keys: KEYS });
      },
    });
    try {
      const rights = ['contacts.view', 'retention.manage', 'retention_hold.view'];
      const get = async (cookie: string) =>
        (await fetch(`${api.base}/v1/contacts/${gone}`, withSession(cookie))).status;
      const post = async (cookie: string) =>
        (
          await fetch(`${api.base}/v1/contacts/${gone}/erasure`, {
            method: 'POST',
            ...withSession(cookie, { 'idempotency-key': uuidv7() }),
          })
        ).status;
      const session = (tenantId: string, id: string) =>
        makeSession(t.db, tenantId, id, apiClock.now(), rights);
      const admin = await session(to, adminMembershipId as string);
      expect([await get(admin), await post(admin)]).toEqual([410, 410]);

      const m = await addStaffMember(t.db, testKeys(), {
        tenantId: to,
        email: `era-${++seq}@example.invalid`,
      });
      const local = await makeSession(t.db, to, m.membershipId, apiClock.now(), []);
      await grantPermissions(
        t.db,
        to,
        { kind: 'membership', id: m.membershipId },
        rights,
        locationIds[0] as string,
      );
      expect([await get(local), await post(local)]).toEqual([404, 404]);

      const other = await makeTenant(t.db, `Answer other ${++seq}`, 'AE');
      expect(await get(await session(other.tenantId, other.adminMembershipId as string))).toBe(404);

      apiClock.set(new Date(apiClock.now().getTime() + 36 * 24 * HOUR));
      expect(await get(await session(to, adminMembershipId as string))).toBe(404);
    } finally {
      await api.server.app.close(); // `stop` would close the database of the other tests too
    }
  }, 60_000);
});

describe('the first opening asks the old clinic once more', () => {
  it('somebody who was not loaded was erased after the move: refused, with the next command; after it the clinic opens', async () => {
    const c = await clinic('unloaded');
    await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    const phone = digits();
    const gone = await person(c, { phone }); // after the export
    await enter(c.tenantId);
    const to = await target();
    await move(c.tenantId, exportId, to);
    await erase(c.tenantId, gone);
    await readyToOpen(to);
    const refusedWith = { code: 'erasures_not_copied', ids: [gone] };
    await expect(open(to)).rejects.toMatchObject(refusedWith);
    await expect(checkTransition(t.db, 'end_maintenance', to)).rejects.toMatchObject(refusedWith);

    const told = await run('tenant-lifecycle', 'end-maintenance', '--tenant', to, '--reason', 'move');
    expect(told.out).toContain('Refused (erasures_not_copied)');
    const next = `move --from ${c.tenantId} --export ${exportId} --to ${to} --operator ${OPS.operator} --ticket ${OPS.ticket} --confirm`;
    expect(told.out).toContain(`npm run ops:restore-tenant -- ${next}`);
    expect(told.out).not.toContain(phone);

    clock.advance(HOUR);
    await move(c.tenantId, exportId, to);
    await readyToOpen(to);
    await open(to);
    expect(await known(to, 'phone', `+${phone}`)).toBe(true);
    // the real way of a lead: the Page's first sweep, the inbox, the processing. Theirs makes nothing, the other one arrives
    const page = `14120${++seq}`;
    const lead = (leadId: string, value: string) => ({
      leadId,
      formId: `2${page}`,
      createdAt: new Date(clock.now().getTime() - 5 * 60_000),
      adId: null,
      adsetId: null,
      campaignId: null,
      isOrganic: false,
      answers: [{ key: 'phone_number', values: [value] }],
      consents: [],
    });
    const newcomer = `+${digits()}`;
    pages.controls.addForm({ pageId: page, formId: `2${page}` });
    const sweep = async (l: ReturnType<typeof lead>) => {
      pages.controls.addLead(l);
      clock.advance(HOUR);
      await drain();
    };
    const routeId = await t.db.withConnector(to, (tx) => connectRoute(tx, 'meta_leadgen', page));
    await t.db.withTenant(to, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
    const had = await madeByLeads(to);
    await sweep(lead(`91${page}`, `+${phone}`));
    const outcomes = async () =>
      (
        await root.query(
          `select vendor_event_id as id, processed, lead_outcome as outcome from inbound.inbox
            where tenant_id = $1 and system = 'meta_leadgen' order by 1`,
          [to],
        )
      ).rows;
    expect(await outcomes()).toEqual([{ id: `91${page}`, processed: true, outcome: 'erased' }]);
    const now = await madeByLeads(to);
    expect([now.people, now.leads, now.events, now.runs]).toEqual([
      had.people,
      had.leads,
      had.events,
      had.runs,
    ]);
    await sweep(lead(`92${page}`, newcomer));
    expect((await outcomes())[1]).toMatchObject({ processed: true, outcome: 'created' });
    const after = await madeByLeads(to);
    expect(after.people).toBe(had.people + 1);
    expect(after.events).toBeGreaterThan(had.events); // the bus is there: a lead that counts does tell the automations
    // open once: the old clinic is not asked again, whatever happens to it
    await erase(c.tenantId, await person(c, { phone: digits() }));
    await enter(to);
    await remindersDone(t.db, clock, to);
    await open(to);
  }, 120_000);

  it('erased after the first look of the opening: the look under the lock refuses it', async () => {
    const c = await clinic('under lock');
    const gone = await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await move(c.tenantId, exportId, to);
    await readyToOpen(to);
    let looks = 0;
    const second = (tenantId: string) => tenantId === c.tenantId && ++looks === 2;
    await expect(
      endMaintenance(
        between(second, () => erase(c.tenantId, gone)),
        command(to),
      ),
    ).rejects.toMatchObject({ code: 'erasures_not_copied', ids: [gone] });
    const mode = await root.query('select mode from platform.tenant where id = $1', [to]);
    expect(mode.rows[0].mode).toBe('maintenance');
  }, 60_000);

  it('erased while the move runs a second time, after its last batch: refused, and the clinic still does not open', async () => {
    const c = await clinic('second run');
    const gone = await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await move(c.tenantId, exportId, to); // finished: it could be opened now
    clock.advance(HOUR);
    await expect(
      move(
        c.tenantId,
        exportId,
        to,
        afterLast(() => erase(c.tenantId, gone)),
      ),
    ).rejects.toMatchObject(LATE);
    clock.advance(HOUR);
    await readyToOpen(to);
    await expect(open(to)).rejects.toMatchObject({ code: 'erasures_not_copied', ids: [gone] });
  }, 60_000);

  it('the whole way out for somebody who was loaded: opening refused, the move again refused, cancelled, a new clinic, and they are nowhere in it', async () => {
    const c = await clinic('way out');
    const phone = digits();
    const gone = await person(c, { phone });
    const stays = await person(c, { phone: digits() });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const first = await target();
    await move(c.tenantId, exportId, first);
    await erase(c.tenantId, gone);
    await readyToOpen(first);
    await expect(open(first)).rejects.toMatchObject({ code: 'erasures_not_copied', ids: [gone] });

    const again = await run(
      'restore-tenant',
      ...['move', '--from', c.tenantId, '--export', exportId, '--to', first, '--confirm'],
    );
    expect(again.code).not.toBe(0);
    expect(again.out).toContain('source_erased_during_move');
    expect(again.out).toContain(`cancel-move --from ${c.tenantId} --to ${first}`);
    expect(again.out).not.toContain('run it again');
    // whatever steps the operator repeats, that clinic does not open
    await readyToOpen(first);
    await expect(open(first)).rejects.toMatchObject({ code: 'erasures_not_copied', ids: [gone] });

    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: first, confirm: true, ...OPS },
    );
    const second = await target();
    expect(await move(c.tenantId, exportId, second)).toMatchObject({ marked: true, skippedErasedIds: 1 });
    await readyToOpen(second);
    await open(second);
    expect((await root.query('select id from contact.contact where tenant_id = $1', [second])).rows).toEqual([
      { id: stays },
    ]);
    // no table of the new clinic holds the number, and only the ledger holds the id
    const tables = await root.query(
      `select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')`,
    );
    const holding: string[] = [];
    for (const { name } of tables.rows) {
      const hits = await root.query(
        `select 1 from ${name} x where tenant_id = $1 and (x::text like '%' || $2 || '%' or x::text like '%' || $3 || '%') limit 1`,
        [second, gone, phone],
      );
      if (hits.rows.length > 0) holding.push(name);
    }
    expect(holding).toEqual(['platform.erasure_ledger']);
    expect(await known(second, 'phone', `+${phone}`)).toBe(true);
  }, 180_000);
});

const exportOfMove = (c: Clinic, confirm = true) =>
  exportForMove(
    { db: t.db, clock, registry, files, permissions: catalogue },
    { tenantId: c.tenantId, membershipId: c.memberId, confirm, ...OPS },
  );
/** what a worker would have written on the clinic's one deletion job */
const job = async (c: Clinic, set: string): Promise<void> => {
  const r = await root.query(
    `update platform.work_item set ${set} where tenant_id = $1 and kind = 'contact.erasure'`,
    [c.tenantId],
  );
  expect(r.rowCount).toBe(1);
};

describe('the deletion job of an erasure has not run', () => {
  it('no export holds the number any more; one that others use, and one that wrote again, stay', async () => {
    const c = await clinic('held job');
    const [gone, shared, back, stranger] = [digits(), digits(), digits(), digits()];
    const erased = [
      await person(c, { phone: gone }),
      await person(c, { phone: shared }),
      await person(c, { phone: back }),
    ];
    await person(c, { phone: shared });
    const consent = (key: string) =>
      insert('inbound.whatsapp_consent', {
        tenant_id: c.tenantId,
        connection_id: c.connectionId,
        contact_wa_id: key,
        category: 'marketing',
        granted: true,
        evidence: 'staff',
        recorded_at: clock.now(),
      });
    for (const key of [gone, shared, stranger]) {
      await strangerWrites(c, key);
      await consent(key);
    }
    for (const id of erased) await erase(c.tenantId, id);
    clock.advance(2 * HOUR);
    await strangerWrites(c, back);
    await consent(back);
    await root.query(
      `update platform.work_item set not_before = $2 where tenant_id = $1 and kind = 'contact.erasure'`,
      [c.tenantId, new Date(clock.now().getTime() + 48 * HOUR)],
    );
    const exportId = await takeExport(c);
    // the rows are still in the clinic: the job is what deletes them
    expect(await n('inbound.whatsapp_conversation', c.tenantId, `contact_wa_id = '${gone}'`)).toBe(1);
    const manifest = (
      await root.query('select manifest from platform.tenant_export where id = $1 and state = $2', [
        exportId,
        'done',
      ])
    ).rows[0].manifest;
    const text = async (file: string) =>
      (await files.get(c.tenantId, `${exportFolder(exportId, manifest)}${file}`)).toString('utf8');
    for (const entity of ['whatsapp_conversations', 'whatsapp_consents']) {
      const rows = (await text(`${entity}.jsonl`))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l).contact_wa_id);
      expect(rows.sort()).toEqual([shared, back, stranger].sort());
    }
    for (const f of manifest.files) expect(await text(f.name)).not.toContain(gone);
  }, 60_000);

  it('a move is refused before the old clinic is closed, in the dry run too, until the job has run', async () => {
    const c = await clinic('held job and move');
    const gone = await person(c, { phone: digits() });
    await enter(c.tenantId);
    const exportId = (
      await exportForMove(
        { db: t.db, clock, registry, files, permissions: catalogue },
        { tenantId: c.tenantId, membershipId: c.memberId, confirm: true, ...OPS },
      )
    ).exportId as string;
    await drain();
    // past the API, which refuses an erasure in maintenance: the job waits, and the export was made before it
    await erase(c.tenantId, gone);
    const to = await target();
    for (const confirm of [false, true])
      await expect(move(c.tenantId, exportId, to, { real: true, confirm })).rejects.toMatchObject({
        code: 'erasure_unfinished',
      });
    const rows = await root.query('select moved_to, move_source from platform.tenant where id = any($1)', [
      [c.tenantId, to],
    ]);
    expect(rows.rows).toEqual(Array(2).fill({ moved_to: null, move_source: null }));
  }, 60_000);

  it("a job in a worker's hands when the clinic closes: the export waits until it has ended", async () => {
    const c = await clinic('job in hands');
    const gone = await person(c, { phone: digits() });
    await erase(c.tenantId, gone);
    const at = clock.now();
    await job(
      c,
      `state = 'claimed', attempt = 1, claimed_by = 'era', claimed_at = '${at.toISOString()}',
       lease_until = '${new Date(at.getTime() + 120_000).toISOString()}'`,
    );
    await enter(c.tenantId);
    await expect(exportOfMove(c)).resolves.toMatchObject({ requested: true, workInFlight: true });
    await drain();
    await expect(exportOfMove(c)).resolves.toMatchObject({ state: 'queued', errorCode: 'work_in_flight' });
    // that worker ends its job
    expect(await clearErasedContact(t.db, c.tenantId, gone)).toBe('done');
    await job(c, `state = 'done', finished_at = '${clock.now().toISOString()}', lease_until = null`);
    // the export looks again after a minute; the lease would still hold it, so only the end of the job lets it start
    clock.advance(61_000);
    await drain();
    await expect(exportOfMove(c)).resolves.toMatchObject({ state: 'done', errorCode: null });
  }, 60_000);

  it('a job that failed for good is refused too', async () => {
    const c = await clinic('dead job');
    await erase(c.tenantId, await person(c, { phone: digits() }));
    await job(c, `state = 'dead', attempt = 10, last_error_code = 'handler_failed'`);
    await enter(c.tenantId);
    for (const confirm of [false, true])
      await expect(exportOfMove(c, confirm)).rejects.toMatchObject({ code: 'erasure_unfinished' });
  }, 60_000);
});

describe('an erasure request that is open when the maintenance of the old clinic begins', () => {
  it.each([
    ['with an export from before the request', false],
    ['with the export of the move, made after the freeze', true],
  ])(
    'the maintenance waits for it, and the move brings it; one sent afterwards is refused and erases nobody: %s',
    async (_, real) => {
      const c = await clinic('open request');
      const phone = digits();
      const [first, second] = [await person(c, { phone }), await person(c, { phone: digits() })];
      let arrived = () => {};
      let go = () => {};
      const written = new Promise<void>((r) => {
        arrived = r;
      });
      const wait = new Promise<void>((r) => {
        go = r;
      });
      let openRequest: Promise<Response> | undefined;
      const api = await startApi(t.db, clock, {
        registry,
        permissions: catalogue,
        configure: (server) =>
          registerErasureRoutes(server.app, server.pipeline, {
            clock,
            registry,
            keys: KEYS,
            hooks: [
              async () => {
                arrived();
                await wait;
                return {};
              },
            ],
          }),
      });
      try {
        const cookie = await makeSession(t.db, c.tenantId, c.memberId, clock.now(), [
          'contacts.view',
          'retention.manage',
          'retention_hold.view',
        ]);
        const post = (id: string) =>
          fetch(`${api.base}/v1/contacts/${id}/erasure`, {
            method: 'POST',
            ...withSession(cookie, { 'idempotency-key': uuidv7() }),
          });
        let exportId = real ? '' : await takeExport(c);
        const request = post(first);
        openRequest = request;
        await Promise.race([
          written,
          request.then((r) => Promise.reject(new Error(`answered ${r.status} too early`))),
        ]);
        let frozen = false;
        const start = enter(c.tenantId).then(() => {
          frozen = true;
        });
        for (let i = 0; !frozen && i < 100; i++) {
          const waits = await root.query(
            `select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
            where not l.granted and l.locktype = 'advisory' and a.datname = current_database()`,
          );
          if (waits.rows.length > 0) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(frozen).toBe(false);
        go();
        expect((await request).status).toBe(202);
        await start;
        expect(await n('platform.erasure_ledger', c.tenantId)).toBe(1);

        expect((await post(second)).status).toBe(503);
        expect(await n('platform.erasure_ledger', c.tenantId)).toBe(1);
        if (real) {
          const ask = (confirm = true) =>
            exportForMove(
              { db: t.db, clock, registry, files, permissions: catalogue },
              { tenantId: c.tenantId, membershipId: c.memberId, confirm, ...OPS },
            );
          // the clinic closed before the deletion job of that request ran: no export and no move until it has
          for (const confirm of [false, true])
            await expect(ask(confirm)).rejects.toMatchObject({ code: 'erasure_unfinished' });
          expect(await n('platform.tenant_export', c.tenantId)).toBe(0);
          await endMaintenance(t.db, command(c.tenantId));
          await drain();
          await enter(c.tenantId);
          await ask();
          await drain();
          const made = await ask();
          expect(made).toMatchObject({ state: 'done', errorCode: null, damaged: false });
          exportId = made.exportId as string;
        }
        const to = await target();
        const moved = await move(c.tenantId, exportId, to, { real });
        expect(moved).toMatchObject({ marked: true, skippedErasedIds: 1 });
        // in the export of the move the person is gone already: only the history still names them, by id
        if (real)
          expect(Object.entries(moved.leftOutErased).flatMap(([e, rows]) => (rows > 0 ? [e] : []))).toEqual([
            'audit_entries',
          ]);
        expect((await root.query('select id from contact.contact where tenant_id = $1', [to])).rows).toEqual([
          { id: second },
        ]);
        expect(await copiedRows(to)).toMatchObject({ entries: 1 });
        expect(await known(to, 'phone', `+${phone}`)).toBe(true);
        await readyToOpen(to);
        await open(to);
      } finally {
        go();
        await openRequest?.catch(() => {}); // closed while it is open, its connection would hold the server for a minute
        await api.server.app.close(); // `stop` would close the database of the other tests too
      }
    },
    60_000,
  );
});

describe('a partner that was not told of the last erasure', () => {
  it('its old client still reads it in the feed of the old clinic after the move, also after more than 30 days', async () => {
    const c = await clinic('partner');
    const gone = await person(c, { phone: digits() });
    const client = await registerClient(
      t.db,
      { tenantId: c.tenantId, adminMembershipId: c.memberId } as Parameters<typeof registerClient>[1],
      { permissions: ['changes.view', 'contacts.view'] },
    );
    const api = await startApi(t.db, clock, { registry, permissions: catalogue, feedRules });
    const read = async (cursor?: string) => {
      const minted = await postToken(api, tokenForm(client, clock.now()));
      expect(minted.status).toBe(200);
      const token = ((await minted.json()) as { access_token: string }).access_token;
      const res = await bearerCall(
        api,
        token,
        'GET',
        `/v1/changes?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { data: { id: string; change_type: string }[]; resume_cursor: string };
    };
    try {
      await drain();
      const before = await read();
      expect(before.data.map((e) => e.change_type)).not.toContain('erased');
      await erase(c.tenantId, gone);
      await drain();
      await enter(c.tenantId);
      const { exportId } = await exportOfMove(c);
      await drain();
      const to = await target();
      expect(await move(c.tenantId, exportId as string, to, { real: true })).toMatchObject({ marked: true });

      clock.advance(31 * 24 * HOUR);
      // the daily clean-up is due, and is held like all work of a clinic in maintenance
      expect(await t.db.withTenant(c.tenantId, (tx) => ensureFeedPurge(tx, registry, clock, uuidv7()))).toBe(
        true,
      );
      await drain();
      expect((await read(before.resume_cursor)).data).toContainEqual(
        expect.objectContaining({ id: gone, change_type: 'erased' }),
      );
    } finally {
      await api.server.app.close();
    }
  }, 60_000);
});
