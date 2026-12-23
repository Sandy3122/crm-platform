// Staff-confirmed merge (M1-07; PADR-014, 029): propose then confirm, one winner under concurrency, contact points,
// conservative consent, relationships, typed index and search, feed and audit, the "no merge in progress" guard,
// tenant isolation. Synthetic data only.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  type ContactCtx,
  cancelMerge,
  canSendMarketing,
  confirmMerge,
  createContact,
  createRelationship,
  getContact,
  getMergeRequest,
  listContactPoints,
  listRelationships,
  type MergeMover,
  proposeMerge,
  recordConsent,
  registerContactGuards,
  relationshipAccess,
  verifyRelationship,
} from '../src/modules/contact/index.ts';
import { validateDefinition } from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { writeSearchRow } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { runState, seedWaitingRun } from './support/workflow-runs.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const clock = new TestClock('2026-11-06T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const staff = uuidv7();
const checker = uuidv7();

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0], actorId = staff): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string, extra: { dateOfBirth?: string; withLocation?: boolean } = {}) =>
  run(tenant, (c) =>
    createContact(c, {
      name,
      ...(extra.dateOfBirth ? { dateOfBirth: extra.dateOfBirth } : {}),
      ...(extra.withLocation === false ? {} : { locationId: tenant.locationIds[0] as string }),
    }),
  );
const merge = async (tenant: T, loserId: string, survivorId: string, movers?: MergeMover[]) => {
  const p = await run(tenant, (c) => proposeMerge(c, { loserId, survivorId }));
  return run(tenant, (c) => confirmMerge(c, p.id, movers ? { movers } : {}));
};

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Merge A', 'AE');
  B = await makeTenant(t.db, 'Merge B', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('propose and confirm', () => {
  it("merging a Contact away ends the loser's waiting workflow runs; the survivor's runs go on", async () => {
    const owner = await t.raw('postgres');
    const loser = await person(A, 'Run Loser');
    const survivor = await person(A, 'Run Survivor');
    const loserRun = await seedWaitingRun(owner, A.tenantId, 'contact', loser.id);
    const survivorRun = await seedWaitingRun(owner, A.tenantId, 'contact', survivor.id);
    await merge(A, loser.id, survivor.id);
    expect(await runState(owner, loserRun.runId)).toBe('exited/record_merged');
    expect(await runState(owner, survivorRun.runId)).toBe('waiting/null');
  });

  it('a proposal moves nothing; only the confirmation merges, and it leaves a merge record', async () => {
    const dup = await person(A, 'Dup One');
    const keep = await person(A, 'Keep One', { withLocation: false });
    await run(A, (c) => addContactPoint(c, dup.id, { kind: 'phone', value: '+971501110001', primary: true }));
    const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
    expect(p.status).toBe('proposed');
    expect((await run(A, (c) => getContact(c.tx, dup.id)))?.status).toBe('active');
    expect(await run(A, (c) => listContactPoints(c.tx, keep.id))).toEqual([]);

    const done = await t.db.withTenant(A.tenantId, (tx) => confirmMerge(ctx(tx, checker), p.id));
    expect(done).toMatchObject({ status: 'confirmed', decidedBy: checker, proposedBy: staff });
    expect(done.moved).toMatchObject({
      contact_points: 1,
      consents: 0,
      relationships: 0,
      booking_attendees: 0,
    });
    const loser = await run(A, (c) => getContact(c.tx, dup.id));
    expect(loser).toMatchObject({ status: 'merged', mergedInto: keep.id, version: dup.version + 2 });
    const survivor = await run(A, (c) => getContact(c.tx, keep.id));
    // the survivor keeps its own values: nothing is filled from the loser (an empty Location stays empty)
    expect(survivor).toMatchObject({ name: 'Keep One', locationId: null, version: keep.version + 1 });
    const points = await run(A, (c) => listContactPoints(c.tx, keep.id));
    expect(points.map((x) => [x.value, x.isPrimary, x.sharedInClinic])).toEqual([
      ['+971501110001', true, false],
    ]);
  });

  it('refuses a second open proposal for the same loser, a second confirmation and a closed request', async () => {
    const a = await person(A, 'P A');
    const b = await person(A, 'P B');
    const c2 = await person(A, 'P C');
    const p = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b.id }));
    await expect(run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: c2.id }))).rejects.toMatchObject({
      code: 'merge_already_proposed',
    });
    await expect(run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: a.id }))).rejects.toMatchObject({
      code: 'bad_request',
    });
    await run(A, (c) => cancelMerge(c, p.id));
    await expect(run(A, (c) => confirmMerge(c, p.id))).rejects.toMatchObject({ code: 'merge_not_open' });
    await expect(run(A, (c) => cancelMerge(c, p.id))).rejects.toMatchObject({ code: 'merge_not_open' });
    // after a cancellation a new proposal is allowed
    const again = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: c2.id }));
    await run(A, (c) => confirmMerge(c, again.id));
    await expect(run(A, (c) => confirmMerge(c, again.id))).rejects.toMatchObject({ code: 'merge_not_open' });
    // the database refuses a request that starts closed, and a change that does not raise the version by one
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .insertInto('contact.merge_request')
          .values({
            loser_id: a.id,
            survivor_id: b.id,
            status: 'confirmed',
            proposed_at: clock.now(),
            decided_at: clock.now(),
            moved: '{}' as never,
          })
          .execute(),
      ),
    ).rejects.toThrow(/starts as an open proposal/);
    const open = await run(A, (c) => proposeMerge(c, { loserId: b.id, survivorId: c2.id }));
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db.updateTable('contact.merge_request').set({ version: 7 }).where('id', '=', open.id).execute(),
      ),
    ).rejects.toThrow(/raises the version by one/);
    // the database refuses to reopen a closed request even inside the column grants
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db.updateTable('contact.merge_request').set({ version: 99 }).where('id', '=', p.id).execute(),
      ),
    ).rejects.toThrow(/stays closed/);
  });

  it('confirming closes the other open proposals that name the loser (superseded)', async () => {
    const x = await person(A, 'S X');
    const y = await person(A, 'S Y');
    const z = await person(A, 'S Z');
    const zIntoX = await run(A, (c) => proposeMerge(c, { loserId: z.id, survivorId: x.id }));
    const xIntoY = await run(A, (c) => proposeMerge(c, { loserId: x.id, survivorId: y.id }));
    await run(A, (c) => confirmMerge(c, xIntoY.id));
    expect((await run(A, (c) => getMergeRequest(c.tx, zIntoX.id)))?.status).toBe('superseded');
    await expect(run(A, (c) => confirmMerge(c, zIntoX.id))).rejects.toMatchObject({ code: 'merge_not_open' });
  });

  it('refuses merged, unknown and other-tenant Contacts the same way', async () => {
    const a = await person(A, 'I A');
    const foreign = await person(B, 'I Foreign');
    const other = await run(A, (c) =>
      proposeMerge(c, { loserId: a.id, survivorId: foreign.id }).catch((e) => e),
    );
    const unknown = await run(A, (c) =>
      proposeMerge(c, { loserId: a.id, survivorId: uuidv7() }).catch((e) => e),
    );
    const malformed = await run(A, (c) =>
      proposeMerge(c, { loserId: a.id, survivorId: 'nope' }).catch((e) => e),
    );
    expect(other.code).toBe('not_found');
    expect([unknown.code, malformed.code]).toEqual(['not_found', 'not_found']);
    // the other tenant cannot see, confirm or cancel A's merge request
    const b2 = await person(A, 'I B');
    const p = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b2.id }));
    expect(await run(B, (c) => getMergeRequest(c.tx, p.id))).toBeUndefined();
    await expect(run(B, (c) => confirmMerge(c, p.id))).rejects.toMatchObject({ code: 'not_found' });
    await expect(run(B, (c) => cancelMerge(c, p.id))).rejects.toMatchObject({ code: 'not_found' });
    expect((await run(A, (c) => getMergeRequest(c.tx, p.id)))?.status).toBe('proposed');
  });
});

describe('concurrency', () => {
  it('two concurrent merges of the same Contact leave exactly one winner (five rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const a = await person(A, `R${round} A`);
      const b = await person(A, `R${round} B`);
      const c3 = await person(A, `R${round} C`);
      // A into B and B into A race: they cannot both happen (a chain such as A into B, then B into C, can)
      const ab = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b.id }));
      const bc = await run(A, (c) => proposeMerge(c, { loserId: b.id, survivorId: a.id }));
      const results = await Promise.allSettled([
        run(A, (c) => confirmMerge(c, ab.id)),
        run(A, (c) => confirmMerge(c, bc.id)),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      expect(ok).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(['merge_not_open', 'merge_target_inactive']).toContain(
        failed.reason.code ?? failed.reason.message,
      );
      const states = await run(A, async (c) => [
        (await getContact(c.tx, a.id))?.status,
        (await getContact(c.tx, b.id))?.status,
        (await getContact(c.tx, c3.id))?.status,
      ]);
      expect(states.filter((s) => s === 'merged')).toHaveLength(1);
    }
  });

  it('the same request confirmed twice at once merges once', async () => {
    const a = await person(A, 'Twice A');
    const b = await person(A, 'Twice B');
    const p = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b.id }));
    const results = await Promise.allSettled([
      run(A, (c) => confirmMerge(c, p.id)),
      run(A, (c) => confirmMerge(c, p.id)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await run(A, (c) => getContact(c.tx, b.id)))?.version).toBe(b.version + 1);
  });
});

describe('contact points and consent', () => {
  it('a point both used stays once; the loser leaves no link behind', async () => {
    const dup = await person(A, 'CP Dup');
    const keep = await person(A, 'CP Keep');
    await run(A, (c) => addContactPoint(c, dup.id, { kind: 'phone', value: '+971501110002' }));
    await run(A, (c) =>
      addContactPoint(c, keep.id, { kind: 'phone', value: '+971501110002', primary: true }),
    );
    await run(A, (c) => addContactPoint(c, dup.id, { kind: 'email', value: 'cp.dup@example.test' }));
    const m = await merge(A, dup.id, keep.id);
    expect(m.moved?.contact_points).toBe(1);
    const points = await run(A, (c) => listContactPoints(c.tx, keep.id));
    expect(points.map((x) => x.value).sort()).toEqual(['+971501110002', 'cp.dup@example.test']);
    // the shared phone is no longer "shared": only one active Contact uses it
    expect(points.every((x) => !x.sharedInClinic)).toBe(true);
    const left = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.contact_point_link')
        .select('contact_id')
        .where('contact_id', '=', dup.id)
        .execute(),
    );
    expect(left).toEqual([]);
  });

  it('a withdrawal on either record wins: the loser opted out, the survivor opted in earlier', async () => {
    const dup = await person(A, 'Co Dup');
    const keep = await person(A, 'Co Keep');
    const pt = await run(A, (c) => addContactPoint(c, keep.id, { kind: 'phone', value: '+971501110003' }));
    await run(A, (c) => addContactPoint(c, dup.id, { kind: 'phone', value: '+971501110004' }));
    const dupPt = (await run(A, (c) => listContactPoints(c.tx, dup.id)))[0]?.id as string;
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: keep.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    clock.advance(60_000);
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: dupPt,
        contactId: dup.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    clock.advance(60_000);
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: dupPt,
        contactId: dup.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    expect((await run(A, (c) => canSendMarketing(c.tx, keep.id, 'whatsapp'))).allowed).toBe(true);
    const m = await merge(A, dup.id, keep.id);
    expect(m.moved?.consents).toBe(1);
    // the survivor now uses the loser's number too, and the opt-out on it was carried over (not dropped)
    const d = await run(A, (c) => canSendMarketing(c.tx, keep.id, 'whatsapp'));
    expect(d.pointIds).not.toContain(dupPt);
    expect(d.pointIds).toEqual([pt.id]);
    const carried = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select(['kind', 'source', 'evidence_ref'])
        .where('contact_id', '=', keep.id)
        .where('contact_point_id', '=', dupPt)
        .execute(),
    );
    expect(carried).toEqual([{ kind: 'opt_out', source: 'merge', evidence_ref: m.id }]);
    // both histories are kept: the loser's own records are still there
    const history = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('contact.consent').select('kind').where('contact_id', '=', dup.id).execute(),
    );
    expect(history).toHaveLength(2);
  });

  it("the loser's opt-out on a shared point beats the survivor's later opt-in on that point", async () => {
    const dup = await person(A, 'Sh Dup');
    const keep = await person(A, 'Sh Keep');
    const pt = await run(A, (c) => addContactPoint(c, dup.id, { kind: 'phone', value: '+971501110005' }));
    await run(A, (c) => addContactPoint(c, keep.id, { kind: 'phone', value: '+971501110005' }));
    const consent = (contactId: string, kind: 'opt_in' | 'opt_out') =>
      run(A, (c) =>
        recordConsent(c, {
          contactPointId: pt.id,
          contactId,
          channel: 'sms',
          purpose: 'marketing',
          kind,
          source: 'staff',
        }),
      );
    await consent(dup.id, 'opt_out');
    clock.advance(60_000);
    await consent(keep.id, 'opt_in');
    await merge(A, dup.id, keep.id);
    const d = await run(A, (c) => canSendMarketing(c.tx, keep.id, 'sms'));
    expect(d).toMatchObject({ allowed: false, reason: 'opted_out' });
  });

  it("an opt-in carries over only when the survivor has no record there; the survivor's opt-out stays", async () => {
    const dup = await person(A, 'In Dup');
    const keep = await person(A, 'In Keep');
    const fresh = await person(A, 'In Fresh');
    const pt = await run(A, (c) =>
      addContactPoint(c, dup.id, { kind: 'email', value: 'in.dup@example.test' }),
    );
    await run(A, (c) => addContactPoint(c, keep.id, { kind: 'email', value: 'in.dup@example.test' }));
    const consent = (contactId: string, kind: 'opt_in' | 'opt_out') =>
      run(A, (c) =>
        recordConsent(c, {
          contactPointId: pt.id,
          contactId,
          channel: 'email',
          purpose: 'marketing',
          kind,
          source: 'form',
        }),
      );
    await consent(keep.id, 'opt_out');
    clock.advance(60_000);
    await consent(dup.id, 'opt_in');
    const m = await merge(A, dup.id, keep.id);
    expect(m.moved?.consents).toBe(0);
    expect((await run(A, (c) => canSendMarketing(c.tx, keep.id, 'email'))).allowed).toBe(false);

    // a fresh survivor with no record gets the loser's opt-in
    const dup2 = await person(A, 'In Dup2');
    const pt2 = await run(A, (c) =>
      addContactPoint(c, dup2.id, { kind: 'email', value: 'in.dup2@example.test' }),
    );
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt2.id,
        contactId: dup2.id,
        channel: 'email',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    await merge(A, dup2.id, fresh.id);
    expect((await run(A, (c) => canSendMarketing(c.tx, fresh.id, 'email'))).allowed).toBe(true);
  });
});

describe('relationships', () => {
  it('moves a guardianship to the survivor UNVERIFIED, revokes the old one, and never links a person to itself', async () => {
    const mum = await person(A, 'Rel Mum');
    const childDup = await person(A, 'Rel Child Dup', { dateOfBirth: '2018-03-01' });
    const child = await person(A, 'Rel Child', { dateOfBirth: '2018-03-01' });
    const r = await run(A, (c) =>
      createRelationship(c, {
        fromContactId: mum.id,
        toContactId: childDup.id,
        type: 'guardian_of',
        scope: ['appointments'],
        authorizationSource: 'birth_certificate_sighted',
      }),
    );
    await t.db.withTenant(A.tenantId, (tx) => verifyRelationship(ctx(tx, checker), r.id, checker));
    // the duplicate is also (wrongly) recorded as the child's spouse: merged, it would point at itself
    await run(A, (c) =>
      createRelationship(c, {
        fromContactId: childDup.id,
        toContactId: child.id,
        type: 'spouse_of',
        scope: [],
      }),
    );
    const m = await merge(A, childDup.id, child.id);
    expect(m.moved?.relationships).toBe(1);
    const access = () =>
      t.db.withTenant(A.tenantId, (tx) =>
        relationshipAccess(tx, clock, { representativeContactId: mum.id, wardContactId: child.id }),
      );
    // a wrong merge must not hand verified access over: it opens nothing until a second person verifies again
    expect(await access()).toMatchObject({ allowed: false });
    const moved = (await run(A, (c) => listRelationships(c.tx, child.id))).find(
      (x) => x.revokedAt === null && x.type === 'guardian_of',
    );
    expect(moved).toMatchObject({ verifiedAt: null, authorizationSource: 'birth_certificate_sighted' });
    // the merging staff member recorded it, so they cannot verify it themselves; another person can
    await expect(run(A, (c) => verifyRelationship(c, moved?.id as string, staff))).rejects.toMatchObject({
      code: 'bad_request',
    });
    await t.db.withTenant(A.tenantId, (tx) =>
      verifyRelationship(ctx(tx, checker), moved?.id as string, checker),
    );
    expect(await access()).toMatchObject({ allowed: true });
    const old = await run(A, (c) => listRelationships(c.tx, childDup.id));
    expect(old.every((x) => x.revokedAt !== null && x.revokeReason === 'merged')).toBe(true);
    const live = await run(A, (c) => listRelationships(c.tx, child.id));
    expect(live.filter((x) => x.revokedAt === null).map((x) => [x.fromContactId, x.type])).toEqual([
      [mum.id, 'guardian_of'],
    ]);
  });
});

describe('more merge cases', () => {
  it('a guardian who is the duplicate: the link moves to the surviving guardian, unverified', async () => {
    const dadDup = await person(A, 'Gd Dup');
    const dad = await person(A, 'Gd Keep');
    const kid = await person(A, 'Gd Kid', { dateOfBirth: '2019-05-05' });
    const r = await run(A, (c) =>
      createRelationship(c, {
        fromContactId: dadDup.id,
        toContactId: kid.id,
        type: 'guardian_of',
        scope: ['appointments'],
        authorizationSource: 'birth_certificate_sighted',
      }),
    );
    await t.db.withTenant(A.tenantId, (tx) => verifyRelationship(ctx(tx, checker), r.id, checker));
    await merge(A, dadDup.id, dad.id);
    const access = await t.db.withTenant(A.tenantId, (tx) =>
      relationshipAccess(tx, clock, { representativeContactId: dad.id, wardContactId: kid.id }),
    );
    expect(access).toMatchObject({ allowed: false });
    const live = (await run(A, (c) => listRelationships(c.tx, kid.id))).filter((x) => x.revokedAt === null);
    expect(live.map((x) => [x.fromContactId, x.verifiedAt])).toEqual([[dad.id, null]]);
  });

  it('a number-level opt-out (a STOP reply, no Contact) still blocks the point after a merge', async () => {
    const dup = await person(A, 'Nl Dup');
    const keep = await person(A, 'Nl Keep');
    const pt = await run(A, (c) => addContactPoint(c, dup.id, { kind: 'phone', value: '+971501110011' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        channel: 'sms',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      }),
    );
    clock.advance(60_000);
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: keep.id,
        channel: 'sms',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }).catch(() => undefined),
    );
    await merge(A, dup.id, keep.id);
    expect(await run(A, (c) => canSendMarketing(c.tx, keep.id, 'sms'))).toMatchObject({
      allowed: false,
      reason: 'opted_out',
    });
  });
});

describe('search, typed index, feed and audit', () => {
  it("removes the loser's typed-index and search rows; the feed shows `merged` with ids only", async () => {
    const perms = platformPermissions();
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        perms,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'contact',
          key: 'merge_member_no',
          label: 'Member number',
          type: 'text',
          permission: 'locations.view',
          filterable: true,
          unique: true,
        },
      ),
    );
    const grants = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);
    const dup = await t.db.withTenant(A.tenantId, async (tx) =>
      createContact(ctx(tx), {
        name: 'Indexed Dup',
        custom: {
          changes: { [def.id]: 'MM-1' },
          grants,
          catalogue: await catalogueFor(tx, perms, 'contact'),
        },
      }),
    );
    const keep = await person(A, 'Indexed Keep');
    await t.db.withTenant(A.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: dup.id,
        tier: 'normal',
        nameKeys: ['Indexed Dup'],
        phone: '+971501110009',
      }),
    );
    const rows = (id: string) =>
      t.db.withTenant(A.tenantId, async (tx) => ({
        index: await tx.db
          .selectFrom('platform.field_value_index')
          .select('record_id')
          .where('record_id', '=', id)
          .execute(),
        search: await tx.db
          .selectFrom('platform.search_entry')
          .select('record_id')
          .where('record_id', '=', id)
          .execute(),
      }));
    expect((await rows(dup.id)).index).toHaveLength(1);
    expect((await rows(dup.id)).search).toHaveLength(1);
    const m = await merge(A, dup.id, keep.id);
    expect(await rows(dup.id)).toEqual({ index: [], search: [] });
    // the unique value is free again: the survivor (or anyone) may now hold it
    await t.db.withTenant(A.tenantId, async (tx) =>
      createContact(ctx(tx), {
        name: 'Indexed New',
        custom: {
          changes: { [def.id]: 'MM-1' },
          grants,
          catalogue: await catalogueFor(tx, perms, 'contact'),
        },
      }),
    );

    const feed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'entity_id', 'op', 'merged_into'])
        .where('entity_id', 'in', [dup.id, keep.id, m.id])
        .orderBy('id')
        .execute(),
    );
    expect(feed).toContainEqual({
      entity_type: 'contact',
      entity_id: dup.id,
      op: 'merged',
      merged_into: keep.id,
    });
    expect(feed).toContainEqual({
      entity_type: 'contact',
      entity_id: keep.id,
      op: 'updated',
      merged_into: null,
    });
    expect(feed.filter((f) => f.entity_type === 'contact_merge').map((f) => f.op)).toEqual([
      'created',
      'updated',
    ]);
    expect(JSON.stringify(feed)).not.toContain('Indexed');
    const audits = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', 'in', [dup.id, m.id])
        .execute(),
    );
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(['contact.merged_away', 'contact.merge_proposed', 'contact.merge_confirmed']),
    );
    expect(JSON.stringify(audits)).not.toContain('Indexed');
  });

  it('runs the registered movers of other modules inside the merge and adds their counts', async () => {
    const dup = await person(A, 'Mover Dup');
    const keep = await person(A, 'Mover Keep');
    const seen: string[] = [];
    const mover: MergeMover = async (_c, m) => {
      seen.push(`${m.loserId}>${m.survivorId}`);
      return { inquiries: 2 };
    };
    const m = await merge(A, dup.id, keep.id, [mover]);
    expect(seen).toEqual([`${dup.id}>${keep.id}`]);
    expect(m.moved?.inquiries).toBe(2);
    // a failing mover rolls the whole merge back
    const dup2 = await person(A, 'Mover Dup2');
    const failing: MergeMover = async () => {
      throw new Error('mover_failed');
    };
    await expect(merge(A, dup2.id, keep.id, [failing])).rejects.toThrow('mover_failed');
    expect((await run(A, (c) => getContact(c.tx, dup2.id)))?.status).toBe('active');
  });
});

describe('automation guard: no merge in progress', () => {
  it('blocks a step for a Contact with an open proposal or a merged one, and lets it run otherwise', async () => {
    const automation = registerContactGuards(new AutomationRegistry());
    const guard = automation.guard('contact_not_merging');
    expect(guard).toBeDefined();
    const check = (id: string, type = 'contact') =>
      t.db.withTenant(A.tenantId, (tx) => guard?.check(tx, { type, id }) as Promise<boolean>);
    const a = await person(A, 'G A');
    const b = await person(A, 'G B');
    expect(await check(a.id)).toBe(true);
    const p = await run(A, (c) => proposeMerge(c, { loserId: a.id, survivorId: b.id }));
    expect([await check(a.id), await check(b.id)]).toEqual([false, false]);
    await run(A, (c) => confirmMerge(c, p.id));
    expect([await check(a.id), await check(b.id)]).toEqual([false, true]);
    // unknown record types and a missing Contact fail closed
    expect(await check(a.id, 'invoice')).toBe(false);
    expect(await check(uuidv7())).toBe(false);
  });

  it('bookings: attendees move to the survivor; both on one booking keeps the loser row and does not block', async () => {
    const automation = registerContactGuards(new AutomationRegistry());
    const check = (bookingId: string) =>
      t.db.withTenant(
        A.tenantId,
        (tx) =>
          automation
            .guard('contact_not_merging')
            ?.check(tx, { type: 'booking', id: bookingId }) as Promise<boolean>,
      );
    const dup = await person(A, 'Bk Dup');
    const keep = await person(A, 'Bk Keep');
    const [solo, both] = await t.db.withTenant(A.tenantId, async (tx) => {
      const svc = await tx.db
        .insertInto('platform.booking_service')
        .values({ name: `Merge svc ${uuidv7()}`, duration_minutes: 30 })
        .returning('id')
        .executeTakeFirstOrThrow();
      const ids: string[] = [];
      for (const attendees of [[dup.id], [dup.id, keep.id]]) {
        const b = await tx.db
          .insertInto('platform.booking')
          .values({
            location_id: A.locationIds[0] as string,
            service_id: svc.id,
            starts_at: new Date('2026-12-01T09:00:00Z'),
            ends_at: new Date('2026-12-01T09:30:00Z'),
            capacity: 2,
            updated_at: clock.now(),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        for (const cid of attendees)
          await tx.db
            .insertInto('platform.booking_attendee')
            .values({ booking_id: b.id, contact_id: cid, updated_at: clock.now() })
            .execute();
        ids.push(b.id);
      }
      return ids as [string, string];
    });
    const m = await merge(A, dup.id, keep.id);
    expect(m.moved?.booking_attendees).toBe(1);
    const attendees = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.booking_attendee')
        .select(['booking_id', 'contact_id'])
        .where('booking_id', 'in', [solo, both])
        .orderBy('booking_id')
        .orderBy('contact_id')
        .execute(),
    );
    expect(attendees).toEqual(
      [
        { booking_id: solo, contact_id: keep.id },
        { booking_id: both, contact_id: dup.id },
        { booking_id: both, contact_id: keep.id },
      ].sort((x, y) => (x.booking_id + x.contact_id).localeCompare(y.booking_id + y.contact_id)),
    );
    // the leftover loser row on the shared booking is the same person (its survivor is there): reminders still run
    expect([await check(solo), await check(both)]).toEqual([true, true]);
  });

  it('a workflow step may name the registered guard; an unregistered name is refused at publish', () => {
    const automation = registerContactGuards(new AutomationRegistry());
    automation.registerTrigger({
      name: 'booking.created',
      module: 'scheduling',
      eventType: 'booking.created',
      guards: ['record_state'],
      expiry: { dropAfterMs: 86_400_000 },
      idempotencyKey: 'run_step_anchor',
      entityType: 'booking',
      onLateEvent: 'start',
    });
    automation.registerAction({
      name: 'send_reminder',
      module: 'scheduling',
      kind: 'send_message',
      guards: ['record_state'],
      expiry: { dropAfterMs: 86_400_000 },
      idempotencyKey: 'run_step_anchor',
      writesVia: 'scheduling',
      pool: 'b',
      permissions: [],
      noPermissionReason: 'a test action with no real permission behind it',
      emits: [],
      noEmitReason: 'a test fixture publishes no business event',
    });
    const def = (guards: string[]) => ({
      steps: [{ id: 'send', type: 'action' as const, action: 'send_message' as const, guards }],
    });
    expect(() =>
      validateDefinition(def(['booking_active', 'contact_not_merging']), 'booking.created', automation),
    ).not.toThrow();
    expect(() => validateDefinition(def(['no_such_guard']), 'booking.created', automation)).toThrow();
    expect(() =>
      automation.registerGuard({ name: 'contact_not_merging', module: 'x', check: async () => true }),
    ).toThrow(/already registered/);
  });

  it('the API and the worker processes both register the guard (the platform cannot import the module)', () => {
    // the API's composition is src/app/compose.ts (main.ts only starts it); the worker registers its own set
    for (const entry of ['src/app/compose.ts', 'src/app/worker.ts'])
      expect(readFileSync(entry, 'utf8')).toMatch(/registerContactGuards\((runtime\.)?automation\)/);
    expect(readFileSync('src/app/main.ts', 'utf8')).toMatch(/composeApi\(/);
  });
});
