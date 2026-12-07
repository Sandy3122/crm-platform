// Erasure execution (M1-09; PADR-029, 042, 004; A7 gap (c)): after the decision and the erasure work, no tenant
// table, search row, typed-index row or consent row holds the person (a scan of every table of the database, run
// before and after); a family phone keeps its objection; a restore copy-back plus a search rebuild never brings the
// person back; the id answers 410 during the erasure lag and 404 after; erasing in tenant A touches nothing in B; the
// erasure role sees nothing of another tenant. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  type ContactCtx,
  type ContactSnapshotRow,
  canSendMarketing,
  clearErasedContact,
  confirmMerge,
  contactErasureKind,
  copyBackContacts,
  createContact,
  createRelationship,
  ERASED_NAME,
  eraseContact,
  getContact,
  placeContactHold,
  proposeMerge,
  rebuildContactSearch,
  recordConsent,
  releaseContactHold,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys, isErasedValue } from '../src/platform/retention/index.ts';
import { findCandidates, viewerFor, writeSearchRow } from '../src/platform/search/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { runState, seedWaitingRun } from './support/workflow-runs.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const clock = new TestClock('2026-11-06T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const perms = platformPermissions();
const staff = uuidv7();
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

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string, extra: { dateOfBirth?: string } = {}) =>
  run(tenant, (c) => createContact(c, { name, locationId: tenant.locationIds[0] as string, ...extra }));
const erase = (tenant: T, id: string) => run(tenant, (c) => eraseContact(c, id, { keys, grants: ALL }));
const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'erasure', concurrency: 2 });
const drain = async () => {
  for (let i = 0; i < 20; i++) if ((await pool().runOnce()).length === 0) return;
};
/** the erasure work for a Contact finished (not retrying, not dead) */
const workState = async (tenant: T, contactId: string) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select('state')
        .where('kind', '=', 'contact.erasure')
        .where('ref_id', '=', contactId)
        .execute(),
    )
  ).map((r) => r.state);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Erasure A', 'AE');
  B = await makeTenant(t.db, 'Erasure B', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('erasure clears the person everywhere', () => {
  it('no table holds the name, date of birth, phones, e-mail or free text afterwards (scan of every table)', async () => {
    const free = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        perms,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'contact',
          key: 'erasure_note',
          label: 'Note',
          type: 'text',
          permission: 'locations.view',
          filterable: true,
        },
      ),
    );
    const rec = await t.db.withTenant(A.tenantId, async (tx) =>
      createContact(ctx(tx), {
        name: 'Qorvath Eldmire',
        dateOfBirth: '1983-07-29',
        locationId: A.locationIds[0] as string,
        custom: {
          changes: { [free.id]: 'prefers xylophonic reminders' },
          grants: ALL,
          catalogue: await catalogueFor(tx, perms, 'contact'),
        },
      }),
    );
    const phone = await run(A, (c) =>
      addContactPoint(c, rec.id, { kind: 'phone', value: '+971507770123', primary: true }),
    );
    await run(A, (c) => addContactPoint(c, rec.id, { kind: 'email', value: 'qorvath.e@example.invalid' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: phone.id,
        contactId: rec.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    const other = await person(A, 'Unrelated Neighbour');
    await run(A, (c) =>
      createRelationship(c, { type: 'spouse_of', fromContactId: other.id, toContactId: rec.id }),
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec.id,
        tier: 'normal',
        nameKeys: ['Qorvath Eldmire'],
        phone: '+971507770123',
        locationIds: [A.locationIds[0] as string],
      }),
    );
    const needles = [
      'Qorvath',
      'Eldmire',
      '1983-07-29',
      '+971507770123',
      '971507770123',
      '0507770123',
      '7770123',
      'qorvath.e@example.invalid',
      'xylophonic',
    ];
    const before = await scan(needles);
    // the scan is trusted because it finds the person in several tables first
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([
        'contact.contact',
        'contact.contact_point',
        'platform.search_entry',
        'platform.field_value_index',
      ]),
    );

    const done = await erase(A, rec.id);
    expect(done.erasedIds).toEqual([rec.id]);
    await drain();
    expect(await scan(needles)).toEqual({});

    const after = await run(A, (c) => getContact(c.tx, rec.id));
    expect(after).toMatchObject({ status: 'erased', name: ERASED_NAME, dateOfBirth: null, customValues: {} });
    // the relationship is revoked, the other person untouched; the erased phone is blocked for re-import
    const rel = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.relationship')
        .select(['revoke_reason'])
        .where('to_contact_id', '=', rec.id)
        .execute(),
    );
    expect(rel).toEqual([{ revoke_reason: 'erased' }]);
    expect((await run(A, (c) => getContact(c.tx, other.id)))?.status).toBe('active');
    expect(await t.db.withTenant(A.tenantId, (tx) => isErasedValue(tx, keys, 'phone', '+971507770123'))).toBe(
      true,
    );
    // the feed says erased, ids only
    const feed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['op', 'origin'])
        .where('entity_id', '=', rec.id)
        .execute(),
    );
    expect(feed.map((f) => f.op)).toContain('erased');
  });

  it("erasing a Contact ends its waiting workflow runs, and only that Contact's (05d 117)", async () => {
    const owner = await t.raw('postgres');
    const gone = await person(A, 'Waiting Run Leaver');
    const stays = await person(A, 'Waiting Run Stayer');
    const mine = await seedWaitingRun(owner, A.tenantId, 'contact', gone.id);
    const theirs = await seedWaitingRun(owner, A.tenantId, 'contact', stays.id);
    const otherTenant = await seedWaitingRun(owner, B.tenantId, 'contact', gone.id); // the same id, another tenant
    await erase(A, gone.id);
    await drain();
    expect(await runState(owner, mine.runId)).toBe('exited/record_erased');
    expect(await runState(owner, theirs.runId)).toBe('waiting/null');
    expect(await runState(owner, otherTenant.runId)).toBe('waiting/null');
  });

  it('a family phone keeps the erased person’s opt-out; the other user of the phone keeps it', async () => {
    const mother = await person(A, 'Family Keeper');
    const child = await person(A, 'Family Leaver');
    const shared = await run(A, (c) =>
      addContactPoint(c, mother.id, { kind: 'phone', value: '+971507770201' }),
    );
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'phone', value: '+971507770201' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: shared.id,
        contactId: mother.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: shared.id,
        contactId: child.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    expect((await run(A, (c) => canSendMarketing(c.tx, mother.id, 'whatsapp'))).allowed).toBe(false);
    await erase(A, child.id);
    await drain();
    // the point stays (the mother uses it), the child's own consent rows are gone, the objection stays as number-level
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select(['contact_id', 'kind', 'source'])
        .where('contact_point_id', '=', shared.id)
        .execute(),
    );
    expect(rows.some((r) => r.contact_id === child.id)).toBe(false);
    expect(rows).toEqual(expect.arrayContaining([{ contact_id: null, kind: 'opt_out', source: 'erasure' }]));
    expect((await run(A, (c) => canSendMarketing(c.tx, mother.id, 'whatsapp'))).allowed).toBe(false);
    // the family phone is not fingerprinted
    expect(await t.db.withTenant(A.tenantId, (tx) => isErasedValue(tx, keys, 'phone', '+971507770201'))).toBe(
      false,
    );
  });

  it('erases the Contacts merged into the person too, and refuses a merged id, a held one and an erased one', async () => {
    const dup = await person(A, 'Chain Dup Vexmora');
    const keep = await person(A, 'Chain Keep Vexmora');
    const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c, p.id));
    expect(await code(erase(A, dup.id))).toBe('record_merged');
    await run(A, (c) => placeContactHold(c, keep.id, { reason: 'dispute', reviewOn: '2027-01-01' }));
    expect(await code(erase(A, keep.id))).toBe('record_held');
    await run(A, (c) => releaseContactHold(c, keep.id, 'resolved'));
    const done = await erase(A, keep.id);
    expect(done.erasedIds.sort()).toEqual([dup.id, keep.id].sort());
    await drain();
    for (const id of [dup.id, keep.id])
      expect((await run(A, (c) => getContact(c.tx, id)))?.name).toBe(ERASED_NAME);
    expect(await scan(['Vexmora'])).toEqual({});
    expect(await code(erase(A, keep.id))).toBe('record_erased');
  });

  it('supersedes an open merge proposal that names the erased person', async () => {
    const a = await person(A, 'Proposal One');
    const b = await person(A, 'Proposal Two');
    const p = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b.id }));
    await erase(A, b.id);
    const m = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.merge_request')
        .select('status')
        .where('id', '=', p.id)
        .executeTakeFirstOrThrow(),
    );
    expect(m.status).toBe('superseded');
  });

  it('the name sweep lists other records that mention the person, never the erased record', async () => {
    const rec = await person(A, 'Sweepable Tarquell');
    const note = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      for (const [id, type] of [
        [rec.id, 'contact'],
        [note, 'note'],
      ] as const)
        await writeSearchRow(tx, clock, {
          entityType: type,
          recordId: id,
          tier: 'normal',
          nameKeys: ['Sweepable Tarquell'],
          locationIds: [A.locationIds[0] as string],
        });
    });
    const done = await erase(A, rec.id);
    expect(done.reviewRecordIds).toEqual([{ recordId: note, entityType: 'note' }]);
  });
});

describe('restore and rebuild (A7 (c))', () => {
  it('a copy-back from a backup taken before the erasure, then a search rebuild, find the person nowhere', async () => {
    const rec = await person(A, 'Restorable Wyndholt');
    const stays = await person(A, 'Restorable Stayer');
    // the backup copy, taken before the erasure (it has no ledger entry for the person)
    const backup = (await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('contact.contact').selectAll().where('id', 'in', [rec.id, stays.id]).execute(),
    )) as unknown as ContactSnapshotRow[];
    await erase(A, rec.id);
    await drain();
    // the disaster: the live rows are gone (stand-in for the restore target being rebuilt from the copy)
    const c = await t.raw('postgres');
    await c.query(`delete from contact.contact_point_link where contact_id = any($1)`, [[rec.id, stays.id]]);
    await c.query(`delete from contact.consent where contact_id = any($1)`, [[rec.id, stays.id]]);
    await c.query(`delete from contact.contact where id = any($1)`, [[rec.id, stays.id]]);

    const copied = await run(A, (cx) => copyBackContacts(cx, backup));
    expect(copied).toEqual({ copied: 1, skippedErased: 1, skippedLive: 0 });
    expect(await run(A, (cx) => getContact(cx.tx, rec.id))).toBeUndefined();
    expect(await run(A, (cx) => getContact(cx.tx, stays.id))).toBeDefined();
    await t.db.withTenant(A.tenantId, (tx) => rebuildContactSearch(tx, clock));
    const viewer = viewerFor(ALL, 'contacts.view');
    const found = (name: string) => t.db.withTenant(A.tenantId, (tx) => findCandidates(tx, viewer, { name }));
    expect(await found('wyndholt')).toEqual([]);
    expect((await found('restorable stayer')).map((r) => r.recordId)).toEqual([stays.id]);
    expect(await scan(['Wyndholt'])).toEqual({});
  });

  it('without the live-ledger check the copy-back would bring the person back (the check is what stops it)', async () => {
    const rec = await person(A, 'Mutant Halvoryn');
    const backup = (await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('contact.contact').selectAll().where('id', '=', rec.id).execute(),
    )) as unknown as ContactSnapshotRow[];
    // no erasure recorded: the same copy-back copies the row and the rebuild finds it
    const c = await t.raw('postgres');
    await c.query(`delete from contact.contact where id = $1`, [rec.id]);
    expect((await run(A, (cx) => copyBackContacts(cx, backup))).copied).toBe(1);
    await t.db.withTenant(A.tenantId, (tx) => rebuildContactSearch(tx, clock));
    const viewer = viewerFor(ALL, 'contacts.view');
    expect(
      await t.db.withTenant(A.tenantId, (tx) => findCandidates(tx, viewer, { name: 'halvoryn' })),
    ).toHaveLength(1);
  });
});

describe('the erasure work', () => {
  it('refuses a Contact that is not in the ledger (dead letter), and repeats harmlessly', async () => {
    const rec = await person(A, 'Not Ledgered');
    expect(await clearErasedContact(t.db, A.tenantId, rec.id)).toBe('not_in_ledger');
    const gone = await person(A, 'Twice Cleared');
    await erase(A, gone.id);
    expect(await clearErasedContact(t.db, A.tenantId, gone.id)).toBe('done');
    expect(await clearErasedContact(t.db, A.tenantId, gone.id)).toBe('done');
    const kind = contactErasureKind(t.db);
    expect(kind.expiry.kind).toBe('never');
    expect(kind.pause).toEqual({ maintenance: 'hold', suspended: 'run' });
  });
});

describe('isolation', () => {
  it('erasing in tenant A touches nothing in tenant B, and the erasure role sees nothing of B', async () => {
    const a = await person(A, 'Isolated Ormsk');
    const b = await person(B, 'Isolated Ormsk');
    await run(A, (c) => addContactPoint(c, a.id, { kind: 'phone', value: '+971507770301' }));
    await run(B, (c) => addContactPoint(c, b.id, { kind: 'phone', value: '+919876500301' }));
    expect(await code(erase(B, a.id))).toBe('not_found');
    await erase(A, a.id);
    await drain();
    expect((await run(B, (c) => getContact(c.tx, b.id)))?.name).toBe('Isolated Ormsk');
    // A's erasure work run in B's context finds no ledger entry and deletes nothing
    expect(await clearErasedContact(t.db, B.tenantId, a.id)).toBe('not_in_ledger');
    const bPoints = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('contact.contact_point').select('id').execute(),
    );
    expect(bPoints.length).toBeGreaterThan(0);
    const seen = await t.db.withEraser(A.tenantId, (tx) =>
      tx.db.selectFrom('contact.contact_point').select('id').execute(),
    );
    const bIds = new Set(bPoints.map((p) => p.id));
    expect(seen.some((p) => bIds.has(p.id))).toBe(false);
    // and the erasure role cannot read a name or a phone value at all
    await expect(
      t.db.withEraser(A.tenantId, (tx) => tx.db.selectFrom('contact.contact').select('name').execute()),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('what the erasure work must not delete, and what it must also clear', () => {
  const consentRows = (pointId: string) =>
    t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select(['contact_id', 'kind', 'source'])
        .where('contact_point_id', '=', pointId)
        .execute(),
    );

  it('(a) keeps another person’s consent history on a number the erased person also had', async () => {
    const mother = await person(A, 'Hist Mother');
    const child = await person(A, 'Hist Child');
    const pt = await run(A, (c) => addContactPoint(c, mother.id, { kind: 'phone', value: '+971507770401' }));
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'phone', value: '+971507770401' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: mother.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    // the mother's number is taken off her record later; her opt-out history stays (append-only)
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.deleteFrom('contact.contact_point_link').where('contact_id', '=', mother.id).execute(),
    );
    await erase(A, child.id);
    await drain();
    expect(await consentRows(pt.id)).toEqual([
      { contact_id: mother.id, kind: 'opt_out', source: 'reply_stop' },
    ]);
    expect(await workState(A, child.id)).toEqual(['done']);
  });

  it('(b) keeps the number-level objection when the other user removes the number before the work runs', async () => {
    const mother = await person(A, 'Late Mother');
    const child = await person(A, 'Late Child');
    const pt = await run(A, (c) => addContactPoint(c, mother.id, { kind: 'phone', value: '+971507770402' }));
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'phone', value: '+971507770402' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: child.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    await erase(A, child.id); // shared now: objection becomes number-level, the work is queued but has not run
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.deleteFrom('contact.contact_point_link').where('contact_id', '=', mother.id).execute(),
    );
    await drain();
    expect(await consentRows(pt.id)).toEqual([{ contact_id: null, kind: 'opt_out', source: 'erasure' }]);
    expect(await workState(A, child.id)).toEqual(['done']);
    expect(await workState(A, child.id)).toEqual(['done']);
  });

  it('(c) two people sharing a number erased at once: the number is fingerprinted and the objection kept', async () => {
    const one = await person(A, 'Pair One');
    const two = await person(A, 'Pair Two');
    const pt = await run(A, (c) => addContactPoint(c, one.id, { kind: 'phone', value: '+971507770403' }));
    await run(A, (c) => addContactPoint(c, two.id, { kind: 'phone', value: '+971507770403' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: one.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    const results = await Promise.all([code(erase(A, one.id)), code(erase(A, two.id))]);
    expect(results).toEqual(['ok', 'ok']);
    await drain();
    // never both silently treated as "shared": the second to run saw the first gone and fingerprinted the number
    expect(await t.db.withTenant(A.tenantId, (tx) => isErasedValue(tx, keys, 'phone', '+971507770403'))).toBe(
      true,
    );
    expect((await consentRows(pt.id)).some((r) => r.kind === 'opt_out')).toBe(true);
    expect([...(await workState(A, one.id)), ...(await workState(A, two.id))]).toEqual(['done', 'done']);
  });

  it('clears the number from the inbound WhatsApp tables (scan before and after)', async () => {
    const rec = await person(A, 'Inbound Quillfrost');
    await run(A, (c) => addContactPoint(c, rec.id, { kind: 'phone', value: '+971507770501' }));
    const other = '971507770599'; // someone else's conversation stays
    const conn = await t.db.withConnector(A.tenantId, async (tx) => {
      const route = await connectRoute(tx, 'whatsapp', 'wa-erasure-A');
      return createWhatsAppConnection(tx, {
        routeId: route,
        phoneNumberId: 'pn_erasure_A',
        displayPhone: '+971500000009',
        wabaId: 'waba_erasure_A',
      });
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      for (const wa of ['971507770501', other])
        await tx.db
          .insertInto('inbound.whatsapp_conversation')
          .values({
            connection_id: conn,
            contact_wa_id: wa,
            last_inbound_at: clock.now(),
            window_expires_at: clock.now(),
            updated_at: clock.now(),
            first_touch_referral: JSON.stringify({ ctwa_clid: 'clid-quill' }) as never,
          })
          .execute();
      await tx.db
        .insertInto('inbound.whatsapp_consent')
        .values({
          connection_id: conn,
          contact_wa_id: '971507770501',
          category: 'marketing',
          granted: true,
          evidence: 'said yes on 971507770501',
        })
        .execute();
    });
    const before = await scan(['971507770501']);
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([
        'inbound.whatsapp_conversation',
        'inbound.whatsapp_consent',
        'contact.contact_point',
      ]),
    );
    await erase(A, rec.id);
    await drain();
    expect(await scan(['971507770501', 'Quillfrost'])).toEqual({});
    expect(Object.keys(await scan([other]))).toContain('inbound.whatsapp_conversation');
  });

  // Regression, M6-07 (found by the migration review and the isolation audit of 2026-12-03, before the migration was
  // committed): `inbound.message_attempt.wa_conversation_id` points at `inbound.whatsapp_conversation`, which the
  // erasure DELETES. With the foreign key's default NO ACTION the delete is refused for every conversation that has a
  // send attempt, the whole erasure transaction rolls back, the work item dead-letters and the person's number stays
  // in the inbound tables. The migration uses `on delete set null (wa_conversation_id)`; this test fails without it.
  it('erases a number that has already been sent an automated message (the attempt is unlinked, not kept)', async () => {
    const rec = await person(A, 'Sendhistory Veltrane');
    await run(A, (c) => addContactPoint(c, rec.id, { kind: 'phone', value: '+971507770601' }));
    const conn = await t.db.withConnector(A.tenantId, async (tx) => {
      const route = await connectRoute(tx, 'whatsapp', 'wa-erasure-sent-A');
      return createWhatsAppConnection(tx, {
        routeId: route,
        phoneNumberId: 'pn_erasure_sent_A',
        displayPhone: '+971500000019',
        wabaId: 'waba_erasure_sent_A',
      });
    });
    const attemptId = uuidv7();
    const workflowId = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      const convo = await tx.db
        .insertInto('inbound.whatsapp_conversation')
        .values({
          connection_id: conn,
          contact_wa_id: '971507770601',
          last_inbound_at: clock.now(),
          window_expires_at: clock.now(),
          updated_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id: attemptId,
          connection_id: conn,
          category: 'transactional',
          status: 'sent',
          // the recipient is a 32-character hash on the attempt, never the number itself (PADR-053)
          recipient_hash: 'ab'.repeat(16),
          created_at: clock.now(),
          updated_at: clock.now(),
          workflow_id: workflowId,
          wa_conversation_id: convo.id,
        })
        .execute();
    });

    await erase(A, rec.id);
    await drain();
    // the erasure finished: not retried, not dead-lettered
    expect(await workState(A, rec.id)).toEqual(['done']);
    // the number is gone from every inbound table
    expect(await scan(['971507770601', 'Veltrane'])).toEqual({});
    // the delivery history stays, unlinked from the conversation that no longer exists
    const left = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.message_attempt')
        .select(['status', 'workflow_id', 'wa_conversation_id'])
        .where('id', '=', attemptId)
        .executeTakeFirstOrThrow(),
    );
    expect(left.status).toBe('sent');
    expect(left.workflow_id).toBe(workflowId);
    expect(left.wa_conversation_id).toBeNull();
  });

  it('a merge that commits during the erasure cannot leave the duplicate behind (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const keep = await person(A, `Race Keep Dravmoor ${round}`);
      const dup = await person(A, `Race Dup Dravmoor ${round}`);
      const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
      const [merged, erased] = await Promise.all([
        code(run(A, (c) => confirmMerge(c, p.id))),
        code(erase(A, keep.id)),
      ]);
      expect(erased).toBe('ok');
      await drain();
      // either the merge won (and the duplicate was erased with the person) or the erasure won (the merge was refused:
      // 409 merge_not_open when the erasure had already closed the proposal, or a refusal on the erased Contact)
      expect(['ok', 'record_erased', 'not_found', 'record_merged', 'merge_not_open']).toContain(merged);
      if (merged === 'merge_not_open') {
        const req = await t.db.withTenant(A.tenantId, (tx) =>
          tx.db
            .selectFrom('contact.merge_request')
            .select('status')
            .where('id', '=', p.id)
            .executeTakeFirstOrThrow(),
        );
        expect(req.status).toBe('superseded');
      }
      const left = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('contact.contact')
          .select(['name', 'status'])
          .where('id', 'in', [keep.id, dup.id])
          .execute(),
      );
      if (merged === 'ok') {
        // the merge won: the duplicate was part of the person when the erasure ran, so both are gone
        expect(left.every((r) => r.status === 'erased')).toBe(true);
        expect(await scan([`Dravmoor ${round}`])).toEqual({});
      } else {
        // the erasure won: the person is gone, and the proposed duplicate - never confirmed as the same person -
        // stays an untouched, separate Contact (erasing it without a confirmed merge would erase someone else)
        expect(left.find((r) => r.status !== 'erased')).toMatchObject({
          name: `Race Dup Dravmoor ${round}`,
          status: 'active',
        });
        expect(await scan([`Keep Dravmoor ${round}`])).toEqual({});
      }
    }
  });

  it('when the erasure goes first, the open merge is refused and the unconfirmed duplicate is left alone', async () => {
    const keep = await person(A, 'First Keep Valtrenne');
    const dup = await person(A, 'First Dup Valtrenne');
    const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
    const done = await erase(A, keep.id);
    // the eraser is told about the unconfirmed duplicate: it is on the review list, never erased or edited
    expect(done.reviewRecordIds).toContainEqual({ recordId: dup.id, entityType: 'contact' });
    await drain();
    expect(await code(run(A, (c) => confirmMerge(c, p.id)))).toBe('merge_not_open');
    const req = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.merge_request')
        .select('status')
        .where('id', '=', p.id)
        .executeTakeFirstOrThrow(),
    );
    expect(req.status).toBe('superseded');
    expect(await scan(['first keep valtrenne'])).toEqual({});
    // the duplicate is still its own active, searchable Contact: one row and its search entry
    expect(await scan(['first dup valtrenne'])).toEqual({ 'contact.contact': 1, 'platform.search_entry': 1 });
  });
});
