// M12-04 (PADR-030, 029, 048): messages, consents and opt-outs in the export, the restore and the move. Written from the
// task's criteria (docs/build/TASKS-M12.md, M12-04). Real PostgreSQL 18, the real export, move, erasure, worker pools and
// send path; only the WhatsApp provider is the simulator. Threads are written straight into the tables, so each case is
// exact. Synthetic data only (phone range 971500044xxx); time from the TestClock.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactTimeErasureHook } from '../src/app/compose.ts';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
  registerTenantRestore,
} from '../src/app/tenant-export.ts';
import {
  addContactPoint,
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
  recordConsent,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  registerConversationPermissions,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { readUsage } from '../src/platform/http/routes/usage.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  clearOptOut,
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  threadChannelsOf,
} from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  checkLines,
  type RestoreReport,
  type RestoreSink,
  restoreTenant,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, remindersDone } from './support/move.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1204' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 4));
const clock = new TestClock('2026-12-23T06:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const logs: string[] = [];
const sims = new Map<string, SimulatedChannel>();
const sendDeps: SendDeps = {
  ...createSendDeps({
    clock,
    registry,
    logger: createLogger({ clock, destination: { write: (l: string) => logs.push(l) > 0 } as never }),
    metrics: new MetricsRegistry(),
    stepStillValid: (tx, a) => runtime.workflow.stepStillValid(tx, a.idempotencyKey),
  }),
  channelFor: async (connectionId) => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
};
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it writes the threads, and plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-messages-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a clinic -----------------------------------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  loc: string;
  member: { kind: 'membership'; id: string };
  connectionId: string;
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const digits = () => `971500044${String(++seq).padStart(3, '0')}`;

/** a WhatsApp number of the clinic, with one approved marketing template */
async function connect(tenantId: string, loc: string): Promise<string> {
  const n = ++seq;
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-msg-${n}-${uuidv7()}`),
      phoneNumberId: `provider-number-${n}`,
      displayPhone: '+971500000000',
      wabaId: `provider-waba-${n}`,
    }),
  );
  const channel = createSimulatedChannel({ clock });
  sims.set(connectionId, channel);
  const template = { name: 'news', language: 'en', category: 'MARKETING', status: 'APPROVED' } as const;
  channel.controls.setTemplate({ providerTemplateId: `provider-template-${n}`, ...template });
  await t.db.withTenant(tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${connectionId}, ${loc})`.execute(
      tx.db,
    );
    await registerTemplate(
      tx,
      {
        connection_id: connectionId,
        meta_status: 'APPROVED',
        template_name: 'news',
        language: 'en',
        meta_category: 'MARKETING',
        platform_category: 'marketing',
        provider_template_id: `provider-template-${n}`,
      },
      clock,
    );
  });
  return connectionId;
}
async function clinic(label: string): Promise<Clinic> {
  const { tenantId, locationIds } = await makeTenant(t.db, `Messages ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `msg-${seq}@example.invalid` });
  const member = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenantId, member, [
    'conversations.manage',
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const loc = locationIds[0] as string;
  return { tenantId, loc, member, connectionId: await connect(tenantId, loc) };
}
/** a Contact with this number, who agreed to marketing on it */
const person = (tenantId: string, loc: string, phone?: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name: `Synthetic ${++seq}`, locationId: loc });
    if (!phone) return { id: c.id, pointId: '' };
    const p = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${phone}` });
    await recordConsent(ctxOf(tx), {
      contactPointId: p.id,
      contactId: c.id,
      channel: 'whatsapp',
      purpose: 'marketing',
      kind: 'opt_in',
      source: 'form',
    });
    return { id: c.id, pointId: p.id };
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
const ago = (hours: number) => new Date(clock.now().getTime() - hours * HOUR);

interface Thread {
  threadId: string;
  waId: string;
  key: string;
}
/** a thread with the sender row behind it; `contactId` absent: held for staff, nobody known */
async function thread(
  c: Clinic,
  key: string,
  o: { contactId?: string; optedOut?: boolean; kind?: 'phone' | 'provider_user'; hours?: number } = {},
): Promise<Thread> {
  const at = ago(o.hours ?? 1);
  const threadId = await insert('conversation.conversation', {
    tenant_id: c.tenantId,
    channel: 'whatsapp',
    contact_id: o.contactId ?? null,
    identity_state: o.contactId ? 'resolved' : 'held_for_staff',
    location_id: c.loc,
    first_touch: '{"source":"advert"}',
    created_at: at,
    updated_at: at,
  });
  await wipe.query(
    `insert into conversation.conversation_identifier (tenant_id, conversation_id, ctwa_clid, wa_headline) values ($1, $2, 'click-id', 'Whitening offer')`,
    [c.tenantId, threadId],
  );
  const waId = await insert('inbound.whatsapp_conversation', {
    tenant_id: c.tenantId,
    connection_id: c.connectionId,
    contact_wa_id: key,
    sender_kind: o.kind ?? 'phone',
    conversation_id: threadId,
    last_inbound_at: at,
    window_expires_at: new Date(at.getTime() + 24 * HOUR),
    opted_out: o.optedOut ?? false,
    opted_out_at: o.optedOut ? at : null,
    created_at: at,
    updated_at: at,
  });
  return { threadId, waId, key };
}
const message = (c: Clinic, th: Thread, body: string | null, hours: number, attemptId?: string) =>
  insert('conversation.message_stub', {
    tenant_id: c.tenantId,
    conversation_id: th.threadId,
    direction: attemptId ? 'outbound' : 'inbound',
    body,
    provider_message_id: `provider-message-${++seq}`,
    sent_at: ago(hours),
    created_at: ago(hours),
    attempt_id: attemptId ?? null,
  });
const attempt = (c: Clinic, th: Thread | null, status: string, more: Record<string, unknown> = {}) =>
  insert('inbound.message_attempt', {
    tenant_id: c.tenantId,
    connection_id: c.connectionId,
    location_id: c.loc,
    category: 'reply',
    status,
    recipient_hash: randomBytes(16).toString('hex'),
    provider_message_id: ['queued', 'pending', 'failed'].includes(status)
      ? null
      : `provider-message-${++seq}`,
    attempt_no: 1,
    idempotency_key: `key-${++seq}`,
    created_at: ago(1),
    updated_at: ago(1),
    wa_conversation_id: th?.waId ?? null,
    ...more,
  });
const consent = (c: Clinic, key: string, granted: boolean, hours: number) =>
  insert('inbound.whatsapp_consent', {
    tenant_id: c.tenantId,
    connection_id: c.connectionId,
    contact_wa_id: key,
    category: 'marketing',
    granted,
    evidence: 'synthetic evidence',
    recorded_at: ago(hours),
  });

// ---- the engine ----------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `msg-${pool}`,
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
/** the reminders step is not what these tests are about: its record is written first */
const reopen = async (tenantId: string) => {
  await remindersDone(t.db, clock, tenantId);
  return endMaintenance(t.db, command(tenantId));
};
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Messages target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member.id, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const deps = (sinks?: readonly RestoreSink[]) => ({
  db: t.db,
  clock,
  registry,
  files,
  batchSize: 3,
  ...(sinks ? { sinks } : {}),
});
const move = (c: Clinic, exportId: string, to: string, sinks?: readonly RestoreSink[]) =>
  moveTenant(deps(sinks), {
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
const rows = async (table: string, tenantId: string, columns: string, order = 'id'): Promise<unknown[]> =>
  (await root.query(`select ${columns} from ${table} where tenant_id = $1 order by ${order}`, [tenantId]))
    .rows;
const count = async (table: string, tenantId: string, where = 'true') =>
  ((await rows(table, tenantId, `count(*) filter (where ${where})::int as n`, '1')) as { n: number }[])[0]?.n;
const lose = async (tenantId: string, ...tables: string[]) => {
  for (const x of tables) await wipe.query(`delete from ${x} where tenant_id = $1`, [tenantId]);
};
const erase = (tenantId: string, contactId: string, keys = KEYS) =>
  t.db.withTenant(tenantId, (tx) =>
    eraseContact(ctxOf(tx), contactId, {
      keys,
      messages: createMessageErasure(keys),
      hooks: [conversationErasureHook, contactTimeErasureHook],
      grants: new Grants(
        [
          'contacts.erase',
          'retention_hold.view',
          'retention.manage',
          'health_data.view',
          'sensitive_data.view',
        ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
      ),
    }),
  );
/** the tables of this tenant that hold one of the words anywhere */
async function scan(tenantId: string, words: string[]): Promise<string[]> {
  const tables = await root.query<{ name: string }>(
    `select format('%I.%I', table_schema, table_name) as name from information_schema.columns
      where column_name = 'tenant_id' and table_schema not in ('pg_catalog', 'information_schema') group by 1 order by 1`,
  );
  const hits: string[] = [];
  for (const { name } of tables.rows) {
    const r = await root.query(
      `select 1 from ${name} x where tenant_id = $1 and exists (select 1 from unnest($2::text[]) w where strpos(x::text, w) > 0) limit 1`,
      [tenantId, words],
    );
    if (r.rowCount) hits.push(name);
  }
  return hits;
}
/** what a marketing send to this person would be told */
const marketing = (tenantId: string, loc: string, p: { id: string; pointId: string }, key: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const r = await send.requestSend(tx, {
      category: 'deferrable',
      locationId: loc,
      contactId: p.id,
      contactPointId: p.pointId,
      senderKey: key,
      to: { kind: 'phone', digits: key },
      content: { kind: 'template', templateName: 'news', language: 'en', bodyValues: {} },
      dropAfter: new Date(clock.now().getTime() + 48 * HOUR),
    });
    return r.ok ? 'accepted' : r.code;
  });

const HISTORY = {
  'conversation.message_stub': 'id, conversation_id, direction, body, sent_at, created_at, attempt_id',
  'conversation.conversation': 'id, contact_id, identity_state, first_touch, created_at',
  'inbound.whatsapp_conversation':
    'id, connection_id, contact_wa_id, sender_kind, conversation_id, last_inbound_at, opted_out, opted_out_at, created_at',
  'inbound.whatsapp_consent': 'id, connection_id, contact_wa_id, category, granted, evidence, recorded_at',
  'inbound.contact_time_window': 'location_id, time_window, start_minute, end_minute, updated_at',
} as const;
const history = async (tenantId: string) => ({
  ...Object.fromEntries(
    await Promise.all(
      Object.entries(HISTORY).map(async ([table, columns]) => [
        table,
        await rows(table, tenantId, columns, '1, 2'),
      ]),
    ),
  ),
  identifiers: await rows(
    'conversation.conversation_identifier',
    tenantId,
    'conversation_id, ctwa_clid, wa_headline',
    '1',
  ),
  preferences: await rows(
    'inbound.contact_time_preference',
    tenantId,
    'contact_id, time_window, updated_at',
    '1',
  ),
});
const attemptsOf = (tenantId: string) =>
  rows('inbound.message_attempt', tenantId, 'id, status, error_code, idempotency_key, wa_conversation_id');
const lists = (r: RestoreReport) =>
  Object.fromEntries(Object.entries(r.attention).map(([k, a]) => [k, a.ids]));

// ====================================================================================================================
describe('a move', () => {
  it('texts, order, statuses, advert, consents and contact times are equal; the window is closed; nothing is sent; what was not sent is listed, also after a stopped load', async () => {
    const c = await clinic('move');
    const key = digits();
    const p = await person(c.tenantId, c.loc, key);
    const th = await thread(c, key, { contactId: p.id });
    // its workflow is not there: the id is cleared in the target, so it points nowhere
    const done = await attempt(c, th, 'delivered', { category: 'transactional', workflow_id: uuidv7() });
    const waiting = await attempt(c, th, 'queued');
    const calling = await attempt(c, th, 'pending');
    await message(c, th, 'first question of the patient', 5);
    await message(c, th, 'answer of the clinic', 4, done);
    await message(c, th, null, 3); // a picture: never downloaded, so it has no text
    await message(c, th, 'answer that was waiting', 1, waiting);
    await consent(c, key, true, 9);
    await consent(c, key, false, 8);
    await wipe.query(
      `insert into inbound.contact_time_preference (tenant_id, contact_id, time_window, updated_by_membership, updated_at) values ($1, $2, 'evening', $3, $4)`,
      [c.tenantId, p.id, c.member.id, ago(2)],
    );
    await wipe.query(
      `insert into inbound.contact_time_window (tenant_id, location_id, time_window, start_minute, end_minute, updated_at) values ($1, $2, 'evening', 1020, 1200, $3)`,
      [c.tenantId, c.loc, ago(2)],
    );
    const before = await history(c.tenantId);
    const exportId = await takeExport(c);

    // the files hold no id of the provider, no key and no reference to a secret
    const manifest = (
      await root.query('select manifest from platform.tenant_export where id = $1', [exportId])
    ).rows[0].manifest as ExportManifest;
    for (const e of ['messages', 'message_attempts', 'whatsapp_conversations', 'whatsapp_consents']) {
      expect(manifest.files.find((f) => f.entity === e)?.rows, e).toBeGreaterThan(0);
      const key = await exportFileKey(files, c.tenantId, exportId, `${e}.jsonl`);
      const text = (await files.get(c.tenantId, key)).toString('utf8');
      expect(text, e).not.toMatch(/provider-|secret|token|digest/);
    }

    await enter(c.tenantId);
    const to = await target();
    // the first run stops after the attempts, before the messages
    const stopped = RESTORE_SINKS.map((s) =>
      s.entity === 'messages' ? { ...s, load: () => Promise.reject(new Error('stopped')) } : s,
    );
    await expect(move(c, exportId, to, stopped)).rejects.toThrow('stopped');
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    for (const e of ['messages', 'message_attempts', 'whatsapp_conversations', 'whatsapp_consents'])
      expect(report.missingReferences[e], e).toBe(0);
    expect(await history(to)).toEqual(before);
    expect(await attemptsOf(to)).toEqual(
      (await attemptsOf(c.tenantId)).map((a) => {
        const row = a as { id: string };
        if (row.id === waiting) return { ...row, status: 'failed', error_code: 'restored_unsent' };
        if (row.id === calling)
          return { ...row, status: 'outcome_unknown', error_code: 'send_outcome_unknown' };
        return row;
      }),
    );
    const listed = {
      messages_not_sent: [`message ${waiting}  conversation ${th.threadId}`],
      messages_outcome_unknown: [`message ${calling}  conversation ${th.threadId}`],
    };
    expect(lists(report)).toEqual(listed);
    // the operator's lines and everything stored about the run: ids only
    const told = checkLines(report.attention).join('\n');
    expect(told).toContain('were NOT sent');
    const audited = await root.query(
      'select to_jsonb(x)::text as d from platform.audit_log x where tenant_id = $1',
      [to],
    );
    for (const text of [told, JSON.stringify(report), JSON.stringify(audited.rows), logs.join('\n')]) {
      expect(text).not.toContain(key);
      expect(text).not.toContain('of the clinic');
    }

    expect(
      await count('inbound.message_attempt', to, 'workflow_id is not null or booking_id is not null'),
    ).toBe(0);
    // the old clinic counted these sends; the new one does not count them again
    const volume = async (id: string) =>
      (await t.db.withTenant(id, (tx) => readUsage(tx, clock.now()))).whatsapp.by_category.transactional;
    expect([await volume(c.tenantId), await volume(to)]).toEqual([1, 0]);

    // nothing waits to be sent, the window is closed, and the old number is history that cannot be switched on
    expect(await count('inbound.message_outbox', to)).toBe(0);
    expect(await count('platform.work_item', to, "kind = 'messaging.send'")).toBe(0);
    expect(await count('inbound.message_attempt', to, "status in ('queued', 'pending')")).toBe(0);
    expect(
      await count('inbound.whatsapp_conversation', to, `window_expires_at > '${clock.now().toISOString()}'`),
    ).toBe(0);
    expect(await rows('inbound.whatsapp_connection', to, 'id, status, secret_ref')).toEqual([
      { id: c.connectionId, status: 'removed', secret_ref: null },
    ]);
    await expect(
      root.query("update inbound.whatsapp_connection set status = 'active' where tenant_id = $1", [to]),
    ).rejects.toThrow();
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    clock.advance(HOUR);
    await drain();
    expect(sims.get(c.connectionId)?.controls.messages).toEqual([]);
    expect(await count('inbound.message_attempt', to)).toBe(3);
  });

  it('what waits unprocessed at the export is counted, and a move leaves it behind only when the operator says so; an export too large is refused before the maintenance', async () => {
    const c = await clinic('waiting');
    const other = await clinic('waiting elsewhere');
    for (const [tenantId, system, processed] of [
      [c.tenantId, 'gallabox', false],
      [c.tenantId, 'gallabox', true],
      [c.tenantId, 'meta_leadgen', false],
      [other.tenantId, 'gallabox', false],
    ] as const)
      await insert('inbound.inbox', {
        tenant_id: tenantId,
        route_id: uuidv7(),
        system,
        vendor_event_id: `event-${++seq}`,
        event_type: 'message',
        payload: '{"text":"STOP Quorvelle"}',
        received_at: clock.now(),
        processed,
        processed_at: processed ? clock.now() : null,
      });
    const exportId = await takeExport(c);
    const waiting = { whatsapp: 1, meta_leads: 1, website_forms: 0 };
    const input = { fromTenantId: c.tenantId, exportId, confirm: false, ...OPS };
    const to = await target();
    // the clinic still works: the size is said first, then that the maintenance is missing
    await expect(moveTenant(deps(), { ...input, toTenantId: to, maxRows: 3 })).rejects.toMatchObject({
      code: 'export_too_large',
    });
    await expect(moveTenant(deps(), { ...input, toTenantId: to, maxBytes: 300 })).rejects.toMatchObject({
      code: 'export_too_large',
    });
    await expect(moveTenant(deps(), { ...input, toTenantId: to })).rejects.toMatchObject({
      code: 'source_live',
    });
    await enter(c.tenantId);
    const dry = await moveTenant(deps(), { ...input, toTenantId: to });
    expect(dry.waiting).toEqual(waiting);
    expect(JSON.stringify(dry)).not.toContain('Quorvelle');
    await expect(move(c, exportId, to)).rejects.toMatchObject({ code: 'messages_waiting' });
    // an export that is not there says so, not that messages wait
    await expect(move(c, uuidv7(), to)).rejects.toMatchObject({ code: 'export_not_found' });
    // refused before anything was written: no load has begun, and the old clinic is not closed
    expect(await count('platform.audit_log', to, "action = 'tenant.restore_started'")).toBe(0);
    expect(await count('platform.location', to)).toBe(1);
    await reopen(c.tenantId);
    await enter(c.tenantId);
    const done = await moveTenant(deps(), { ...input, toTenantId: to, confirm: true, acceptWaiting: true });
    expect(done.waiting).toEqual(waiting);
    expect(done.marked).toBe(true);
    const [marker] = await rows('platform.audit_log', to, 'action, data', "action = 'tenant.restored' desc");
    expect(marker).toMatchObject({
      action: 'tenant.restored',
      data: {
        n_waiting_whatsapp: 1,
        n_waiting_meta_leads: 1,
        n_waiting_website_forms: 0,
        n_waiting_accepted: 1,
      },
    });
  });

  it('somebody who said STOP on the old number gets no marketing from the new one, until they say START', async () => {
    const c = await clinic('stop');
    const [no, yes] = [digits(), digits()];
    const refused = await person(c.tenantId, c.loc, no);
    const agreed = await person(c.tenantId, c.loc, yes);
    await thread(c, no, { contactId: refused.id, optedOut: true });
    await thread(c, yes, { contactId: agreed.id });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await move(c, exportId, to);
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    const connectionId = await connect(to, c.loc);
    expect(await marketing(to, c.loc, refused, no)).toBe('opted_out');
    expect(await marketing(to, c.loc, agreed, yes)).toBe('accepted');
    // staff see it on the person's new thread as well
    const again = await thread({ ...c, tenantId: to, connectionId }, no, { contactId: refused.id });
    const shown = async () =>
      (await t.db.withTenant(to, (tx) => threadChannelsOf(tx, [again.threadId]))).get(again.threadId)
        ?.optedOut;
    expect(await shown()).toBe(true);
    await t.db.withTenant(to, (tx) => clearOptOut(tx, connectionId, no, clock));
    expect(await shown()).toBe(false);
    expect(await marketing(to, c.loc, refused, no)).toBe('accepted');
  });
});

// ====================================================================================================================
describe('a restore in place', () => {
  it('a "no" said after the export stays, and a sender row made again after a loss takes the "no" of the export', async () => {
    const c = await clinic('later no');
    const [later, again, open] = [digits(), digits(), digits()];
    const p = await person(c.tenantId, c.loc, later);
    const th = await thread(c, later, { contactId: p.id });
    await consent(c, later, true, 5);
    const stopped = await thread(c, again, { optedOut: true, hours: 3 });
    const lost = await thread(c, open, { hours: 2 });
    const exportId = await takeExport(c);

    clock.advance(HOUR);
    await root.query(
      'update inbound.whatsapp_conversation set opted_out = true, opted_out_at = $2 where id = $1',
      [th.waId, clock.now()],
    );
    await consent(c, later, false, 0);
    await t.db.withTenant(c.tenantId, (tx) =>
      recordConsent(ctxOf(tx), {
        contactPointId: p.pointId,
        contactId: p.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    // the loss: two sender rows are gone; one of the two people wrote again before the restore, without a STOP
    await wipe.query('delete from inbound.whatsapp_conversation where id = any($1::uuid[])', [
      [stopped.waId, lost.waId],
    ]);
    const remade = await thread(c, again, { hours: 0 });
    await enter(c.tenantId);
    for (let run = 0; run < 2; run++) {
      const report = await restore(c, exportId);
      expect(lists(report)).toEqual({ opt_out_kept: [remade.waId] });
      expect(await rows('inbound.whatsapp_conversation', c.tenantId, 'id, opted_out')).toEqual(
        [
          { id: th.waId, opted_out: true },
          { id: lost.waId, opted_out: false },
          { id: remade.waId, opted_out: true },
        ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      expect(await rows('inbound.whatsapp_consent', c.tenantId, 'granted', 'recorded_at desc')).toEqual([
        { granted: false },
        { granted: true },
      ]);
    }
    await reopen(c.tenantId);
    expect(await marketing(c.tenantId, c.loc, p, later)).toBe('opted_out');
    expect(await count('conversation.message_stub', c.tenantId)).toBe(0);
  });

  it('what changed after the export is not overwritten, in a first and a second run', async () => {
    const c = await clinic('changed later');
    const key = digits();
    const p = await person(c.tenantId, c.loc, key);
    const th = await thread(c, key, { contactId: p.id });
    const waiting = await attempt(c, th, 'queued');
    const lost = await attempt(c, th, 'queued');
    const mine = await message(c, th, 'a text', 2, waiting);
    const gone = await message(c, th, 'a lost text', 1);
    await wipe.query(
      `insert into inbound.contact_time_preference (tenant_id, contact_id, time_window, updated_at) values ($1, $2, 'evening', $3)`,
      [c.tenantId, p.id, ago(2)],
    );
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    await wipe.query(`update inbound.message_attempt set status = 'delivered' where id = $1`, [waiting]);
    await wipe.query(`update conversation.message_stub set body = null where id = $1`, [mine]);
    await wipe.query(
      `update inbound.contact_time_preference set time_window = 'morning' where tenant_id = $1`,
      [c.tenantId],
    );
    await wipe.query('delete from conversation.message_stub where id = $1', [gone]);
    await wipe.query('delete from inbound.message_attempt where id = $1', [lost]);
    await enter(c.tenantId);
    for (const loaded of [1, 0]) {
      const report = await restore(c, exportId);
      expect([report.perEntity.messages, report.perEntity.message_attempts]).toEqual([loaded, loaded]);
      expect(lists(report)).toEqual({ messages_not_sent: [`message ${lost}  conversation ${th.threadId}`] });
      expect(await rows('inbound.message_attempt', c.tenantId, 'id, status')).toEqual(
        [
          { id: waiting, status: 'delivered' },
          { id: lost, status: 'failed' },
        ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      expect(await rows('conversation.message_stub', c.tenantId, 'id, body')).toEqual(
        [
          { id: mine, body: null },
          { id: gone, body: 'a lost text' },
        ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      expect(await rows('inbound.contact_time_preference', c.tenantId, 'time_window', '1')).toEqual([
        { time_window: 'morning' },
      ]);
    }
  });

  it('a clinic that is open again gets no history connection', async () => {
    const c = await clinic('opened');
    await thread(c, digits());
    const exportId = await takeExport(c);
    await lose(c.tenantId, 'inbound.whatsapp_conversation', 'inbound.whatsapp_connection');
    await enter(c.tenantId);
    const opened = RESTORE_SINKS.map((s) =>
      s.entity === 'whatsapp_conversations'
        ? {
            ...s,
            before: async (...a: Parameters<NonNullable<RestoreSink['before']>>) => {
              await reopen(c.tenantId);
              await s.before?.(...a);
            },
          }
        : s,
    );
    await expect(
      restoreTenant(deps(opened), { tenantId: c.tenantId, exportId, confirm: true, ...OPS }),
    ).rejects.toMatchObject({ code: 'not_in_maintenance' });
    expect(await count('inbound.whatsapp_connection', c.tenantId)).toBe(0);
  });

  it('after a full loss, the connection row included, the history is back and nothing can be sent from it', async () => {
    const c = await clinic('loss');
    const key = digits();
    const th = await thread(c, key);
    await message(c, th, 'a question', 1);
    const before = await history(c.tenantId);
    const exportId = await takeExport(c);
    await lose(
      c.tenantId,
      'conversation.message_stub',
      'conversation.conversation_identifier',
      'conversation.conversation',
      'inbound.whatsapp_conversation',
      'inbound.whatsapp_template',
      'inbound.connection_location',
      'inbound.whatsapp_connection',
    );
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await history(c.tenantId)).toEqual(before);
    expect(await rows('inbound.whatsapp_connection', c.tenantId, 'id, status')).toEqual([
      { id: c.connectionId, status: 'removed' },
    ]);
  });
});

// ====================================================================================================================
describe('people erased after the export', () => {
  /** one erased with a thread, one erased whose sender has no phone, one whose number somebody else uses now, one who stays */
  async function erased(label: string) {
    const c = await clinic(label);
    const [gone, reused, stays] = [digits(), digits(), digits()];
    const user = `synthetic-user-${++seq}`;
    const a = await person(c.tenantId, c.loc, gone);
    const b = await person(c.tenantId, c.loc);
    const old = await person(c.tenantId, c.loc, reused);
    const other = await person(c.tenantId, c.loc, stays);
    const tA = await thread(c, gone, { contactId: a.id });
    const tB = await thread(c, user, { contactId: b.id, kind: 'provider_user' });
    const tOld = await thread(c, reused, { contactId: old.id, optedOut: true });
    const tOther = await thread(c, stays, { contactId: other.id });
    for (const th of [tA, tB, tOld]) {
      await message(c, th, 'Quorvelle private words', 2);
      await message(c, th, 'Quorvelle answer', 1, await attempt(c, th, 'delivered'));
    }
    await message(c, tOther, 'words that stay', 2);
    for (const key of [gone, user]) await consent(c, key, true, 3);
    await consent(c, reused, true, 4);
    const refusal = await consent(c, reused, false, 3);
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    for (const p of [a, b, old]) await erase(c.tenantId, p.id);
    await drain();
    return { c, gone, reused, user, tOther, tOld, refusal, exportId };
  }

  it('in place: no text, number or consent comes back; a number in use again keeps its "no"', async () => {
    const w = await erased('erased in place');
    const now = await person(w.c.tenantId, w.c.loc, w.reused);
    await lose(
      w.c.tenantId,
      'conversation.message_stub',
      'inbound.whatsapp_conversation',
      'inbound.whatsapp_consent',
      'inbound.message_attempt',
    );
    await enter(w.c.tenantId);
    const report = await restore(w.c, w.exportId);
    expect(report.skippedErasedIds).toBe(3);
    expect(await scan(w.c.tenantId, ['Quorvelle', w.gone, w.user])).toEqual([]);
    expect(await rows('conversation.message_stub', w.c.tenantId, 'body')).toEqual([
      { body: 'words that stay' },
    ]);
    expect(await count('inbound.message_attempt', w.c.tenantId)).toBe(0);
    expect(
      await rows(
        'inbound.whatsapp_conversation',
        w.c.tenantId,
        'id, conversation_id, opted_out, first_touch_referral',
        'opted_out',
      ),
    ).toEqual([
      { id: w.tOther.waId, conversation_id: w.tOther.threadId, opted_out: false, first_touch_referral: null },
      { id: w.tOld.waId, conversation_id: null, opted_out: true, first_touch_referral: null },
    ]);
    expect(await rows('inbound.whatsapp_consent', w.c.tenantId, 'id')).toEqual([{ id: w.refusal }]);
    await reopen(w.c.tenantId);
    expect(await marketing(w.c.tenantId, w.c.loc, now, w.reused)).toBe('opted_out');
    // the ordinary person: the way is open
    expect(await count('platform.erasure_ledger', w.c.tenantId)).toBeGreaterThan(0);
  });

  it('a move: the same, read with the key of the source; a held thread of an erased sender stays out too', async () => {
    const w = await erased('erased move');
    await enter(w.c.tenantId);
    const to = await target();
    await move(w.c, w.exportId, to);
    // nobody in the target uses the number of the third person, so it stays out completely
    expect(await scan(to, ['Quorvelle', w.gone, w.user, w.reused])).toEqual([]);
    expect(await rows('conversation.message_stub', to, 'body')).toEqual([{ body: 'words that stay' }]);

    const h = await clinic('held');
    const key = digits();
    const held = await thread(h, key);
    await message(h, held, 'Quorvelle held words', 1);
    const exportId = await takeExport(h);
    clock.advance(HOUR);
    await erase(h.tenantId, (await person(h.tenantId, h.loc, key)).id);
    await drain();
    await enter(h.tenantId);
    const to2 = await target();
    await move(h, exportId, to2);
    expect(await scan(to2, ['Quorvelle', key])).toEqual([]);
    expect(await count('conversation.conversation', to2)).toBe(0);
  });

  it('what was written after the erasure is kept, although nobody in the clinic has the number; the total fits the export', async () => {
    const c = await clinic('stop after erasure');
    const key = digits();
    await erase(c.tenantId, (await person(c.tenantId, c.loc, key)).id);
    await drain();
    clock.advance(2 * HOUR);
    const th = await thread(c, key, { optedOut: true, hours: 1 });
    await message(c, th, 'Quorvelle stop', 1);
    const no = await consent(c, key, false, 1);
    const old = await consent(c, key, true, 9);
    await attempt(c, th, 'delivered');
    // and a thread from before the erasure: all of it stays out
    const gone = digits();
    await erase(c.tenantId, (await person(c.tenantId, c.loc, gone)).id);
    await drain();
    const before = await thread(c, gone, { hours: 9 });
    await message(c, before, 'Quorvelle old', 9);
    await attempt(c, before, 'delivered', { created_at: ago(9), updated_at: ago(9) });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.leftOutErased.whatsapp_consents).toBe(1);
    const manifest = (
      await root.query('select manifest from platform.tenant_export where id = $1', [exportId])
    ).rows[0].manifest as ExportManifest;
    for (const e of [
      'whatsapp_consents',
      'whatsapp_conversations',
      'messages',
      'conversations',
      'message_attempts',
      'conversation_identifiers',
    ]) {
      expect(report.leftOutErased[e], e).toBe(1);
      expect(
        (report.perEntity[e] ?? 0) + (report.leftOutErased[e] ?? 0) + (report.missingReferences[e] ?? 0),
        e,
      ).toBe(manifest.files.find((f) => f.entity === e)?.rows);
    }
    expect(await rows('inbound.whatsapp_conversation', to, 'id, opted_out')).toEqual([
      { id: th.waId, opted_out: true },
    ]);
    expect(await rows('inbound.whatsapp_consent', to, 'id')).toEqual([{ id: no }]);
    expect(await rows('conversation.message_stub', to, 'body')).toEqual([{ body: 'Quorvelle stop' }]);
    expect(await count('inbound.whatsapp_consent', to, `id = '${old}'`)).toBe(0);
  });

  /** the old clinic can still be opened, no load began, and nothing of the export is in the new one */
  const untouched = async (c: Clinic, to: string) => {
    const marks = await root.query(
      'select id, moved_to, move_source from platform.tenant where id = any($1)',
      [[c.tenantId, to]],
    );
    expect(marks.rows.map((m) => [m.moved_to, m.move_source])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(await count('platform.audit_log', to, "action = 'tenant.restore_started'")).toBe(0);
    for (const table of ['contact.contact', 'inbound.whatsapp_conversation', 'inbound.whatsapp_connection'])
      expect(await count(table, to), table).toBe(0);
    expect(await count('platform.location', to)).toBe(1); // its own
  };

  it('a new clinic whose Location has a name of the old one: refused before the old clinic is closed; renamed, the move goes through', async () => {
    const c = await clinic('same name');
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const name = 'update platform.location set name = $2 where tenant_id = $1';
    const old = (await rows('platform.location', c.tenantId, 'name')) as { name: string }[];
    await root.query(name, [to, old[0]?.name]);
    await expect(move(c, exportId, to)).rejects.toMatchObject({
      code: 'load_failed',
      entity: 'locations',
      sqlstate: '23505',
    });
    await untouched(c, to);
    await root.query(name, [to, 'Quorvelle new']);
    expect((await move(c, exportId, to)).marked).toBe(true);
    // the same command again: its own rows are here, and that is no collision
    expect((await move(c, exportId, to)).marked).toBe(true);
  });

  it('without the key that recognises erased numbers, or with another one, the load is refused, never guessed, and the old clinic is not closed', async () => {
    const w = await erased('no key');
    await enter(w.c.tenantId);
    const to = await target();
    try {
      for (const [keys, code] of [
        [undefined, 'fingerprint_key_missing'],
        [fingerprintKeys(Buffer.alloc(32, 4), 2), 'fingerprint_key_missing'], // only under another version
        [fingerprintKeys(Buffer.alloc(32, 5)), 'fingerprint_key_wrong'], // the same version, other bytes
      ] as const) {
        registerTenantRestore(keys);
        await expect(move(w.c, w.exportId, to)).rejects.toMatchObject({ code });
        await untouched(w.c, to);
      }
      // one erasure among good ones that was written with another key is found too
      const last = await person(w.c.tenantId, w.c.loc, digits());
      await erase(w.c.tenantId, last.id, fingerprintKeys(Buffer.alloc(32, 5)));
      registerTenantRestore(KEYS);
      await expect(move(w.c, w.exportId, to)).rejects.toMatchObject({ code: 'fingerprint_key_wrong' });
      await untouched(w.c, to);
    } finally {
      registerTenantRestore(KEYS);
    }
    expect(await count('inbound.whatsapp_conversation', to)).toBe(0);
  });
});
