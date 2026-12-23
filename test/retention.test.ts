// Retention hold and erasure ledger (M1-08; PADR-029, 042; 05e §2.3; PADR-067 option b): the ledger holds no clear
// personal data (the privacy scanner reads it), a held record cannot be erased and releasing allows it, a hold and
// an erasure raced together leave exactly one, an erased phone's fingerprint blocks re-import of that phone only and
// a shared family phone is never fingerprinted, a held Contact leaves lists, search, marketing and merge, and every
// row stays inside its tenant (the fingerprint key too). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  type ContactCtx,
  canSendMarketing,
  confirmMerge,
  createContact,
  erasureFingerprintValues,
  listContacts,
  placeContactHold,
  proposeMerge,
  recordConsent,
  releaseContactHold,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { addErasureCopies, erasuresMissing, erasuresOf } from '../src/platform/retention/copied.ts';
import {
  activeHold,
  ERASURE_LAG_DAYS,
  erasedAmong,
  erasedValuesAt,
  fingerprint,
  fingerprintKeys,
  fingerprintKeysFit,
  isErasedValue,
  ledgerEntry,
  placeHold,
  type RetentionCtx,
  recordErasure,
  releaseHold,
} from '../src/platform/retention/index.ts';
import { writeSearchRow } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { scanText } from '../tools/checks/privacy-scan.ts';
import { SYNTHETIC } from '../tools/checks/synthetic-pii.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const clock = new TestClock('2026-11-06T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const rctx = (tx: Tx): RetentionCtx => ({
  tx,
  clock,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
});
const run = <R>(tenant: T, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string) =>
  run(tenant, (c) => createContact(c, { name, locationId: tenant.locationIds[0] as string }));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};
const fp = (tenantId: string, phone: string) =>
  fingerprint(keys.forTenant(tenantId), 'phone', phone).toString('hex');
const hold = (tenant: T, id: string) =>
  run(tenant, (c) => placeContactHold(c, id, { reason: 'dispute', reviewOn: '2027-05-01' }));

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Retention A', 'AE');
  B = await makeTenant(t.db, 'Retention B', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('the erasure ledger', () => {
  it('holds no name, phone or e-mail in clear text (the privacy scanner reads every ledger column)', async () => {
    const [name] = SYNTHETIC.names as [string];
    const [email] = SYNTHETIC.emails as [string];
    const rec = await person(A, name);
    const pt = await run(A, (c) =>
      addContactPoint(c, rec.id, { kind: 'phone', value: '+971500000199', primary: true }),
    );
    await run(A, (c) => addContactPoint(c, rec.id, { kind: 'email', value: email }));
    const values = await run(A, (c) => erasureFingerprintValues(c.tx, rec.id));
    expect(values).toEqual({ phones: ['+971500000199'], emails: [email] });
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), keys, {
        entityType: 'contact',
        recordId: rec.id,
        relatedIds: [pt.id],
        ...values,
      }),
    );
    const dump = await t.db.withTenant(A.tenantId, async (tx) => {
      const ledger = await sql`select to_jsonb(l) as row from platform.erasure_ledger l`.execute(tx.db);
      const fps = await sql`select to_jsonb(f) as row from platform.erasure_fingerprint f`.execute(tx.db);
      return [...ledger.rows, ...fps.rows].map((r) => JSON.stringify(r)).join('\n');
    });
    expect(dump.length).toBeGreaterThan(0);
    expect(dump).not.toContain('971500000199');
    expect(scanText('postgres', dump)).toEqual([]);
    // the scanner is trusted because it does fail on this kind of row
    expect(scanText('postgres', `${dump}\n{"value":"${email}"}`).length).toBeGreaterThan(0);
  });

  it('keeps the id for the erasure lag, then the id answers like an unknown one', async () => {
    const rec = await person(A, 'Lag Person');
    const e = await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: rec.id }),
    );
    expect(e.keepUntil.getTime() - e.erasedAt.getTime()).toBe(ERASURE_LAG_DAYS * 86_400_000);
    const later = new TestClock(new Date(e.keepUntil.getTime() + 1000).toISOString());
    const now = await t.db.withTenant(A.tenantId, (tx) => ledgerEntry(tx, clock, 'contact', rec.id));
    const after = await t.db.withTenant(A.tenantId, (tx) => ledgerEntry(tx, later, 'contact', rec.id));
    expect(now?.id).toBe(e.id);
    expect(after).toBeUndefined();
    // the restore copy-back still skips it (any age)
    expect(await t.db.withTenant(A.tenantId, (tx) => erasedAmong(tx, [rec.id, uuidv7()]))).toEqual(
      new Set([rec.id]),
    );
    // a second erasure of the same record is refused
    expect(
      await code(
        t.db.withTenant(A.tenantId, (tx) =>
          recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: rec.id }),
        ),
      ),
    ).toBe('record_erased');
  });

  it('refuses to fingerprint without a key (fails closed)', async () => {
    const rec = await person(A, 'No Key Person');
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        recordErasure(rctx(tx), undefined, {
          entityType: 'contact',
          recordId: rec.id,
          phones: ['+971500000777'],
        }),
      ),
    ).rejects.toThrow(/no fingerprint key/);
  });
});

describe('holds and erasure', () => {
  it('a held record cannot be erased; releasing the hold allows it', async () => {
    const rec = await person(A, 'Held Person');
    await hold(A, rec.id);
    const erase = () =>
      t.db.withTenant(A.tenantId, (tx) =>
        recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: rec.id }),
      );
    expect(await code(erase())).toBe('record_held');
    // a second hold is refused while one is open
    expect(await code(hold(A, rec.id))).toBe('retention_hold_exists');
    const released = await run(A, (c) => releaseContactHold(c, rec.id, 'resolved'));
    expect(released).toMatchObject({ releaseReason: 'resolved', releasedBy: staff, version: 2 });
    expect(await code(run(A, (c) => releaseContactHold(c, rec.id, 'resolved')))).toBe(
      'retention_hold_not_open',
    );
    expect(await code(erase())).toBe('ok');
    // an erased record cannot be held
    expect(
      await code(
        t.db.withTenant(A.tenantId, (tx) =>
          placeHold(rctx(tx), {
            entityType: 'contact',
            recordId: rec.id,
            reason: 'other',
            reviewOn: '2027-01-01',
          }),
        ),
      ),
    ).toBe('record_erased');
  });

  it('a hold and an erasure raced together: exactly one succeeds (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const rec = await person(A, `Race Person ${round}`);
      const results = await Promise.all([
        code(hold(A, rec.id)),
        code(
          t.db.withTenant(A.tenantId, (tx) =>
            recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: rec.id }),
          ),
        ),
      ]);
      const held = await t.db.withTenant(A.tenantId, (tx) => activeHold(tx, 'contact', rec.id));
      const erased = await t.db.withTenant(A.tenantId, (tx) => ledgerEntry(tx, clock, 'contact', rec.id));
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(Boolean(held) !== Boolean(erased)).toBe(true);
    }
  });

  it('refuses bad input: an unknown reason code, a review date in the past or not a date', async () => {
    const rec = await person(A, 'Bad Input Person');
    const place = (reason: string, reviewOn: string) =>
      code(run(A, (c) => placeContactHold(c, rec.id, { reason: reason as 'other', reviewOn })));
    expect(await place('because', '2027-01-01')).toBe('bad_request');
    expect(await place('other', '2026-11-05')).toBe('bad_request');
    expect(await place('other', '2026-02-30')).toBe('bad_request');
    expect(await place('other', '2026-11-06')).toBe('ok');
  });

  it('a released hold stays released, and the version rises by one (database guard)', async () => {
    const rec = await person(A, 'Guard Person');
    const h = await hold(A, rec.id);
    await run(A, (c) => releaseContactHold(c, rec.id, 'placed_in_error'));
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .updateTable('platform.retention_hold')
          .set({ released_at: null, release_reason: null, released_by: null, version: 3 })
          .where('id', '=', h.id)
          .execute(),
      ),
    ).rejects.toThrow(/stays released/);
    // the app may not delete a hold or a ledger row
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db.deleteFrom('platform.retention_hold').where('id', '=', h.id).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      t.db.withTenant(A.tenantId, (tx) => tx.db.deleteFrom('platform.erasure_ledger').execute()),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('a held Contact', () => {
  it('leaves normal lists and search, gets no marketing, cannot be merged, and the feed says removed_from_scope', async () => {
    const rec = await person(A, 'Scope Person');
    const other = await person(A, 'Scope Other');
    const pt = await run(A, (c) => addContactPoint(c, rec.id, { kind: 'phone', value: '+971500000311' }));
    await run(A, (c) =>
      recordConsent(c, {
        contactPointId: pt.id,
        contactId: rec.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      }),
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: rec.id,
        tier: 'normal',
        nameKeys: ['Scope Person'],
        locationIds: [A.locationIds[0] as string],
      }),
    );
    expect((await run(A, (c) => canSendMarketing(c.tx, rec.id, 'whatsapp'))).allowed).toBe(true);

    await hold(A, rec.id);
    const listed = await run(A, (c) => listContacts(c.tx, { limit: 500, locations: 'all' }));
    expect(listed.map((r) => r.id)).not.toContain(rec.id);
    expect(listed.map((r) => r.id)).toContain(other.id);
    expect(await run(A, (c) => canSendMarketing(c.tx, rec.id, 'whatsapp'))).toMatchObject({
      allowed: false,
      reason: 'held',
    });
    const search = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.search_entry').select('held').where('record_id', '=', rec.id).execute(),
    );
    expect(search.length).toBeGreaterThan(0);
    expect(search.every((s) => s.held)).toBe(true);
    expect(await code(run(A, (c) => proposeMerge(c, { loserId: rec.id, survivorId: other.id })))).toBe(
      'record_held',
    );
    expect(await code(run(A, (c) => proposeMerge(c, { loserId: other.id, survivorId: rec.id })))).toBe(
      'record_held',
    );
    const ops = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.change_entry').select('op').where('entity_id', '=', rec.id).execute(),
    );
    expect(ops.map((o) => o.op)).toContain('removed_from_scope');

    await run(A, (c) => releaseContactHold(c, rec.id, 'resolved'));
    const back = await run(A, (c) => listContacts(c.tx, { limit: 500, locations: 'all' }));
    expect(back.map((r) => r.id)).toContain(rec.id);
    expect((await run(A, (c) => canSendMarketing(c.tx, rec.id, 'whatsapp'))).allowed).toBe(true);
  });
});

describe('fingerprints', () => {
  it('an erased phone blocks re-import of that phone only; a shared family phone is not fingerprinted', async () => {
    const mother = await person(A, 'Family Mother');
    const child = await person(A, 'Family Child');
    // the family phone is shared; the child also has an own phone and e-mail
    await run(A, (c) => addContactPoint(c, mother.id, { kind: 'phone', value: '+971500000401' }));
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'phone', value: '+971500000401' }));
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'phone', value: '+971500000402' }));
    await run(A, (c) => addContactPoint(c, child.id, { kind: 'email', value: 'child.only@example.invalid' }));
    const values = await run(A, (c) => erasureFingerprintValues(c.tx, child.id));
    expect(values).toEqual({ phones: ['+971500000402'], emails: ['child.only@example.invalid'] });
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: child.id, ...values }),
    );
    const erased = (kind: 'phone' | 'email', v: string) =>
      t.db.withTenant(A.tenantId, (tx) => isErasedValue(tx, keys, kind, v));
    expect(await erased('phone', '+971500000402')).toBe(true);
    expect(await erased('email', 'child.only@example.invalid')).toBe(true);
    expect(await erased('phone', '+971500000401')).toBe(false); // the mother's number is not blocked
    expect(await erased('phone', '+971500000403')).toBe(false); // a neighbouring number is not blocked
    // the kind is part of the fingerprint: the phone digits as an "e-mail" do not match
    expect(await erased('email', '+971500000402')).toBe(false);
  });

  it('keys, ledger, holds and fingerprints stay inside the tenant', async () => {
    const rec = await person(A, 'Isolated Person');
    await run(A, (c) => addContactPoint(c, rec.id, { kind: 'phone', value: '+971500000501' }));
    await hold(A, rec.id);
    await run(A, (c) => releaseContactHold(c, rec.id, 'resolved'));
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: rec.id, phones: ['+971500000501'] }),
    );
    // the same phone gives a different fingerprint in another tenant
    const fa = fingerprint(keys.forTenant(A.tenantId), 'phone', '+971500000501');
    const fb = fingerprint(keys.forTenant(B.tenantId), 'phone', '+971500000501');
    expect(fa.equals(fb)).toBe(false);
    // tenant B sees none of A's rows and is not blocked by A's erasure
    const seen = await t.db.withTenant(B.tenantId, async (tx) => ({
      holds: (await tx.db.selectFrom('platform.retention_hold').selectAll().execute()).length,
      ledger: (await tx.db.selectFrom('platform.erasure_ledger').selectAll().execute()).length,
      fps: (await tx.db.selectFrom('platform.erasure_fingerprint').selectAll().execute()).length,
      blocked: await isErasedValue(tx, keys, 'phone', '+971500000501'),
      inLedger: await ledgerEntry(tx, clock, 'contact', rec.id),
      erasedIds: await erasedAmong(tx, [rec.id]),
    }));
    expect(seen).toEqual({
      holds: 0,
      ledger: 0,
      fps: 0,
      blocked: false,
      inLedger: undefined,
      erasedIds: new Set(),
    });
    // tenant B cannot place or release a hold on A's record id through the Contact module (unknown there)
    expect(await code(hold(B, rec.id))).toBe('not_found');
    // a write for another tenant is rejected by the policy
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into platform.erasure_ledger (tenant_id, entity_type, record_id, erased_at, keep_until)
            values (${A.tenantId}, 'contact', ${uuidv7()}, now(), now() + interval '1 day')`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security/);
    // B's own hold on a raw id is refused for release in A
    const bRec = await person(B, 'B Person');
    await hold(B, bRec.id);
    expect(
      await code(
        t.db.withTenant(A.tenantId, (tx) =>
          releaseHold(rctx(tx), { entityType: 'contact', recordId: bRec.id, reason: 'resolved' }),
        ),
      ),
    ).toBe('retention_hold_not_open');
  });

  it('a rotated root key still blocks values erased under the old one, while the old root stays configured', async () => {
    const rootV1 = randomBytes(32);
    const v1 = fingerprintKeys(rootV1, 1);
    const rec = await person(A, 'Rotation Person');
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), v1, { entityType: 'contact', recordId: rec.id, phones: ['+971500000601'] }),
    );
    const v2 = fingerprintKeys(randomBytes(32), 2, { 1: rootV1 });
    const v2Only = fingerprintKeys(randomBytes(32), 2);
    const blocked = (k: typeof v1) =>
      t.db.withTenant(A.tenantId, (tx) => isErasedValue(tx, k, 'phone', '+971500000601'));
    expect(await blocked(v2)).toBe(true);
    // without the old root the block is gone: this is why a root is never dropped before its rows are re-keyed
    expect(await blocked(v2Only)).toBe(false);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.erasure_fingerprint')
        .select('key_version')
        .where(
          'ledger_id',
          'in',
          tx.db.selectFrom('platform.erasure_ledger').select('id').where('record_id', '=', rec.id),
        )
        .execute(),
    );
    // the phone, and the row that proves the key (M12-04)
    expect(rows).toEqual([{ key_version: 1 }, { key_version: 1 }]);
  });
});

describe('fingerprints a moved clinic brought along (M12-02f)', () => {
  it('match only under the key of the clinic that made them, are proven with that key, and stay inside their tenant and append-only', async () => {
    const C = await makeTenant(t.db, 'Retention moved', 'AE');
    const phone = '+971500000701';
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(rctx(tx), keys, { entityType: 'contact', recordId: uuidv7(), phones: [phone] }),
    );
    const all = await t.db.withTenant(A.tenantId, erasuresOf);
    expect(await t.db.withTenant(C.tenantId, (tx) => erasuresMissing(tx, all))).toHaveLength(all.length);
    // rows from more than one key are in A by now (the rotation test): only those of `keys` are copied here
    const mine = all.filter((e) => e.prints.some((p) => p.print === fp(A.tenantId, phone)));
    expect(mine).toHaveLength(1);
    await t.db.withTenant(C.tenantId, (tx) => addErasureCopies(tx, keys, mine));
    const asked = (tenantId: string, k = keys) =>
      t.db.withTenant(tenantId, async (tx) => [
        await isErasedValue(tx, k, 'phone', phone),
        (await erasedValuesAt(tx, k, 'phone', [phone, '+971500000702'])).size,
        await fingerprintKeysFit(tx, k),
      ]);
    expect(await asked(C.tenantId)).toEqual([true, 1, 'fit']);
    expect(await asked(C.tenantId, fingerprintKeys(randomBytes(32)))).toEqual([false, 0, 'wrong']);
    expect(await asked(C.tenantId, fingerprintKeys(randomBytes(32), 2))).toEqual([false, 0, 'missing']);
    // a third clinic sees no copied row
    const D = await makeTenant(t.db, 'Retention third', 'AE');
    expect(await asked(D.tenantId)).toEqual([false, 0, 'none']);
    expect(
      await t.db.withTenant(D.tenantId, (tx) =>
        tx.db.selectFrom('platform.erasure_fingerprint').selectAll().execute(),
      ),
    ).toEqual([]);
    for (const change of [sql`set key_owner = null`, sql`set key_owner = ${D.tenantId}::uuid`])
      await expect(
        t.db.withTenant(C.tenantId, (tx) =>
          sql`update platform.erasure_fingerprint ${change}`.execute(tx.db),
        ),
      ).rejects.toThrow(/permission denied/);
    await expect(
      t.db.withTenant(C.tenantId, (tx) =>
        sql`delete from platform.erasure_fingerprint where key_owner is not null`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('a hold and a merge confirmation raced together', () => {
  it('never leave a merged-away Contact under a hold, or a held Contact merged (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const loser = await person(A, `Merge Race Loser ${round}`);
      const survivor = await person(A, `Merge Race Keep ${round}`);
      const p = await run(A, (c) => proposeMerge(c, { loserId: loser.id, survivorId: survivor.id }));
      const target = round % 2 === 0 ? loser : survivor;
      const [held, merged] = await Promise.all([
        code(hold(A, target.id)),
        code(run(A, (c) => confirmMerge(c, p.id))),
      ]);
      expect([held, merged].filter((r) => r === 'ok')).toHaveLength(1);
      const open = await t.db.withTenant(A.tenantId, (tx) => activeHold(tx, 'contact', target.id));
      const req = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('contact.merge_request')
          .select('status')
          .where('id', '=', p.id)
          .executeTakeFirstOrThrow(),
      );
      expect(Boolean(open)).toBe(held === 'ok');
      expect(req.status === 'confirmed').toBe(merged === 'ok');
    }
  });
});
