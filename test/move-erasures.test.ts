// M12-02f (PADR-029, 030, 042): people erased in the old clinic stay erased in the new one. Written from the task's criteria
// (docs/build/TASKS-M12.md, M12-02f). Real PostgreSQL 18, the real export, move, erasure and worker pools. Synthetic data only
// (phone range 971500055xxx, .invalid); time from the TestClock.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactTimeErasureHook } from '../src/app/compose.ts';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import {
  addContactPoint,
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  registerConversationPermissions,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { moveTenant, type RestoreSink } from '../src/platform/restore/index.ts';
import { type FingerprintKeys, fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1206' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 6));
const clock = new TestClock('2026-12-23T06:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());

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
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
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
}
const move = (from: string, exportId: string, to: string, o: MoveOptions = {}) =>
  moveTenant(
    { db: t.db, clock, registry, files, batchSize: 3, ...(o.sinks ? { sinks: o.sinks } : {}) },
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
});
