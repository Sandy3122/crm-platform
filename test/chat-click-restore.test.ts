// M16-06a: the visit joined to a chat and the new columns of a chat's ad data in the export, the restore and the move (plan
// .local/m16-plans/m16-06-plan.md, section 4 "Life cycle of the data"; format 12).
//   * the visit of a chat (conversation.conversation_visit) is a new entity of the export; the new columns of
//     conversation.conversation_identifier (clicked_at, wa_ad_id, wa_ad_type) are exported; a move and a restore bring them back equal
//   * unused codes (inbound.whatsapp_tap) are NOT exported and not loaded: at most 7 days old, of people who have not written yet
//   * a restore never puts a visit back on a thread an erasure emptied (detached), and a restore sends no event and fills no lead
//   * an export of format 11 (before this part) still loads: the thread stands, the new columns and the visit are empty
// The new Lead columns (wa_clicked_at, wa_ad_id, wa_ad_type) are in test/restore-forms-history.test.ts (the move compares every
// column; a case for format 11). Real PostgreSQL 18, the real export, move, restore, erasure and worker pools. The rows are written
// straight into the tables. Synthetic data only; time from the TestClock.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactTimeErasureHook } from '../src/app/compose.ts';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import {
  EXPORT_SOURCES,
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
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { type RestoreSink, restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import {
  connection,
  HOUR,
  identifierOf,
  newChat,
  newTap,
  newWebsite,
  referralOf,
  tapCount,
  visitOf,
} from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1226' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 6));
const clock = new TestClock('2032-03-01T08:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());
const VISIT_TABLE = 'conversation.conversation_visit';
const TAP_TABLE = 'inbound.whatsapp_tap';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-chat-click-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const ago = (ms: number) => new Date(clock.now().getTime() - ms);
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function clinic(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Chat click restore ${label} ${n}`, 'AE');
  const member = (
    await addStaffMember(t.db, testKeys(), {
      tenantId: tn.tenantId,
      email: `chat-click-${n}@example.invalid`,
    })
  ).membershipId;
  await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: member }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const connectionId = await connection(t, tn.tenantId);
  await wipe.query(
    'insert into inbound.connection_location (tenant_id, connection_id, location_id) values ($1, $2, $3)',
    [tn.tenantId, connectionId, tn.locationIds[0]],
  );
  return { ...tn, member, connectionId };
}
type Clinic = Awaited<ReturnType<typeof clinic>>;
const contactOf = (c: Clinic, name: string) =>
  t.db.withTenant(
    c.tenantId,
    async (tx) => (await createContact(ctxOf(tx), { name, locationId: c.locationIds[0] as string })).id,
  );

/** a chat with everything the plan stores on it: the ad data with its click time and ad ids, a visit with click ids, the sender's first ad data */
async function chat(c: Clinic, o: { contactId?: string; label: string; waId?: string }) {
  const at = ago(2 * HOUR);
  const id = await newChat(root, c, {
    createdAt: at,
    ...(o.contactId ? { contactId: o.contactId } : {}),
    ctwaClid: `Ctwa${o.label}Marker`,
    clickedAt: at,
    waSourceUrl: `https://ads.example.com/${o.label}`,
    waHeadline: `Headline ${o.label}`,
    visit: {
      visit: {
        visitor_id: `v_${o.label}`,
        first: { page: `https://shop.example.com/${o.label}`, values: { utm_source: o.label } },
      },
      clickIds: { gclid: `Gclid${o.label}Marker`, fbclid: `Fbclid${o.label}Marker` },
      clickedAt: at,
    },
    sender: {
      connectionId: c.connectionId,
      referral: { ctwa_clid: `Ctwa${o.label}Marker`, source_url: `https://ads.example.com/${o.label}` },
      ...(o.waId ? { waId: o.waId } : {}),
      firstTouchAt: new Date(at.getTime() - 5 * 60_000), // the first message was sent a little before the chat was made
    },
  });
  // the two ad ids of the chat (new columns of format 12)
  await wipe.query(
    'update conversation.conversation_identifier set wa_ad_id = $2, wa_ad_type = $3 where conversation_id = $1',
    [id, `ad-${o.label}`, 'image'],
  );
  return id;
}
/** the rows of the new entity and of the identifier, as the database has them (the tenant is not part of a row) */
const rowsOf = async (table: string, tenantId: string) =>
  (
    await root.query(
      `select to_jsonb(x) - 'tenant_id' as r from ${table} x where tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((x: { r: unknown }) => x.r);
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await root.query(`select count(*)::int as n from ${table} where tenant_id = $1 and (${where})`, [
      tenantId,
    ])
  ).rows[0].n;
const SENDER_TABLE = 'inbound.whatsapp_conversation';
/** the time of each sender's first message, by the thread it is linked to */
const sentTimes = async (tenantId: string) =>
  (
    await root.query(
      'select conversation_id, first_touch_at from inbound.whatsapp_conversation where tenant_id = $1 and conversation_id is not null order by conversation_id',
      [tenantId],
    )
  ).rows as { conversation_id: string; first_touch_at: Date | null }[];
const entityOf = (table: string): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === table)?.entity;
  if (!e) throw new Error(`${table} is not an entity of the export`);
  return e;
};

// ---- the engine -------------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `chat-click-restore-${pool}`,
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
  const { tenantId } = await makeTenant(t.db, `Chat click target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const manifestOf = async (exportId: string): Promise<ExportManifest> =>
  (await root.query('select manifest from platform.tenant_export where id = $1', [exportId])).rows[0]
    .manifest;
const deps = (sinks?: readonly RestoreSink[]) => ({
  db: t.db,
  clock,
  registry,
  files,
  batchSize: 2,
  ...(sinks ? { sinks } : {}),
});
const move = (c: Clinic, exportId: string, to: string) =>
  moveTenant(deps(), {
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    acceptWaiting: false,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
const erase = (c: Clinic, contactId: string) =>
  t.db.withTenant(c.tenantId, (tx) =>
    eraseContact(ctxOf(tx), contactId, {
      keys: KEYS,
      messages: createMessageErasure(KEYS),
      hooks: [conversationErasureHook, contactTimeErasureHook],
      grants: new Grants(
        [
          'contacts.erase',
          'retention_hold.view',
          'retention.manage',
          'health_data.view',
          'sensitive_data.view',
        ].map((permission) => ({
          permission,
          scope: { type: 'tenant' as const },
        })),
      ),
    }),
  );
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
async function rewriteExport(
  c: Clinic,
  exportId: string,
  o: { format: number; dropEntities?: string[]; dropColumns?: Record<string, string[]> },
) {
  const m = await manifestOf(exportId);
  m.format_version = o.format;
  m.files = m.files.filter((f) => !(o.dropEntities ?? []).includes(f.entity));
  for (const [entity, columns] of Object.entries(o.dropColumns ?? {})) {
    const entry = m.files.find((f) => f.entity === entity);
    if (!entry) throw new Error(`no file of ${entity} in the export`);
    const key = await exportFileKey(files, c.tenantId, exportId, `${entity}.jsonl`);
    const lines = (await files.get(c.tenantId, key)).toString('utf8').split('\n').filter(Boolean);
    const old = Buffer.from(
      `${lines
        .map((l) => {
          const row = JSON.parse(l) as Record<string, unknown>;
          for (const k of columns) delete row[k];
          return JSON.stringify(row);
        })
        .join('\n')}\n`,
    );
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(old));
    entry.bytes = old.length;
    entry.sha256 = createHash('sha256').update(old).digest('hex');
  }
  const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
  await files.delete(c.tenantId, key);
  await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(m),
  ]);
}

// =====================================================================================================================
describe('the export', () => {
  it('holds the visit of a chat and the new columns of its ad data; the unused codes are in no file and in no entity', async () => {
    const c = await clinic('export');
    const a = await chat(c, { label: 'exportA' });
    const tap = await newTap(root, c.tenantId, {
      websiteId: await newWebsite(root, c.tenantId),
      createdAt: ago(HOUR),
      visit: { visitor_id: 'v_unused_marker' },
    });
    expect(await tapCount(root, c.tenantId)).toBe(1);
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.format_version).toBeGreaterThanOrEqual(12);
    const visit = manifest.files.find((f) => f.entity === entityOf(VISIT_TABLE));
    expect(visit?.rows).toBe(1);
    // the visit and the new columns are in the files
    const visitText = (
      await files.get(
        c.tenantId,
        await exportFileKey(files, c.tenantId, exportId, `${entityOf(VISIT_TABLE)}.jsonl`),
      )
    ).toString('utf8');
    expect(visitText).toContain('v_exportA');
    expect(visitText).toContain('GclidexportAMarker');
    const identText = (
      await files.get(
        c.tenantId,
        await exportFileKey(
          files,
          c.tenantId,
          exportId,
          `${entityOf('conversation.conversation_identifier')}.jsonl`,
        ),
      )
    ).toString('utf8');
    expect(identText).toContain('ad-exportA');
    expect(identText).toContain('clicked_at');
    // the time of the sender's first message is in the file of the senders
    const senderText = (
      await files.get(
        c.tenantId,
        await exportFileKey(files, c.tenantId, exportId, `${entityOf(SENDER_TABLE)}.jsonl`),
      )
    ).toString('utf8');
    expect(senderText).toContain('first_touch_at');
    expect(senderText).toContain(new Date(ago(2 * HOUR).getTime() - 5 * 60_000).toISOString().slice(0, 16));
    // no entity is the table of unused codes, and nothing of one is in any file of the export
    expect(EXPORT_SOURCES.some((s) => s.table === TAP_TABLE)).toBe(false);
    expect(manifest.files.some((f) => /tap/.test(f.entity))).toBe(false);
    const hash = tap.hash;
    for (const f of manifest.files) {
      const text = (
        await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, f.name))
      ).toString('utf8');
      expect(text, f.name).not.toContain('v_unused_marker');
      expect(text, f.name).not.toContain(hash.toString('hex'));
      expect(text, f.name).not.toContain(hash.toString('base64'));
      expect(text, f.name).not.toContain(tap.code);
    }
    expect(a).toBeTruthy();
  }, 120_000);
});

describe('a move', () => {
  it('brings the visit of a chat and its ad data across equal; the unused codes are not loaded; no event, no message and no lead is started; the old business keeps its own rows', async () => {
    const c = await clinic('move');
    const person = await contactOf(c, 'Chat Click Mover');
    const held = await chat(c, { label: 'moveHeld' });
    const resolved = await chat(c, { label: 'moveResolved', contactId: person });
    await newTap(root, c.tenantId, { websiteId: await newWebsite(root, c.tenantId), createdAt: ago(HOUR) });
    await newTap(root, c.tenantId, {
      websiteId: await newWebsite(root, c.tenantId),
      createdAt: ago(2 * HOUR),
    });
    const before = {
      visits: await rowsOf(VISIT_TABLE, c.tenantId),
      identifiers: await rowsOf('conversation.conversation_identifier', c.tenantId),
      referrals: await referralOf(root, held),
      senders: await sentTimes(c.tenantId),
    };
    expect(before.senders).toHaveLength(2);
    expect(
      before.senders.every((r) => r.first_touch_at instanceof Date),
      'planted: the times are not empty',
    ).toBe(true);
    expect(before.visits).toHaveLength(2);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.missingReferences[entityOf(VISIT_TABLE)]).toBe(0);
    expect(report.notInExport).not.toContain(entityOf(VISIT_TABLE));
    expect(await rowsOf(VISIT_TABLE, to)).toEqual(before.visits);
    expect(await rowsOf('conversation.conversation_identifier', to)).toEqual(before.identifiers);
    // the sender rows carry their first message's time across (the 90 days of their referral count from it)
    expect(await sentTimes(to)).toEqual(before.senders);
    // the new ad columns are really there (a comparison of two empty things would pass too)
    expect(await identifierOf(root, held)).toMatchObject({ ctwa_clid: 'CtwamoveHeldMarker' });
    expect(
      (
        await root.query(
          'select wa_ad_id, wa_ad_type, clicked_at from conversation.conversation_identifier where conversation_id = $1 and tenant_id = $2',
          [held, to],
        )
      ).rows[0],
    ).toMatchObject({
      wa_ad_id: 'ad-moveHeld',
      wa_ad_type: 'image',
    });
    expect((await visitOf(root, resolved))?.click_ids).toEqual({
      gclid: 'GclidmoveResolvedMarker',
      fbclid: 'FbclidmoveResolvedMarker',
    });
    // unused codes: left behind in the old business (as it was), none in the new one
    expect(await count(TAP_TABLE, to)).toBe(0);
    expect(await count(TAP_TABLE, c.tenantId)).toBe(2);
    // nothing is published, filled or sent
    expect(await count('platform.business_event', to)).toBe(0);
    expect(
      await count(
        'platform.work_item',
        to,
        "(kind like 'workflow%' or kind like 'messaging%') and kind <> 'workflow.history_prune'",
      ),
    ).toBe(0);
    expect(await count('inquiry.inquiry', to)).toBe(0);
  }, 120_000);
});

describe('a restore in the same business', () => {
  it('puts back the visit that a disaster deleted; never on a thread an erasure emptied, and never the click ids of the erased person anywhere', async () => {
    const c = await clinic('place');
    const keeper = await contactOf(c, 'Chat Click Keeper');
    const victim = await contactOf(c, 'Chat Click Victim');
    // the sender of the erased person's chat is their number, as it is in life: the erasure knows the number and the restore leaves it out
    await t.db.withTenant(c.tenantId, (tx) =>
      addContactPoint(ctxOf(tx), victim, { kind: 'phone', value: '+971500066901' }),
    );
    const kept = await chat(c, { label: 'placeKept', contactId: keeper });
    const gone = await chat(c, { label: 'placeGone', contactId: victim, waId: '971500066901' });
    const exportId = await takeExport(c);
    const visitsBefore = (await rowsOf(VISIT_TABLE, c.tenantId)).length;
    expect(visitsBefore).toBe(2);
    // the person is erased after the export; then a disaster deletes the table's rows
    await erase(c, victim);
    await drain();
    expect(await visitOf(root, gone)).toBeUndefined();
    const keptVisit = await rowsOf(VISIT_TABLE, c.tenantId);
    expect(keptVisit).toHaveLength(1);
    await wipe.query('delete from conversation.conversation_visit where tenant_id = $1', [c.tenantId]);
    expect(await visitOf(root, kept)).toBeUndefined();

    const events = await count('platform.business_event', c.tenantId);
    await enter(c.tenantId);
    await restore(c, exportId);
    // the visit of the person who stays is back, equal to what it was
    expect(await rowsOf(VISIT_TABLE, c.tenantId)).toEqual(keptVisit);
    // the erased person's is not: the thread is detached, and nothing of them comes back in any table
    expect(await visitOf(root, gone)).toBeUndefined();
    expect(
      await scan(c.tenantId, [
        'v_placeGone',
        'GclidplaceGoneMarker',
        'FbclidplaceGoneMarker',
        'CtwaplaceGoneMarker',
      ]),
    ).toEqual([]);
    expect(
      (
        await root.query(
          'select identity_state from conversation.conversation where tenant_id = $1 and id = $2',
          [c.tenantId, gone],
        )
      ).rows[0].identity_state,
    ).toBe('detached');
    expect(await scan(c.tenantId, ['v_placeKept'])).toContain(VISIT_TABLE);
    // a second restore changes nothing
    const after = await rowsOf(VISIT_TABLE, c.tenantId);
    await restore(c, exportId);
    expect(await rowsOf(VISIT_TABLE, c.tenantId)).toEqual(after);
    expect(await count('platform.business_event', c.tenantId)).toBe(events);
  }, 180_000);
});

describe('an export of format 11 (before the WhatsApp click of a chat)', () => {
  it('still loads: the thread stands with its click id and ad address, without the click time, the ad ids and the visit; the report names the visit; nothing is published', async () => {
    const c = await clinic('eleven');
    const held = await chat(c, { label: 'eleven' });
    const exportId = await takeExport(c);
    await rewriteExport(c, exportId, {
      format: 11,
      dropEntities: [entityOf(VISIT_TABLE)],
      dropColumns: {
        [entityOf('conversation.conversation_identifier')]: ['clicked_at', 'wa_ad_id', 'wa_ad_type'],
        [entityOf(SENDER_TABLE)]: ['first_touch_at'],
      },
    });
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).toContain(entityOf(VISIT_TABLE));
    expect(report.notInExport).not.toContain(entityOf('conversation.conversation_identifier'));
    // what the older file held
    const row = (
      await root.query(
        'select ctwa_clid, wa_source_url, wa_headline, clicked_at, wa_ad_id, wa_ad_type from conversation.conversation_identifier where tenant_id = $1 and conversation_id = $2',
        [to, held],
      )
    ).rows[0];
    expect(row).toMatchObject({
      ctwa_clid: 'CtwaelevenMarker',
      wa_source_url: 'https://ads.example.com/eleven',
      clicked_at: null,
      wa_ad_id: null,
      wa_ad_type: null,
    });
    expect(await count(VISIT_TABLE, to)).toBe(0);
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count(TAP_TABLE, to)).toBe(0);
    // an older file's sender rows have no first message time: their referral ages from the day the row was made
    expect((await sentTimes(to)).map((r) => r.first_touch_at)).toEqual([null]);
  }, 120_000);
});
