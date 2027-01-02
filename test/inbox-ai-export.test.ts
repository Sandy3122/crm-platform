import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions as convPerms } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, removeMembership } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1900' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 9));
const clock = new TestClock('2032-03-01T08:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = convPerms(platformPermissions());

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-inbox-ai-export-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
}, 240_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// a fake key in a secret store: the table holds only its reference and last 4; neither, nor the key, may reach an export
const FAKE_KEY = 'sk-synthetic-not-a-real-key-0001';
const secrets = new InMemorySecretStore();

async function business(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Inbox AI export ${label} ${n}`, 'AE');
  const member = tn.adminMembershipId as string;
  await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: member }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const secretRef = await secrets.put(tn.tenantId, 'ai_provider_key', FAKE_KEY);
  const now = clock.now();
  const ins = async (table: string, row: Record<string, unknown>) => {
    const all = { tenant_id: tn.tenantId, ...row };
    const cols = Object.keys(all);
    const r = await root.query(
      `insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) returning *`,
      Object.values(all),
    );
    return r.rows[0];
  };
  const contact = (
    await ins('contact.contact', { name: `Synthetic ${label} ${n}`, created_at: now, updated_at: now })
  ).id;
  const chat = (
    await ins('conversation.conversation', {
      channel: 'whatsapp',
      contact_id: contact,
      identity_state: 'resolved',
      location_id: tn.locationIds[0],
      created_at: now,
      updated_at: now,
    })
  ).id;
  const aiMsg = (
    await ins('conversation.message_stub', {
      conversation_id: chat,
      direction: 'outbound',
      body: 'Synthetic AI reply',
      sent_at: now,
      created_at: now,
      sent_by_ai: true,
    })
  ).id;
  const staffMsg = (
    await ins('conversation.message_stub', {
      conversation_id: chat,
      direction: 'inbound',
      body: 'Synthetic question',
      sent_at: now,
      created_at: now,
    })
  ).id;
  const note = (
    await ins('conversation.note', {
      conversation_id: chat,
      author_membership_id: member,
      body: `Synthetic note ${label}`,
      created_at: now,
    })
  ).id;
  await ins('conversation.note_mention', {
    note_id: note,
    membership_id: member,
    conversation_id: chat,
    created_at: now,
  });
  const reply = (
    await ins('conversation.quick_reply', {
      shortcut: `hello-${n}`,
      body: `Synthetic quick reply ${label}`,
      created_by: member,
      created_at: now,
      updated_at: now,
    })
  ).id;
  await ins('ai.provider_key', {
    provider: 'anthropic',
    secret_ref: secretRef,
    key_last4: 'Zq9x',
    disclosure_accepted_by: member,
    disclosure_accepted_at: now,
    status: 'ok',
    check_code: 'synthetic_check',
    checked_at: now,
    created_at: now,
    changed_at: now,
    changed_by: member,
  });
  await ins('ai.job_config', {
    job: 'auto_reply',
    provider: 'anthropic',
    model: 'synthetic-model-1',
    enabled: true,
    changed_at: now,
    changed_by: member,
  });
  await ins('ai.settings', {
    ai_enabled: true,
    auto_reply_enabled: true,
    instructions: `Synthetic instructions ${label}`,
    knowledge: 'Synthetic knowledge',
    allowed_emails: ['desk@example.invalid'],
    changed_at: now,
    changed_by: member,
  });
  return { ...tn, member, contact, chat, aiMsg, staffMsg, note, reply, n, secretRef };
}
type Biz = Awaited<ReturnType<typeof business>>;

async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `verify-${pool}`,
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
async function takeExport(b: Biz): Promise<string> {
  const { id } = await t.db.withTenant(b.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: b.member, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const manifestOf = async (id: string): Promise<ExportManifest> =>
  (await root.query('select manifest from platform.tenant_export where id = $1', [id])).rows[0].manifest;
async function file(b: Biz, exportId: string, entity: string) {
  return (
    await files.get(b.tenantId, await exportFileKey(files, b.tenantId, exportId, `${entity}.jsonl`))
  ).toString('utf8');
}
const rows = (text: string) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const TABLES = [
  'conversation.note',
  'conversation.note_mention',
  'conversation.quick_reply',
  'ai.job_config',
  'ai.settings',
];
const dbRows = async (table: string, tenantId: string) =>
  (
    await root.query(
      `select to_jsonb(x) - 'tenant_id' as r from ${table} x where tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((x: { r: unknown }) => x.r);
const deps = () => ({ db: t.db, clock, registry, files, batchSize: 2 });
const enter = (tenantId: string) =>
  startMaintenance(t.db, { tenantId, reason: 'move', ...OPS, clock, registry });

describe('export and restore of the inbox notes, quick replies and the AI set-up (M15-FU-EXPORT)', () => {
  it('the export holds them (format 19), only this business, and never key material', async () => {
    const a = await business('a');
    const b = await business('b');
    const exportId = await takeExport(a);
    const m = await manifestOf(exportId);
    expect(m.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(EXPORT_FORMAT_VERSION).toBe(19);
    const count = (e: string) => m.files.find((f) => f.entity === e)?.rows;
    expect([
      count('conversation_notes'),
      count('conversation_note_mentions'),
      count('quick_replies'),
      count('ai_settings'),
      count('ai_job_configs'),
      count('ai_provider_keys'),
    ]).toEqual([1, 1, 1, 1, 1, 1]);
    const all = await Promise.all(m.files.map((f) => file(a, exportId, f.entity)));
    const text = all.join('\n');
    for (const secret of ['sec_ai_provider_key_', a.secretRef, FAKE_KEY, 'Zq9x', 'synthetic_check'])
      expect(text, secret).not.toContain(secret);
    expect(JSON.stringify(m)).not.toContain(a.secretRef);
    expect(rows(await file(a, exportId, 'ai_provider_keys'))[0]).toEqual({
      id: expect.any(String),
      provider: 'anthropic',
      disclosure_accepted_by: a.member,
      disclosure_accepted_at: expect.any(String),
      created_at: expect.any(String),
      changed_at: expect.any(String),
      changed_by: a.member,
    });
    // the other business's rows are in no file
    expect(text).not.toContain(b.note);
    expect(text).not.toContain(b.reply);
    expect(text).not.toContain('Synthetic note b');
    expect(text).not.toContain('Synthetic instructions b');
    // and business B, exporting on its own, sees its own rows and none of A's (so the check cannot pass by seeing nothing)
    const exportB = await takeExport(b);
    const textB = (
      await Promise.all((await manifestOf(exportB)).files.map((f) => file(b, exportB, f.entity)))
    ).join('\n');
    expect(textB).toContain(b.note);
    expect(textB).toContain(b.reply);
    expect(textB).toContain('Synthetic note b');
    expect(textB).not.toContain(a.note);
    expect(textB).not.toContain('Synthetic note a');
    expect(textB).not.toContain(b.secretRef);
    const msgs = rows(await file(a, exportId, 'messages'));
    expect(msgs.find((r) => r.id === a.aiMsg)?.sent_by_ai).toBe(true);
    expect(msgs.find((r) => r.id === a.staffMsg)?.sent_by_ai).toBe(false);
  }, 240_000);

  it('an in-place restore puts them back equal, the other business untouched, no event; a second run changes nothing', async () => {
    const a = await business('c');
    const b = await business('d');
    const exportId = await takeExport(a);
    const before: Record<string, unknown[]> = {};
    for (const x of TABLES) before[x] = await dbRows(x, a.tenantId);
    const msgsBefore = await dbRows('conversation.message_stub', a.tenantId);
    const otherBefore: Record<string, unknown[]> = {};
    for (const x of [...TABLES, 'ai.provider_key']) otherBefore[x] = await dbRows(x, b.tenantId);
    const eventsBefore = (
      await root.query('select count(*)::int n from platform.business_event where tenant_id = $1', [
        a.tenantId,
      ])
    ).rows[0].n;
    // the disaster
    await root.query('delete from conversation.note_mention where tenant_id = $1', [a.tenantId]);
    await root.query('delete from conversation.note where tenant_id = $1', [a.tenantId]);
    await root.query('delete from conversation.quick_reply where tenant_id = $1', [a.tenantId]);
    await root.query('delete from ai.job_config where tenant_id = $1', [a.tenantId]);
    await root.query('delete from ai.settings where tenant_id = $1', [a.tenantId]);
    await root.query('delete from conversation.message_stub where tenant_id = $1', [a.tenantId]);
    await enter(a.tenantId);
    const report = await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    for (const x of TABLES) expect(await dbRows(x, a.tenantId), x).toEqual(before[x]);
    expect(await dbRows('conversation.message_stub', a.tenantId)).toEqual(msgsBefore);
    for (const x of [...TABLES, 'ai.provider_key'])
      expect(await dbRows(x, b.tenantId), x).toEqual(otherBefore[x]);
    expect(
      (
        await root.query('select count(*)::int n from platform.business_event where tenant_id = $1', [
          a.tenantId,
        ])
      ).rows[0].n,
    ).toBe(eventsBefore);
    expect(report.notRestored.ai_provider_keys).toBe('reconnect');
    expect(
      await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS }),
    ).toBeDefined();
    for (const x of TABLES) expect(await dbRows(x, a.tenantId), x).toEqual(before[x]);
  }, 240_000);

  it('a restore keeps what changed since: a deleted quick reply and a deleted note stay deleted, a mention of a deleted note is not back', async () => {
    const a = await business('e');
    const exportId = await takeExport(a);
    // since the export: the note deleted by its author (mentions go), the quick reply deleted (audited)
    await root.query('delete from conversation.note_mention where tenant_id = $1', [a.tenantId]);
    await root.query(`update conversation.note set body = null, deleted_at = $2 where tenant_id = $1`, [
      a.tenantId,
      clock.now(),
    ]);
    await root.query('delete from conversation.quick_reply where tenant_id = $1', [a.tenantId]);
    await root.query(
      `insert into platform.audit_log (tenant_id, id, at, actor_type, actor_id, action, entity_type, entity_id, correlation_id, data)
       values ($1, $2, $3, 'membership', $4, 'inbox.quick_reply_deleted', 'quick_reply', $5, $6, '{}')`,
      [a.tenantId, uuidv7(), clock.now(), a.member, a.reply, uuidv7()],
    );
    await enter(a.tenantId);
    await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    expect(await dbRows('conversation.quick_reply', a.tenantId)).toEqual([]);
    expect(await dbRows('conversation.note_mention', a.tenantId)).toEqual([]);
    const n = (await dbRows('conversation.note', a.tenantId)) as { body: unknown; deleted_at: unknown }[];
    expect(n).toHaveLength(1);
    expect(n[0]?.body).toBeNull();
  }, 240_000);

  it('a move: quick replies come without their maker; notes and the AI set-up stay behind and the report says so', async () => {
    const a = await business('f');
    const exportId = await takeExport(a);
    await enter(a.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Inbox AI target ${++seq}`, 'AE');
    await enter(to);
    const report = await moveTenant(deps(), {
      fromTenantId: a.tenantId,
      exportId,
      toTenantId: to,
      confirm: true,
      acceptWaiting: false,
      ...OPS,
    });
    expect(report.marked).toBe(true);
    const qr = (await dbRows('conversation.quick_reply', to)) as { id: string; created_by: unknown }[];
    expect(qr.map((r) => [r.id, r.created_by])).toEqual([[a.reply, null]]);
    for (const x of ['conversation.note', 'conversation.note_mention', 'ai.job_config', 'ai.provider_key'])
      expect(await dbRows(x, to), x).toEqual([]);
    expect(report.notRestored).toMatchObject({
      conversation_notes: 'invite_again',
      conversation_note_mentions: 'invite_again',
      ai_settings: 'reconnect',
      ai_job_configs: 'reconnect',
      ai_provider_keys: 'reconnect',
    });
    const msgs = (await dbRows('conversation.message_stub', to)) as { id: string; sent_by_ai: boolean }[];
    expect(msgs.find((r) => r.id === a.aiMsg)?.sent_by_ai).toBe(true);
  }, 240_000);
  it('never onto a chat an erasure emptied: its notes and mentions stay out', async () => {
    const a = await business('g');
    const exportId = await takeExport(a);
    await root.query('delete from conversation.note_mention where tenant_id = $1', [a.tenantId]);
    await root.query('delete from conversation.note where tenant_id = $1', [a.tenantId]);
    await root.query(
      `update conversation.conversation set contact_id = null, inquiry_id = null, identity_state = 'detached' where tenant_id = $1`,
      [a.tenantId],
    );
    await enter(a.tenantId);
    const report = await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    expect(await dbRows('conversation.note', a.tenantId)).toEqual([]);
    expect(await dbRows('conversation.note_mention', a.tenantId)).toEqual([]);
    expect(report.missingReferences.conversation_notes).toBe(1);
  }, 240_000);

  // --- review L2: a mention is not given back to a person whose access changed since the export ---
  /** a second staff member with a role of their own, named in a mention of the business's note */
  async function mentionedStaff(b: Biz, label: string) {
    const { membershipId } = await addStaffMember(t.db, testKeys(), {
      tenantId: b.tenantId,
      email: `inbox-ai-${label}-${++seq}@example.invalid`,
    });
    await grantPermissions(t.db, b.tenantId, { kind: 'membership', id: membershipId }, [
      'conversations.view',
    ]);
    await root.query(
      `insert into conversation.note_mention (tenant_id, note_id, membership_id, conversation_id, created_at) values ($1, $2, $3, $4, $5)`,
      [b.tenantId, b.note, membershipId, b.chat, clock.now()],
    );
    return membershipId;
  }
  const mentioned = async (b: Biz) =>
    ((await dbRows('conversation.note_mention', b.tenantId)) as { membership_id: string }[]).map(
      (r) => r.membership_id,
    );
  const loseNotesAndMentions = async (b: Biz) => {
    await root.query('delete from conversation.note_mention where tenant_id = $1', [b.tenantId]);
    await root.query('delete from conversation.note where tenant_id = $1', [b.tenantId]);
  };

  it('a member removed and reactivated since the export: the note comes back, their mention does not; an untouched member keeps theirs', async () => {
    const a = await business('h');
    const changed = await mentionedStaff(a, 'changed');
    const exportId = await takeExport(a);
    // removed (the removal drops their mentions and roles), then reactivated: a Membership audit row the export does not hold
    await t.db.withTenant(a.tenantId, (tx) => removeMembership(tx, changed, clock.now()));
    await root.query(
      `update iam.membership set status = 'active', removed_at = null where tenant_id = $1 and id = $2`,
      [a.tenantId, changed],
    );
    await root.query(
      `insert into platform.audit_log (tenant_id, id, at, actor_type, actor_id, action, entity_type, entity_id, correlation_id, data)
       values ($1, $2, $3, 'membership', $4, 'membership.reactivated', 'membership', $5, $6, '{}')`,
      [a.tenantId, uuidv7(), clock.now(), a.member, changed, uuidv7()],
    );
    await loseNotesAndMentions(a);
    await enter(a.tenantId);
    await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    const n = (await dbRows('conversation.note', a.tenantId)) as { id: string; body: string | null }[];
    expect(n.map((r) => r.id)).toEqual([a.note]);
    expect(n[0]?.body).toBe('Synthetic note h');
    // the control: the author's own mention is back, so the test cannot pass by restoring nothing
    expect(await mentioned(a)).toEqual([a.member]);
  }, 240_000);

  it('a member whose role assignment the same restore gives back still gets their mention back', async () => {
    const a = await business('i');
    const lost = await mentionedStaff(a, 'lost');
    const assignments = async () =>
      (
        await root.query(
          `select id::text from iam.role_assignment where tenant_id = $1 and membership_id = $2`,
          [a.tenantId, lost],
        )
      ).rows.map((r: { id: string }) => r.id);
    const before = await assignments();
    expect(before).toHaveLength(1);
    const exportId = await takeExport(a);
    await root.query(`delete from iam.role_assignment where tenant_id = $1 and membership_id = $2`, [
      a.tenantId,
      lost,
    ]);
    await loseNotesAndMentions(a);
    await enter(a.tenantId);
    await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    // the grant is back, written by the restore itself (access.role_restored about the Membership) ...
    expect(await assignments()).toEqual(before);
    expect(
      (
        await root.query(
          `select count(*)::int n from platform.audit_log where tenant_id = $1 and entity_id = $2 and action = 'access.role_restored'`,
          [a.tenantId, lost],
        )
      ).rows[0].n,
    ).toBe(1);
    // ... and that row does not count as a change made since the export
    expect((await mentioned(a)).sort()).toEqual([a.member, lost].sort());
  }, 240_000);

  // --- review L5: an AI job left on without its provider's key is named ---
  const loseAiSetup = async (b: Biz, { key }: { key: boolean }) => {
    await root.query('delete from ai.job_config where tenant_id = $1', [b.tenantId]);
    if (key) await root.query('delete from ai.provider_key where tenant_id = $1', [b.tenantId]);
  };

  it('a restore that leaves the automatic reply on with no key for its provider names the job', async () => {
    const a = await business('j');
    const exportId = await takeExport(a);
    await loseAiSetup(a, { key: true }); // keys are never restored: the business enters its key again
    await enter(a.tenantId);
    const report = await restoreTenant(deps(), { tenantId: a.tenantId, exportId, confirm: true, ...OPS });
    expect((await dbRows('ai.job_config', a.tenantId)) as { enabled: boolean }[]).toMatchObject([
      { enabled: true },
    ]);
    expect(await dbRows('ai.provider_key', a.tenantId)).toEqual([]);
    expect(report.attention?.ai_key_missing).toEqual({ count: 1, ids: ['auto_reply'] });
  }, 240_000);

  it('no such name when the key row is there, or when the job is off', async () => {
    // the key is there (only the job was lost)
    const withKey = await business('k');
    const idKey = await takeExport(withKey);
    await loseAiSetup(withKey, { key: false });
    await enter(withKey.tenantId);
    const r1 = await restoreTenant(deps(), {
      tenantId: withKey.tenantId,
      exportId: idKey,
      confirm: true,
      ...OPS,
    });
    expect(await dbRows('ai.job_config', withKey.tenantId)).toHaveLength(1);
    expect(r1.attention?.ai_key_missing).toBeUndefined();
    // the job is off (and no key)
    const off = await business('l');
    await root.query(`update ai.job_config set enabled = false where tenant_id = $1`, [off.tenantId]);
    const idOff = await takeExport(off);
    await loseAiSetup(off, { key: true });
    await enter(off.tenantId);
    const r2 = await restoreTenant(deps(), {
      tenantId: off.tenantId,
      exportId: idOff,
      confirm: true,
      ...OPS,
    });
    expect((await dbRows('ai.job_config', off.tenantId)) as { enabled: boolean }[]).toMatchObject([
      { enabled: false },
    ]);
    expect(r2.attention?.ai_key_missing).toBeUndefined();
  }, 240_000);
});
