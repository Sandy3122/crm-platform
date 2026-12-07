// M7-12b (M6-04 isolation review item 3; owner list item 22): the typed field index follows `filterable`. Switching it
// on enqueues `platform.field_index_backfill` in the same transaction, which rebuilds the field's rows from the stored
// values in batches; switching it off deletes the rows in the same transaction, so a later switch on never finds an
// outdated value. Until the backfill is done the readers answer "not ready": a workflow condition blocks
// (`blocked_index_building`), the list filter and the breakdown are refused with errors[] code `index_building`.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactFieldValues } from '../src/modules/contact/commands.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
  updateContact,
} from '../src/modules/contact/index.ts';
import { dealErasureHook, dealMergeMover } from '../src/modules/deal/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  inquiryErasureHook,
  inquiryFieldValues,
  inquiryMergeMover,
} from '../src/modules/inquiry/index.ts';
import { evaluateCondition } from '../src/platform/automation/conditions.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { type FieldValueSource, fieldIndexBackfillKind } from '../src/platform/fields/backfill.ts';
import {
  breakdownFieldIndex,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  FIELD_INDEX_BACKFILL_KIND,
  type FieldDefinition,
  getFieldDefinition,
  queryFieldIndex,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { claim, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
let owner: Awaited<ReturnType<TestDb['raw']>>;
const clock = new TestClock('2026-12-07T08:00:00Z');
const permissions = platformPermissions();
const grants = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'inquiries.view',
    'inquiries.manage',
    'deals.view',
    'deals.manage',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const keys = fingerprintKeys(randomBytes(32));
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };

// the real Contact source, counted: how many pages the backfill asked for
let pages = 0;
const counted: FieldValueSource = (tx, q) => {
  pages++;
  return contactFieldValues(tx, q);
};
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const deadAlerts: { workItemId: string; errorCode: string }[] = [];
registry.register(
  fieldIndexBackfillKind({
    sources: { contact: counted, inquiry: inquiryFieldValues },
    batchSize: 2,
    alert: ({ workItemId, errorCode }) => deadAlerts.push({ workItemId, errorCode }),
  }),
);

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const inT = <R>(tenant: T, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tenant.tenantId, fn);

const field = (
  tenant: T,
  key: string,
  type: 'number' | 'boolean' = 'number',
  more: { entityType?: 'contact' | 'inquiry'; erasureClass?: 'keep_for_counts' } = {},
) =>
  inT(tenant, (tx) =>
    createFieldDefinition(tx, clock, permissions, actor, {
      entityType: more.entityType ?? 'contact',
      key,
      label: key,
      type,
      permission: null,
      filterable: false,
      ...(more.erasureClass ? { erasureClass: more.erasureClass } : {}),
    }),
  );
/** a Lead of `contactId` holding `value` for the Lead field `def` */
const lead = (tenant: T, contactId: string, def: FieldDefinition, value: unknown) =>
  inT(
    tenant,
    async (tx) =>
      (
        await createInquiry(ctx(tx) as InquiryCtx, {
          contactId,
          locationId: tenant.locationIds[0] as string,
          custom: {
            changes: { [def.id]: value },
            grants,
            catalogue: await catalogueFor(tx, permissions, 'inquiry'),
          },
        })
      ).id,
  );
const marker = (tenant: T, def: FieldDefinition) =>
  inT(tenant, async (tx) => {
    const r = await tx.db
      .selectFrom('platform.field_definition')
      .select('validation')
      .where('id', '=', def.id)
      .executeTakeFirstOrThrow();
    return (r.validation as Record<string, unknown>)._index_build;
  });
const person = (tenant: T, def: FieldDefinition, value?: unknown) =>
  inT(
    tenant,
    async (tx) =>
      (
        await createContact(ctx(tx), {
          name: `Backfill Person ${uuidv7().slice(-6)}`,
          locationId: tenant.locationIds[0] as string,
          ...(value === undefined
            ? {}
            : {
                custom: {
                  changes: { [def.id]: value },
                  grants,
                  catalogue: await catalogueFor(tx, permissions, 'contact'),
                },
              }),
        })
      ).id,
  );
const setValue = (tenant: T, def: FieldDefinition, id: string, value: unknown) =>
  inT(tenant, async (tx) =>
    updateContact(ctx(tx), id, {
      custom: {
        changes: { [def.id]: value },
        grants,
        catalogue: await catalogueFor(tx, permissions, 'contact'),
      },
    }),
  );
const flag = (tenant: T, def: FieldDefinition, filterable: boolean) =>
  inT(tenant, (tx) => updateFieldDefinition(tx, clock, actor, def.id, { filterable }, { registry }));
const reload = (tenant: T, def: FieldDefinition) =>
  inT(tenant, async (tx) => (await getFieldDefinition(tx, def.id)) as FieldDefinition);
/** the field's index rows, record id -> the typed value */
const rows = (tenant: T, def: FieldDefinition) =>
  inT(tenant, async (tx) => {
    const r = await tx.db
      .selectFrom('platform.field_value_index')
      .select(['record_id', 'value_number', 'value_bool'])
      .where('field_id', '=', def.id)
      .orderBy('record_id')
      .execute();
    return Object.fromEntries(r.map((x) => [x.record_id, x.value_number ?? x.value_bool]));
  });
const items = (tenant: T, def: FieldDefinition) =>
  inT(tenant, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'last_error_code'])
      .where('kind', '=', FIELD_INDEX_BACKFILL_KIND)
      .where('ref_id', '=', def.id)
      .orderBy('id')
      .execute(),
  );
const drain = async () => {
  for (let i = 0; i < 40; i++) {
    const ran = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'backfill',
      concurrency: 1,
    }).runOnce();
    if (ran.length === 0) return;
    clock.advance(1_000);
  }
  throw new Error('queue did not drain');
};
const condition = (tenant: T, def: FieldDefinition, recordId: string) =>
  inT(tenant, (tx) =>
    evaluateCondition(
      tx,
      { id: 'c', type: 'condition', kind: 'field', field: catalogueId(def), op: 'gte', value: 1 },
      { entityType: 'contact', entityId: recordId },
      { clock, locationId: async () => null },
    ),
  );
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => (e instanceof ProblemError ? (e.extra?.errors?.[0]?.code ?? e.code) : String(e)),
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Backfill A', 'AE');
  B = await makeTenant(t.db, 'Backfill B', 'IN');
  owner = await t.raw('postgres');
  registry.register(contactErasureKind(t.db)); // an erasure enqueues its follow-up
}, 180_000);
afterAll(async () => t?.dispose());

describe('field-index backfill (M7-12b)', () => {
  it('switching filterable on after values exist: not ready until the backfill runs, then rows equal the stored values', async () => {
    const def = await field(A, 'visits_on');
    const values = [3, 7, 0, 12.5, 4];
    const ids = [];
    for (const v of values) ids.push(await person(A, def, v));
    const blank = await person(A, def); // no value: no row
    expect(await rows(A, def)).toEqual({}); // not filterable: nothing indexed yet

    const on = await flag(A, def, true);
    expect(on.indexReady).toBe(false);
    expect(on.validation).toEqual({}); // the marker never shows in the definition
    expect(await items(A, def)).toEqual([{ state: 'ready', last_error_code: null }]); // enqueued with the switch

    pages = 0;
    await drain();
    expect(pages).toBe(3); // 5 values in batches of 2
    expect((await reload(A, def)).indexReady).toBe(true);
    expect(await items(A, def)).toEqual([{ state: 'done', last_error_code: null }]);
    const want = Object.fromEntries(ids.map((id, i) => [id, String(values[i])]));
    const got = await rows(A, def);
    expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
    for (const [id, v] of Object.entries(want)) expect(Number(got[id])).toBe(Number(v));
    expect(got[blank]).toBeUndefined();
  });

  it('switching off deletes the rows at once; a value changed meanwhile is never read stale after switching on again', async () => {
    const def = await field(A, 'visits_off_on');
    const id = await person(A, def, 5);
    await flag(A, def, true);
    await drain();
    expect(Object.values(await rows(A, def)).map(Number)).toEqual([5]);

    await flag(A, def, false); // same transaction: the rows are gone
    expect(await rows(A, def)).toEqual({});
    await setValue(A, def, id, 9); // not filterable: stored, not indexed
    expect(await rows(A, def)).toEqual({});

    await flag(A, def, true);
    expect(await rows(A, def)).toEqual({}); // never the outdated 5 while the backfill waits
    expect(await condition(A, def, id)).toEqual({ blocked: 'blocked_index_building' });
    await drain();
    expect(Object.values(await rows(A, def)).map(Number)).toEqual([9]);
  });

  it('while the backfill waits every reader answers not ready: the condition blocks, the filter and the breakdown are refused', async () => {
    const num = await field(A, 'score_wait');
    const yes = await field(A, 'opted_wait', 'boolean');
    const id = await person(A, num, 8);
    await setValue(A, yes, id, true);
    await flag(A, num, true);
    await flag(A, yes, true);

    // the condition would be true (8 >= 1), and with an empty index false: it is neither, it blocks (fail closed)
    expect(await condition(A, num, id)).toEqual({ blocked: 'blocked_index_building' });
    expect(
      await refusal(
        inT(A, async (tx) =>
          queryFieldIndex(tx, {
            entityType: 'contact',
            fieldId: num.id,
            grants,
            catalogue: await catalogueFor(tx, permissions, 'contact'),
            gte: 1,
          }),
        ),
      ),
    ).toBe('index_building');
    expect(
      await inT(A, (tx) =>
        breakdownFieldIndex(tx, { entityType: 'contact', fieldId: yes.id, grants, recordIds: [id] }),
      ),
    ).toEqual({ kind: 'index_building' });

    await drain();
    expect(await condition(A, num, id)).toBe('true');
    const b = await inT(A, (tx) =>
      breakdownFieldIndex(tx, { entityType: 'contact', fieldId: yes.id, grants, recordIds: [id] }),
    );
    expect(b).toMatchObject({ kind: 'counts', counts: [{ value: true, count: 1 }], withValue: 1 });
  });

  it('two backfills queued for one field do the work once: the second finds it finished', async () => {
    const def = await field(A, 'visits_twice');
    for (const v of [1, 2, 3]) await person(A, def, v);
    await flag(A, def, true);
    await flag(A, def, false);
    await flag(A, def, true); // a second item for the same field, waiting behind the first (ordering key)
    expect((await items(A, def)).map((i) => i.state)).toEqual(['ready', 'ready']);

    pages = 0;
    await drain();
    expect(pages).toBe(2); // 3 values in batches of 2, read by the first item only
    expect((await items(A, def)).map((i) => i.state)).toEqual(['done', 'done']);
    expect(
      Object.values(await rows(A, def))
        .map(Number)
        .sort(),
    ).toEqual([1, 2, 3]);
  });

  it('a write in flight when filterable is switched on is never lost: the switch waits for it, the backfill reads it', async () => {
    for (let round = 0; round < 3; round++) {
      const def = await field(A, `visits_race_${round}`);
      const id = await person(A, def, 1);
      let release = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let written = () => {};
      const wrote = new Promise<void>((r) => {
        written = r;
      });
      // the writer read "not filterable" and holds its transaction open
      const writer = inT(A, async (tx) => {
        await updateContact(ctx(tx), id, {
          custom: {
            changes: { [def.id]: 6 },
            grants,
            catalogue: await catalogueFor(tx, permissions, 'contact'),
          },
        });
        written();
        await gate;
      });
      await wrote;
      let switched = false;
      const on = flag(A, def, true).then(() => {
        switched = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(switched).toBe(false); // the switch waits for the writer's hold on the definition
      release();
      await Promise.all([writer, on]);
      await drain();
      expect(Object.values(await rows(A, def)).map(Number)).toEqual([6]);
    }
  });

  it("tenant A's backfill never writes tenant B's rows, even with B's same field waiting for its own", async () => {
    const a = await field(A, 'shared_key');
    const b = await field(B, 'shared_key');
    await person(A, a, 1);
    const inB = await person(B, b, 2);
    await flag(A, a, true);
    await flag(B, b, true);
    // B's own item is held back, so only A's runs
    await owner.query(
      `update platform.work_item set not_before = now() + interval '1 day' where tenant_id = $1 and kind = $2`,
      [B.tenantId, FIELD_INDEX_BACKFILL_KIND],
    );
    await drain();
    expect(Object.values(await rows(A, a)).map(Number)).toEqual([1]);
    expect(await rows(B, b)).toEqual({}); // A's run wrote nothing for B
    expect(await marker(B, b)).toEqual({ after: null }); // and did not touch B's mark or cursor
    expect((await reload(B, b)).indexReady).toBe(false);
    const anyB = await inT(B, (tx) =>
      tx.db
        .selectFrom('platform.field_value_index')
        .select('record_id')
        .where('record_id', '=', inB)
        .execute(),
    );
    expect(anyB).toEqual([]);
    expect(await items(B, b)).toEqual([{ state: 'ready', last_error_code: null }]);
    // release B's item so later tests start from an empty queue
    await owner.query(`update platform.work_item set not_before = $3 where tenant_id = $1 and kind = $2`, [
      B.tenantId,
      FIELD_INDEX_BACKFILL_KIND,
      clock.now(),
    ]);
    await drain();
    expect(Object.values(await rows(B, b)).map(Number)).toEqual([2]);
  });

  it('an erased Contact and its Leads get no row back: their kept values stay out of the index', async () => {
    await inT(A, (tx) => ensureInquirySetup(ctx(tx) as InquiryCtx));
    // kept for counts: erasure leaves these values in the stored JSON, but removes them from the index
    const onPerson = await field(A, 'erase_person', 'boolean', { erasureClass: 'keep_for_counts' });
    const onLead = await field(A, 'erase_lead', 'boolean', {
      entityType: 'inquiry',
      erasureClass: 'keep_for_counts',
    });
    const gone = await person(A, onPerson, true);
    const kept = await person(A, onPerson, false);
    const goneLead = await lead(A, gone, onLead, true);
    const keptLead = await lead(A, kept, onLead, false);
    await inT(A, (tx) =>
      eraseContact(ctx(tx), gone, { keys, grants, hooks: [inquiryErasureHook, dealErasureHook] }),
    );
    await flag(A, onPerson, true);
    await flag(A, onLead, true);
    await drain();
    expect(await rows(A, onPerson)).toEqual({ [kept]: false });
    expect(await rows(A, onLead)).toEqual({ [keptLead]: false });
    expect((await rows(A, onLead))[goneLead]).toBeUndefined();
  });

  it('a merged-away Contact gets no row back; the survivor keeps its own value', async () => {
    const def = await field(A, 'merge_person');
    const loser = await person(A, def, 3);
    const survivor = await person(A, def, 4);
    const proposal = await inT(A, (tx) => proposeMerge(ctx(tx), { loserId: loser, survivorId: survivor }));
    await inT(A, (tx) => confirmMerge(ctx(tx), proposal.id, { movers: [dealMergeMover, inquiryMergeMover] }));
    await flag(A, def, true);
    await drain();
    expect(Object.keys(await rows(A, def))).toEqual([survivor]);
  });

  it('a worker whose claim was taken over writes nothing: no rows, the cursor unchanged', async () => {
    const def = await field(A, 'visits_stale');
    for (const v of [1, 2, 3]) await person(A, def, v);
    await flag(A, def, true);
    const [item] = await claim(t.db, {
      pool: 'd',
      workerId: 'stale',
      batch: 1,
      perTenantPerRound: 1,
      inflightCapPerTenant: 1,
      leaseMsByKind: new Map([[FIELD_INDEX_BACKFILL_KIND, 120_000]]),
      defaultLeaseMs: 60_000,
      now: clock.now(),
    });
    expect(item?.kind).toBe(FIELD_INDEX_BACKFILL_KIND);
    // another worker took the item over (its lease ran out): attempt + 1 fences this one
    await owner.query(`update platform.work_item set attempt = attempt + 1 where id = $1`, [item?.id]);
    await new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'stale', concurrency: 1 }).process(
      item as NonNullable<typeof item>,
    );
    expect(await rows(A, def)).toEqual({});
    expect(await marker(A, def)).toEqual({ after: null });
    expect(await items(A, def)).toEqual([{ state: 'claimed', last_error_code: null }]);
    // the new holder finishes it
    await owner.query(`update platform.work_item set state = 'ready', lease_until = null where id = $1`, [
      item?.id,
    ]);
    await drain();
    expect(
      Object.values(await rows(A, def))
        .map(Number)
        .sort(),
    ).toEqual([1, 2, 3]);
  });

  it('a stored value the index cannot hold: the item goes dead for platform operations, nothing is written, readers stay blocked', async () => {
    const def = await field(A, 'visits_broken');
    const good = await person(A, def, 1);
    const bad = await person(A, def, 2);
    // a stored value of the wrong shape (no command can write it; a defect or a hand edit could)
    await owner.query(
      `update contact.contact set custom_values = jsonb_set(custom_values, array[$1::text], '"many"') where id = $2`,
      [def.id, bad],
    );
    await flag(A, def, true);
    await drain();
    expect(await items(A, def)).toEqual([{ state: 'dead', last_error_code: 'field_index_value_invalid' }]);
    expect(await rows(A, def)).toEqual({});
    expect((await reload(A, def)).indexReady).toBe(false);
    expect(await condition(A, def, good)).toEqual({ blocked: 'blocked_index_building' });
    expect(registry.get(FIELD_INDEX_BACKFILL_KIND).deadLetterOwner).toBe('platform_operations');
    // and it is said, ids and codes only
    expect(deadAlerts).toEqual([{ workItemId: expect.any(String), errorCode: 'field_index_value_invalid' }]);
  });
});
