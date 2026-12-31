// M6-10 slice 3: Contact tags (PADR-086, `05f` section 21, accepted 2026-12-03). The module's own rules on a real
// PostgreSQL: the closed list of definitions, a tag put on and taken off a Contact (idempotent), the two caps, tags
// following a merge, tags removed by an erasure, the list filter by tag and "without tag", and tenant isolation.
// The workflow action and the condition are in `workflow-tag-action.test.ts`; the routes in `contact-tags-api.test.ts`.
// Synthetic data only: invented names, a label that is easy to find in any log, feed, event or audit row.
//
// Criteria (PADR-086), each with its tests below:
//   1. a tag is a label from a closed list the tenant keeps: create, rename, retire; a retired tag cannot be added,
//      stays on those who carry it and can still be removed; a definition is deleted only through the deletion helper (PADR-107):
//      the database refuses a delete while a Contact carries it, the code never changes
//   2. adding a carried tag or removing an absent one changes nothing and emits nothing (`05d` 87)
//   3. a real change raises the version, writes one `updated` feed entry and the event `contact.tags_changed`;
//      the audit row, the feed and the event hold ids only, never the label; an import/restore writes no event
//   4. a merged, erased or held Contact gets no tag
//   5. 200 definitions per tenant, 50 tags per Contact, through the plan-limit check
//   6. a merge moves the loser's tags to the survivor as a union (retired ones too); an erasure deletes the person's
//      tags and keeps the definitions
//   7. the Contact list filters by tag and without tag, inside the one statement the reach is built in
//   8. isolation: tenant A's tag is invisible and unusable in tenant B (it answers like an unknown tag), and B still
//      sees and uses its own
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactTag,
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  contactHasTag,
  createContact,
  createTagDefinition,
  deleteContactTags,
  eraseContact,
  getContact,
  getTagDefinition,
  listContacts,
  listTagDefinitions,
  moveContactTags,
  placeContactHold,
  proposeMerge,
  removeContactTag,
  type TagCtx,
  tagsOfContact,
  updateTagDefinition,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-04T09:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const staff = uuidv7();
const keys = fingerprintKeys(randomBytes(32));
const ERASE_GRANTS = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);
/** a label nobody would use by accident: it must never appear in a feed entry, an event or an audit row */
const SECRET_LABEL = 'Quokka Zephyr Label';

let t: TestDb;
let seq = 0;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  registry.register(contactErasureKind(t.db));
}, 60_000);
afterAll(async () => t?.dispose());

const actor = () => ({ actorType: 'membership' as const, actorId: staff, correlationId: uuidv7() });
const contactCtx = (tx: TenantTx): ContactCtx => ({ tx, clock, registry, actor: actor(), origin: 'user' });
/** what a route builds: the user's origin and an emitter over the event bus, in the write's own transaction */
const tagCtx = (tx: TenantTx, o: Partial<TagCtx> = {}): TagCtx => ({
  tx,
  clock,
  registry,
  actor: actor(),
  origin: 'user',
  emit: (tx2, e) => bus.emit(tx2, { ...e, origin: 'user', correlationId: uuidv7() }),
  ...o,
});
const run = <R>(tn: Tenant, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tn.tenantId, fn);
const person = (tn: Tenant, name = `Tagtest Person ${++seq}`) =>
  run(tn, (tx) => createContact(contactCtx(tx), { name, locationId: tn.locationIds[0] as string }));
const define = (tn: Tenant, code: string, label = `Label ${code}`) =>
  run(tn, (tx) => createTagDefinition(tagCtx(tx), { code, label }));
const add = (tn: Tenant, contactId: string, tagId: string, o: Partial<TagCtx> = {}) =>
  run(tn, (tx) => addContactTag(tagCtx(tx, o), contactId, tagId));
const remove = (tn: Tenant, contactId: string, tagId: string, o: Partial<TagCtx> = {}) =>
  run(tn, (tx) => removeContactTag(tagCtx(tx, o), contactId, tagId));
const carried = (tn: Tenant, contactId: string) =>
  run(tn, async (tx) => (await tagsOfContact(tx, contactId)).map((x) => x.code));
const versionOf = (tn: Tenant, id: string) => run(tn, async (tx) => (await getContact(tx, id))?.version);
/** what a refused call says: the problem code, and the first field error code when there is one */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => {
      if (!(e instanceof ProblemError)) return `other:${(e as Error).message}`;
      const f = e.extra?.errors?.[0];
      return f ? `${e.code}:${f.field}:${f.code}` : e.code;
    },
  );
const pgCode = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) =>
      (e as { code?: string; cause?: { code?: string } }).code ??
      (e as { cause?: { code?: string } }).cause?.code ??
      'other',
  );
/** everything the Contact's change left behind, as plain rows (ids and codes only is the rule) */
async function traces(tn: Tenant, contactId: string) {
  return run(tn, async (tx) => ({
    feed: (
      await sql<{ op: string; origin: string; entity_version: string }>`
        select op, origin, entity_version from platform.change_entry
         where entity_type = 'contact' and entity_id = ${contactId} order by entity_version`.execute(tx.db)
    ).rows,
    events: (
      await sql<{ type: string; origin: string; entity_version: string }>`
        select type, origin, entity_version from platform.business_event
         where entity_id = ${contactId} and type = 'contact.tags_changed' order by entity_version`.execute(
        tx.db,
      )
    ).rows,
    audit: (
      await sql<{ action: string; data: Record<string, unknown> }>`
        select action, data from platform.audit_log
         where entity_id = ${contactId} and action like 'contact.tag_%' order by at, id`.execute(tx.db)
    ).rows,
  }));
}

describe('the closed list of tag definitions', () => {
  it('creates a tag with a code and a label, lists it by code, and trims the label', async () => {
    const A = await makeTenant(t.db, 'Tags List A');
    const vip = await define(A, 'vip_patients', '  Priority  ');
    await define(A, 'anxious');
    expect(vip).toMatchObject({ code: 'vip_patients', label: 'Priority', retired: false });
    expect(vip.id).toMatch(/^[0-9a-f-]{36}$/);
    const list = await run(A, (tx) => listTagDefinitions(tx));
    expect(list.map((d) => d.code)).toEqual(['anxious', 'vip_patients']); // ordered by code
    expect(await run(A, (tx) => getTagDefinition(tx, vip.id))).toEqual(vip);
  });

  it('refuses a code that is not lower case, digits and underscores, an empty or over-long label', async () => {
    const A = await makeTenant(t.db, 'Tags Refuse A');
    for (const code of ['VIP', 'has space', 'x', '9lives', 'a-b', '', 'é_tag', `a${'b'.repeat(63)}`])
      expect(await refusal(define(A, code)), `code "${code}"`).toBe('bad_request:code:invalid');
    expect(await refusal(define(A, 'okay_code', ''))).toBe('bad_request:label:invalid');
    expect(await refusal(define(A, 'okay_code', '   '))).toBe('bad_request:label:invalid');
    expect(await refusal(define(A, 'okay_code', 'x'.repeat(61)))).toBe('bad_request:label:invalid');
    expect(await run(A, (tx) => listTagDefinitions(tx, { includeRetired: true }))).toEqual([]); // nothing was made
    // the two edges that are allowed
    expect(await refusal(define(A, 'ab', 'x'.repeat(60)))).toBe('accepted');
    expect(await refusal(define(A, `a${'b'.repeat(62)}`, 'long code'))).toBe('accepted');
  });

  it('a code is unique per tenant: a second one is refused, and another tenant may use the same code', async () => {
    const A = await makeTenant(t.db, 'Tags Dup A');
    const B = await makeTenant(t.db, 'Tags Dup B');
    await define(A, 'lapsed');
    expect(await refusal(define(A, 'lapsed', 'Another label'))).toBe('bad_request:code:duplicate');
    expect(await refusal(define(B, 'lapsed'))).toBe('accepted');
  });

  it('renames a tag: the label changes, the code and the id never do, and the audit row says the code, not the label', async () => {
    const A = await makeTenant(t.db, 'Tags Rename A');
    const d = await define(A, 'recall', 'Recall');
    const renamed = await run(A, (tx) => updateTagDefinition(tagCtx(tx), d.id, { label: SECRET_LABEL }));
    expect(renamed).toEqual({ id: d.id, code: 'recall', label: SECRET_LABEL, retired: false });
    expect(await refusal(run(A, (tx) => updateTagDefinition(tagCtx(tx), d.id, { label: '' })))).toBe(
      'bad_request:label:invalid',
    );
    const audit = await run(
      A,
      async (tx) =>
        (
          await sql<{ action: string; data: unknown }>`
          select action, data from platform.audit_log where entity_id = ${d.id} order by at, id`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(audit.map((r) => r.action)).toEqual([
      'contact.tag_definition_created',
      'contact.tag_definition_updated',
    ]);
    expect(JSON.stringify(audit)).not.toContain(SECRET_LABEL);
    expect(JSON.stringify(audit)).not.toContain('Recall');
    // an update that changes nothing writes nothing
    const before = audit.length;
    await run(A, (tx) => updateTagDefinition(tagCtx(tx), d.id, {}));
    const after = await run(A, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.audit_log where entity_id = ${d.id}`.execute(tx.db)
        ).rows[0]?.n,
      ),
    );
    expect(after).toBe(before);
  });

  it('retires a tag: hidden from the list unless asked for, cannot be added, stays on its carriers, can still be removed, and can come back', async () => {
    const A = await makeTenant(t.db, 'Tags Retire A');
    const keep = await define(A, 'keep_me');
    const old = await define(A, 'old_label');
    const holder = await person(A);
    const other = await person(A);
    await add(A, holder.id, old.id);
    const retired = await run(A, (tx) => updateTagDefinition(tagCtx(tx), old.id, { retired: true }));
    expect(retired.retired).toBe(true);
    expect((await run(A, (tx) => listTagDefinitions(tx))).map((d) => d.code)).toEqual(['keep_me']);
    expect(
      (await run(A, (tx) => listTagDefinitions(tx, { includeRetired: true }))).map((d) => d.code),
    ).toEqual(['keep_me', 'old_label']);
    // cannot be added to anybody
    expect(await refusal(add(A, other.id, old.id))).toBe('bad_request:tag_id:retired');
    expect(await carried(A, other.id)).toEqual([]);
    // the carrier keeps it, and it shows as retired
    expect(
      await run(A, async (tx) => (await tagsOfContact(tx, holder.id)).map((x) => [x.code, x.retired])),
    ).toEqual([['old_label', true]]);
    // a retired tag is still removable: that is how a tenant clears a retired label
    expect((await remove(A, holder.id, old.id)).changed).toBe(true);
    expect(await carried(A, holder.id)).toEqual([]);
    // un-retiring lets it be added again; the other tag was never affected
    await run(A, (tx) => updateTagDefinition(tagCtx(tx), old.id, { retired: false }));
    expect((await add(A, other.id, old.id)).changed).toBe(true);
    expect((await add(A, other.id, keep.id)).changed).toBe(true);
    expect(await carried(A, other.id)).toEqual(['keep_me', 'old_label']);
  });

  it('a definition is deleted only while nobody carries it, only by its own tenant, and the code cannot be rewritten: the application role has no such right', async () => {
    const A = await makeTenant(t.db, 'Tags Grants A');
    const B = await makeTenant(t.db, 'Tags Grants B');
    const d = await define(A, 'permanent');
    const bOwn = await define(B, 'b_own');
    const c = await person(A);
    await add(A, c.id, d.id);
    // PADR-107: the application holds DELETE on the definition, but a tag a Contact carries cannot go: the
    // foreign key refuses it even for raw SQL, so the helper's "move first" is the only way out
    expect(
      await pgCode(run(A, (tx) => sql`delete from contact.tag_definition where id = ${d.id}`.execute(tx.db))),
    ).toBe('23503');
    expect((await run(A, (tx) => getTagDefinition(tx, d.id)))?.code).toBe('permanent');
    // another tenant's delete reaches no row (the row is invisible to it), and its own tag is still there to delete
    const reached = await run(B, (tx) =>
      sql`delete from contact.tag_definition where id = ${d.id}`.execute(tx.db),
    );
    expect(Number(reached.numAffectedRows ?? 0)).toBe(0);
    expect((await run(A, (tx) => getTagDefinition(tx, d.id)))?.code).toBe('permanent');
    expect((await run(B, (tx) => getTagDefinition(tx, bOwn.id)))?.code).toBe('b_own');
    // a tag nobody carries can go
    const spare = await define(A, 'spare');
    const gone = await run(A, (tx) =>
      sql`delete from contact.tag_definition where id = ${spare.id}`.execute(tx.db),
    );
    expect(Number(gone.numAffectedRows ?? 0)).toBe(1);
    expect(await run(A, (tx) => getTagDefinition(tx, spare.id))).toBeUndefined();
    // the code and the tenant are never rewritten (column grants: label, retired, updated_at only)
    expect(
      await pgCode(
        run(A, (tx) =>
          sql`update contact.tag_definition set code = 'changed' where id = ${d.id}`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
    expect(
      await pgCode(
        run(A, (tx) =>
          sql`update contact.tag_definition set tenant_id = tenant_id where id = ${d.id}`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
    // a tag on a Contact is attached or taken off, never rewritten in place
    expect(
      await pgCode(
        run(A, (tx) =>
          sql`update contact.contact_tag set added_by_origin = 'x_y' where contact_id = ${c.id}`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('42501');
    expect((await run(A, (tx) => getTagDefinition(tx, d.id)))?.code).toBe('permanent');
  });

  it('refuses an unknown tag id, a malformed one, and an unknown Contact, all as "not found"', async () => {
    const A = await makeTenant(t.db, 'Tags Unknown A');
    const d = await define(A, 'known');
    const c = await person(A);
    expect(await refusal(add(A, c.id, uuidv7()))).toBe('not_found');
    expect(await refusal(add(A, c.id, 'not-a-uuid'))).toBe('not_found');
    expect(await refusal(remove(A, c.id, uuidv7()))).toBe('not_found');
    expect(await refusal(add(A, uuidv7(), d.id))).toBe('not_found');
    expect(await refusal(add(A, 'not-a-uuid', d.id))).toBe('not_found');
    expect(await refusal(run(A, (tx) => updateTagDefinition(tagCtx(tx), uuidv7(), { label: 'x' })))).toBe(
      'not_found',
    );
  });
});

describe('a tag on a Contact: added, removed, idempotent', () => {
  it('adding raises the version once, writes one feed entry, one event, one audit row; adding again changes and emits nothing', async () => {
    const A = await makeTenant(t.db, 'Tags Add A');
    const d = await define(A, 'welcome', SECRET_LABEL);
    const c = await person(A);
    expect(c.version).toBe(1);
    const first = await add(A, c.id, d.id);
    expect(first).toEqual({ changed: true });
    expect(await versionOf(A, c.id)).toBe(2);
    const one = await traces(A, c.id);
    expect(one.feed.map((f) => [f.op, f.origin, Number(f.entity_version)])).toEqual([
      ['created', 'user', 1],
      ['updated', 'user', 2],
    ]);
    expect(one.events.map((e) => [e.type, e.origin, Number(e.entity_version)])).toEqual([
      ['contact.tags_changed', 'user', 2],
    ]);
    expect(one.audit).toEqual([{ action: 'contact.tag_added', data: { version: 2, tag_id: d.id } }]);

    // again: nothing changes, nothing is written, nothing is emitted (`05d` 87)
    expect(await add(A, c.id, d.id)).toEqual({ changed: false });
    expect(await add(A, c.id, d.id)).toEqual({ changed: false });
    expect(await versionOf(A, c.id)).toBe(2);
    expect(await traces(A, c.id)).toEqual(one);
    expect(await carried(A, c.id)).toEqual(['welcome']);
  });

  it('removing raises the version once; removing a tag the Contact does not carry changes and emits nothing', async () => {
    const A = await makeTenant(t.db, 'Tags Remove A');
    const have = await define(A, 'have');
    const never = await define(A, 'never');
    const c = await person(A);
    await add(A, c.id, have.id);
    // a tag never carried
    expect(await remove(A, c.id, never.id)).toEqual({ changed: false });
    expect(await versionOf(A, c.id)).toBe(2);
    expect((await traces(A, c.id)).events).toHaveLength(1);
    // a tag carried
    expect(await remove(A, c.id, have.id)).toEqual({ changed: true });
    expect(await versionOf(A, c.id)).toBe(3);
    const after = await traces(A, c.id);
    expect(after.events.map((e) => Number(e.entity_version))).toEqual([2, 3]);
    expect(after.audit.map((a) => a.action)).toEqual(['contact.tag_added', 'contact.tag_removed']);
    // and a second removal is again a no-op
    expect(await remove(A, c.id, have.id)).toEqual({ changed: false });
    expect(await versionOf(A, c.id)).toBe(3);
    expect(await traces(A, c.id)).toEqual(after);
    expect(await carried(A, c.id)).toEqual([]);
  });

  it('two requests adding the same tag at the same moment make exactly one change (repeated)', async () => {
    const A = await makeTenant(t.db, 'Tags Race A');
    const d = await define(A, 'race');
    for (let round = 0; round < 4; round++) {
      const c = await person(A);
      const results = await Promise.all([add(A, c.id, d.id), add(A, c.id, d.id), add(A, c.id, d.id)]);
      expect(results.filter((r) => r.changed)).toHaveLength(1);
      expect(await versionOf(A, c.id)).toBe(2);
      expect((await traces(A, c.id)).events).toHaveLength(1);
      expect(await carried(A, c.id)).toEqual(['race']);
    }
  });

  it('the feed, the event and the audit hold ids only: the label is in none of them, and the feed names no tag', async () => {
    const A = await makeTenant(t.db, 'Tags Privacy A');
    const d = await define(A, 'private_one', SECRET_LABEL);
    const c = await person(A, 'Quentin Privacytest');
    await add(A, c.id, d.id);
    await remove(A, c.id, d.id);
    const seen = JSON.stringify(await traces(A, c.id));
    expect(seen).not.toContain(SECRET_LABEL);
    expect(seen).not.toContain('Quokka');
    expect(seen).not.toContain('private_one'); // not even the code: ids and versions
    expect(seen).not.toContain('Quentin');
    const stored = await run(
      A,
      async (tx) =>
        (await sql<{ r: string }>`select row_to_json(t)::text r from contact.contact_tag t`.execute(tx.db))
          .rows,
    );
    expect(stored).toEqual([]); // removed rows are really gone
  });

  it('an import (or a restore) writes the feed entry with its origin but never publishes a business event', async () => {
    const A = await makeTenant(t.db, 'Tags Import A');
    const d = await define(A, 'imported');
    for (const origin of ['import', 'restore', 'migration', 'parameter_change'] as const) {
      const c = await person(A);
      // the emitter IS passed, as a careless caller might: the module still refuses to publish
      expect(await add(A, c.id, d.id, { origin })).toEqual({ changed: true });
      const tr = await traces(A, c.id);
      expect(tr.events, origin).toEqual([]);
      expect(
        tr.feed.map((f) => f.origin),
        origin,
      ).toEqual(['user', origin]);
      const row = await run(A, async (tx) => (await tagsOfContact(tx, c.id))[0]);
      expect(row?.addedByOrigin).toBe(origin);
    }
  });

  it('records the origin that attached the tag (`user`, `automation`) and never who', async () => {
    const A = await makeTenant(t.db, 'Tags Origin A');
    const d = await define(A, 'origin_tag');
    const e = await define(A, 'origin_tag_two');
    const c = await person(A);
    await add(A, c.id, d.id);
    await add(A, c.id, e.id, { origin: 'automation' });
    const rows = await run(A, async (tx) =>
      (await tagsOfContact(tx, c.id)).map((x) => [x.code, x.addedByOrigin]),
    );
    expect(rows).toEqual([
      ['origin_tag', 'user'],
      ['origin_tag_two', 'automation'],
    ]);
  });

  it('a merged, erased or held Contact gets no tag and loses none by a refused write', async () => {
    const A = await makeTenant(t.db, 'Tags Unavailable A');
    const d = await define(A, 'blocked_one');
    const loser = await person(A);
    const survivor = await person(A);
    const erased = await person(A);
    const held = await person(A);
    const heldWith = await person(A);
    await add(A, heldWith.id, d.id);
    const p = await run(A, (tx) =>
      proposeMerge(contactCtx(tx), { loserId: loser.id, survivorId: survivor.id }),
    );
    await run(A, (tx) => confirmMerge(contactCtx(tx), p.id));
    await run(A, (tx) => eraseContact(contactCtx(tx), erased.id, { keys, grants: ERASE_GRANTS }));
    for (const id of [held.id, heldWith.id])
      await run(A, (tx) =>
        placeContactHold(contactCtx(tx), id, { reason: 'dispute', reviewOn: '2027-06-01' }),
      );
    for (const [name, id] of [
      ['merged', loser.id],
      ['erased', erased.id],
      ['held', held.id],
    ] as const) {
      expect(await refusal(add(A, id, d.id)), `add on a ${name} Contact`).toBe('not_found');
      expect(await refusal(remove(A, id, d.id)), `remove on a ${name} Contact`).toBe('not_found');
    }
    // a held Contact keeps what it has and cannot lose it either
    expect(await refusal(remove(A, heldWith.id, d.id))).toBe('not_found');
    expect(await carried(A, heldWith.id)).toEqual(['blocked_one']);
    // and the survivor, an ordinary Contact, is taggable
    expect((await add(A, survivor.id, d.id)).changed).toBe(true);
  });
});

describe('the two caps (PADR-086 point 10, through the plan-limit check)', () => {
  it('both plans allow 200 definitions per tenant and 50 tags per Contact', () => {
    for (const plan of [PLANS.plan1, PLANS.plan2]) {
      expect(plan.contact_tag_definitions).toBe(200);
      expect(plan.tags_per_contact).toBe(50);
    }
  });

  it('the 201st definition of a tenant is refused with the plan-limit problem; another tenant is not affected; a retired one still counts', async () => {
    const A = await makeTenant(t.db, 'Tags Cap Defs A');
    const B = await makeTenant(t.db, 'Tags Cap Defs B');
    await run(A, async (tx) => {
      for (let i = 0; i < 200; i++)
        await createTagDefinition(tagCtx(tx), { code: `tag_${i}`, label: `Tag ${i}` });
    });
    expect(await run(A, async (tx) => (await listTagDefinitions(tx)).length)).toBe(200);
    expect(await refusal(define(A, 'one_too_many'))).toBe(
      'plan_limit_reached:contact_tag_definitions:plan_limit_reached',
    );
    expect(await run(A, async (tx) => (await listTagDefinitions(tx, { includeRetired: true })).length)).toBe(
      200,
    );
    // retiring one does not free the slot: a definition is never deleted, so the cap counts all of them
    const first = await run(A, async (tx) => (await listTagDefinitions(tx))[0]);
    await run(A, (tx) => updateTagDefinition(tagCtx(tx), (first as { id: string }).id, { retired: true }));
    expect(await refusal(define(A, 'still_too_many'))).toBe(
      'plan_limit_reached:contact_tag_definitions:plan_limit_reached',
    );
    // another tenant is on its own count
    expect(await refusal(define(B, 'fresh_start'))).toBe('accepted');
  });

  it('the 51st tag on one Contact is refused and changes nothing; a carried tag at the cap is still a no-op; removing one makes room', async () => {
    const A = await makeTenant(t.db, 'Tags Cap Per A');
    const defs = await run(A, async (tx) => {
      const out = [];
      for (let i = 0; i < 52; i++)
        out.push(await createTagDefinition(tagCtx(tx), { code: `cap_${i}`, label: `Cap ${i}` }));
      return out;
    });
    const c = await person(A);
    const other = await person(A);
    await run(A, async (tx) => {
      for (const d of defs.slice(0, 50)) await addContactTag(tagCtx(tx), c.id, d.id);
    });
    expect(await run(A, async (tx) => (await tagsOfContact(tx, c.id)).length)).toBe(50);
    const v = await versionOf(A, c.id);
    expect(await refusal(add(A, c.id, (defs[50] as { id: string }).id))).toBe(
      'plan_limit_reached:tags_per_contact:plan_limit_reached',
    );
    expect(await versionOf(A, c.id)).toBe(v); // a refused write leaves no trace
    expect(await run(A, async (tx) => (await tagsOfContact(tx, c.id)).length)).toBe(50);
    // a tag it already carries is not "over the cap": it is a no-op
    expect(await add(A, c.id, (defs[3] as { id: string }).id)).toEqual({ changed: false });
    // the cap is per Contact: someone else may take the tag the first one could not
    expect((await add(A, other.id, (defs[50] as { id: string }).id)).changed).toBe(true);
    // removing one makes room for exactly one
    await remove(A, c.id, (defs[0] as { id: string }).id);
    expect((await add(A, c.id, (defs[50] as { id: string }).id)).changed).toBe(true);
    expect(await refusal(add(A, c.id, (defs[51] as { id: string }).id))).toBe(
      'plan_limit_reached:tags_per_contact:plan_limit_reached',
    );
  });

  it('a plan with a smaller cap is honoured (the limit is read from the plan, not a literal)', async () => {
    const A = await makeTenant(t.db, 'Tags Cap Plan A');
    const [a, b, d] = await Promise.all([define(A, 'p_a'), define(A, 'p_b'), define(A, 'p_c')]);
    const c = await person(A);
    const plan = { ...PLANS.plan1, tags_per_contact: 2, contact_tag_definitions: 3 };
    await add(A, c.id, a.id, { plan });
    await add(A, c.id, b.id, { plan });
    expect(await refusal(add(A, c.id, (d as { id: string }).id, { plan }))).toBe(
      'plan_limit_reached:tags_per_contact:plan_limit_reached',
    );
    expect(
      await refusal(run(A, (tx) => createTagDefinition(tagCtx(tx, { plan }), { code: 'p_d', label: 'd' }))),
    ).toBe('plan_limit_reached:contact_tag_definitions:plan_limit_reached');
  });
});

describe('a merge moves the tags; an erasure removes them (PADR-086 point 6)', () => {
  it('a merge gives the survivor the union of both Contacts tags, retired ones included, and leaves the loser none', async () => {
    const A = await makeTenant(t.db, 'Tags Merge A');
    const [tA, tB, tC, tOld] = [
      await define(A, 'only_loser'),
      await define(A, 'both'),
      await define(A, 'only_survivor'),
      await define(A, 'was_retired'),
    ];
    const loser = await person(A);
    const survivor = await person(A);
    for (const d of [tA, tB, tOld]) await add(A, loser.id, d.id);
    for (const d of [tB, tC]) await add(A, survivor.id, d.id);
    await run(A, (tx) => updateTagDefinition(tagCtx(tx), tOld.id, { retired: true }));
    const bothSurvivorBefore = await run(A, async (tx) =>
      (await tagsOfContact(tx, survivor.id)).find((x) => x.code === 'both'),
    );
    const p = await run(A, (tx) =>
      proposeMerge(contactCtx(tx), { loserId: loser.id, survivorId: survivor.id }),
    );
    const done = await run(A, (tx) => confirmMerge(contactCtx(tx), p.id));
    expect(done.moved?.tags).toBe(2); // only_loser and was_retired are new to the survivor; "both" is not counted
    expect(await carried(A, survivor.id)).toEqual(['both', 'only_loser', 'only_survivor', 'was_retired']);
    expect(await carried(A, loser.id)).toEqual([]);
    // the survivor's own row for a tag both had is untouched (its time and origin stay)
    const bothSurvivorAfter = await run(A, async (tx) =>
      (await tagsOfContact(tx, survivor.id)).find((x) => x.code === 'both'),
    );
    expect(bothSurvivorAfter).toEqual(bothSurvivorBefore);
    // the retired tag moved as a fact about the person
    expect(
      await run(
        A,
        async (tx) => (await tagsOfContact(tx, survivor.id)).find((x) => x.code === 'was_retired')?.retired,
      ),
    ).toBe(true);
    // the rows really moved: no tag row is left naming the loser
    const left = await run(A, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from contact.contact_tag where contact_id = ${loser.id}`.execute(tx.db)
        ).rows[0]?.n,
      ),
    );
    expect(left).toBe(0);
  });

  it('the move is in the merge transaction: a merge that fails afterwards leaves the loser its tags', async () => {
    const A = await makeTenant(t.db, 'Tags Merge Atomic A');
    const d = await define(A, 'atomic');
    const loser = await person(A);
    const survivor = await person(A);
    await add(A, loser.id, d.id);
    const p = await run(A, (tx) =>
      proposeMerge(contactCtx(tx), { loserId: loser.id, survivorId: survivor.id }),
    );
    const failing = async () =>
      run(A, (tx) =>
        confirmMerge(contactCtx(tx), p.id, {
          movers: [
            async () => {
              throw new Error('a later part of the merge failed');
            },
          ],
        }),
      );
    await expect(failing()).rejects.toThrow('a later part of the merge failed');
    expect(await carried(A, loser.id)).toEqual(['atomic']);
    expect(await carried(A, survivor.id)).toEqual([]);
  });

  it('moveContactTags on its own: a union, counting only what was new', async () => {
    const A = await makeTenant(t.db, 'Tags Move A');
    const [x, y] = [await define(A, 'move_x'), await define(A, 'move_y')];
    const from = await person(A);
    const to = await person(A);
    await add(A, from.id, x.id);
    await add(A, from.id, y.id);
    await add(A, to.id, y.id);
    expect(await run(A, (tx) => moveContactTags(tagCtx(tx), from.id, to.id))).toBe(1);
    expect(await carried(A, to.id)).toEqual(['move_x', 'move_y']);
    expect(await carried(A, from.id)).toEqual([]);
  });

  it("an erasure deletes the person's tag rows in its own transaction; the definitions and everyone else's tags stay", async () => {
    const A = await makeTenant(t.db, 'Tags Erase A');
    const B = await makeTenant(t.db, 'Tags Erase B');
    const d1 = await define(A, 'erase_one');
    const d2 = await define(A, 'erase_two');
    const bTag = await define(B, 'erase_one');
    const gone = await person(A, 'Erasable Personone');
    const stays = await person(A, 'Staying Persontwo');
    const bPerson = await person(B);
    for (const d of [d1, d2]) await add(A, gone.id, d.id);
    await add(A, stays.id, d1.id);
    await add(B, bPerson.id, bTag.id);
    await run(A, (tx) => eraseContact(contactCtx(tx), gone.id, { keys, grants: ERASE_GRANTS }));
    expect(await carried(A, gone.id)).toEqual([]);
    expect(await run(A, async (tx) => (await getContact(tx, gone.id))?.status)).toBe('erased');
    const rowsOf = (tn: Tenant, id: string) =>
      run(tn, async (tx) =>
        Number(
          (
            await sql<{
              n: string;
            }>`select count(*)::text n from contact.contact_tag where contact_id = ${id}`.execute(tx.db)
          ).rows[0]?.n,
        ),
      );
    expect(await rowsOf(A, gone.id)).toBe(0);
    expect(await carried(A, stays.id)).toEqual(['erase_one']); // another person's tag is not touched
    expect(await carried(B, bPerson.id)).toEqual(['erase_one']); // another tenant's is not touched
    expect((await run(A, (tx) => listTagDefinitions(tx))).map((d) => d.code)).toEqual([
      'erase_one',
      'erase_two',
    ]);
  });

  it('deleteContactTags deletes nothing for an empty list and only the named Contacts otherwise', async () => {
    const A = await makeTenant(t.db, 'Tags Delete A');
    const d = await define(A, 'delete_me');
    const [one, two] = [await person(A), await person(A)];
    await add(A, one.id, d.id);
    await add(A, two.id, d.id);
    await run(A, (tx) => deleteContactTags(tx, []));
    expect(await carried(A, one.id)).toEqual(['delete_me']);
    await run(A, (tx) => deleteContactTags(tx, [one.id]));
    expect(await carried(A, one.id)).toEqual([]);
    expect(await carried(A, two.id)).toEqual(['delete_me']);
  });
});

describe('the Contact list filters by tag and without tag (PADR-086 point 8)', () => {
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
  const list = (tn: Tenant, q: { tag?: string; withoutTag?: string; limit?: number; after?: string }) =>
    run(tn, (tx) => listContacts(tx, { limit: q.limit ?? 100, locations: 'all', ...q }));

  it('"has tag" returns exactly the carriers, "without tag" exactly the others, and the two together combine', async () => {
    const A = await makeTenant(t.db, 'Tags Filter A');
    const x = await define(A, 'filter_x');
    const y = await define(A, 'filter_y');
    const [c1, c2, c3, c4] = [await person(A), await person(A), await person(A), await person(A)];
    await add(A, c1.id, x.id);
    await add(A, c2.id, x.id);
    await add(A, c2.id, y.id);
    await add(A, c3.id, y.id);
    expect(ids(await list(A, { tag: x.id }))).toEqual(ids([c1, c2]));
    expect(ids(await list(A, { withoutTag: x.id }))).toEqual(ids([c3, c4]));
    expect(ids(await list(A, { tag: x.id, withoutTag: y.id }))).toEqual(ids([c1]));
    expect(ids(await list(A, { tag: y.id }))).toEqual(ids([c2, c3]));
    expect(ids(await list(A, {}))).toEqual(ids([c1, c2, c3, c4])); // no filter, everyone
    // the same tag in both slots is an empty set, not an error
    expect(await list(A, { tag: x.id, withoutTag: x.id })).toEqual([]);
    // taking the tag off changes the list at once
    await remove(A, c2.id, x.id);
    expect(ids(await list(A, { tag: x.id }))).toEqual(ids([c1]));
  });

  it('a retired tag still filters (those who carry it are still found), and a merged-away or erased Contact is never listed', async () => {
    const A = await makeTenant(t.db, 'Tags Filter Retired A');
    const d = await define(A, 'filter_old');
    const [live, gone, erased] = [await person(A), await person(A), await person(A)];
    for (const c of [live, gone, erased]) await add(A, c.id, d.id);
    await run(A, (tx) => updateTagDefinition(tagCtx(tx), d.id, { retired: true }));
    const p = await run(A, (tx) => proposeMerge(contactCtx(tx), { loserId: gone.id, survivorId: live.id }));
    await run(A, (tx) => confirmMerge(contactCtx(tx), p.id));
    await run(A, (tx) => eraseContact(contactCtx(tx), erased.id, { keys, grants: ERASE_GRANTS }));
    expect(ids(await list(A, { tag: d.id }))).toEqual(ids([live]));
  });

  it('pages are full: the tag test is in the same statement as the page, so a page is never thinned out afterwards', async () => {
    const A = await makeTenant(t.db, 'Tags Filter Pages A');
    const d = await define(A, 'paged');
    const all = [];
    for (let i = 0; i < 9; i++) all.push(await person(A));
    const tagged = all.filter((_, i) => i % 3 === 0); // 0, 3, 6 are tagged; 6 of the 9 are not
    for (const c of tagged) await add(A, c.id, d.id);
    const p1 = await list(A, { tag: d.id, limit: 2 });
    expect(p1.map((r) => r.id)).toEqual(tagged.slice(0, 2).map((c) => c.id)); // two tagged people, though 5 others sit between
    const p2 = await list(A, { tag: d.id, limit: 2, after: (p1[1] as { id: string }).id });
    expect(p2.map((r) => r.id)).toEqual(tagged.slice(2).map((c) => c.id));
    const without = await list(A, { withoutTag: d.id, limit: 4 });
    expect(without).toHaveLength(4);
    expect(without.every((r) => !tagged.some((c) => c.id === r.id))).toBe(true);
  });

  it("respects the caller's Location reach: a tag never widens it", async () => {
    const A = await makeTenant(t.db, 'Tags Filter Reach A');
    const d = await define(A, 'reach');
    const c = await person(A);
    await add(A, c.id, d.id);
    expect(ids(await run(A, (tx) => listContacts(tx, { limit: 50, locations: 'all', tag: d.id })))).toEqual([
      c.id,
    ]);
    expect(await run(A, (tx) => listContacts(tx, { limit: 50, locations: [uuidv7()], tag: d.id }))).toEqual(
      [],
    );
    expect(await run(A, (tx) => listContacts(tx, { limit: 50, locations: [], tag: d.id }))).toEqual([]);
  });
});

describe('isolation: tenant A tag is invisible and unusable in tenant B, which still sees its own', () => {
  it("answers like an unknown tag in every read and write, while B's own tag works the same way", async () => {
    const A = await makeTenant(t.db, 'Tags Iso A');
    const B = await makeTenant(t.db, 'Tags Iso B');
    const aTag = await define(A, 'shared_code', SECRET_LABEL);
    const bTag = await define(B, 'shared_code', 'Own B label');
    const aPerson = await person(A);
    const bPerson = await person(B);
    await add(A, aPerson.id, aTag.id);
    await add(B, bPerson.id, bTag.id);

    // definitions: B's list holds only B's tag; A's id reads as nothing
    expect((await run(B, (tx) => listTagDefinitions(tx, { includeRetired: true }))).map((d) => d.id)).toEqual(
      [bTag.id],
    );
    expect(await run(B, (tx) => getTagDefinition(tx, aTag.id))).toBeUndefined();
    expect(await run(B, (tx) => getTagDefinition(tx, bTag.id))).toEqual(bTag);
    expect(await refusal(run(B, (tx) => updateTagDefinition(tagCtx(tx), aTag.id, { label: 'hijack' })))).toBe(
      'not_found',
    );
    expect((await run(A, (tx) => getTagDefinition(tx, aTag.id)))?.label).toBe(SECRET_LABEL); // untouched

    // writes: A's tag id cannot be put on, or taken off, B's Contact; the answer is the unknown-tag answer
    const unknown = await refusal(add(B, bPerson.id, uuidv7()));
    expect(unknown).toBe('not_found');
    expect(await refusal(add(B, bPerson.id, aTag.id))).toBe(unknown);
    expect(await refusal(remove(B, bPerson.id, aTag.id))).toBe(unknown);
    // B's own Contact and tag, same call, works
    expect(await carried(B, bPerson.id)).toEqual(['shared_code']);
    expect((await remove(B, bPerson.id, bTag.id)).changed).toBe(true);
    expect((await add(B, bPerson.id, bTag.id)).changed).toBe(true);

    // A's Contact cannot be reached from B at all
    expect(await refusal(add(B, aPerson.id, bTag.id))).toBe('not_found');
    expect(await run(B, (tx) => contactHasTag(tx, aPerson.id, aTag.id))).toBe(false);
    expect(await run(B, async (tx) => (await tagsOfContact(tx, aPerson.id)).length)).toBe(0);
    expect(await carried(A, aPerson.id)).toEqual(['shared_code']); // A is untouched

    // the list filter: A's tag id in B matches nobody and, as "without", excludes nobody
    const inB = (q: { tag?: string; withoutTag?: string }) =>
      run(B, (tx) => listContacts(tx, { limit: 50, locations: 'all', ...q }));
    expect(await inB({ tag: aTag.id })).toEqual([]);
    expect(ids2(await inB({ withoutTag: aTag.id }))).toEqual([bPerson.id]);
    expect(ids2(await inB({ tag: bTag.id }))).toEqual([bPerson.id]); // B does see its own
  });

  it('the tables themselves hide the other tenant, and a row cannot point across tenants', async () => {
    const A = await makeTenant(t.db, 'Tags Rows A');
    const B = await makeTenant(t.db, 'Tags Rows B');
    const aTag = await define(A, 'rows_a');
    const bTag = await define(B, 'rows_b');
    const aPerson = await person(A);
    const bPerson = await person(B);
    await add(A, aPerson.id, aTag.id);
    await add(B, bPerson.id, bTag.id);
    const seen = (tn: Tenant) =>
      run(tn, async (tx) => ({
        defs: (
          await sql<{ code: string }>`select code from contact.tag_definition order by code`.execute(tx.db)
        ).rows.map((r) => r.code),
        tags: (await sql<{ tag_id: string }>`select tag_id from contact.contact_tag`.execute(tx.db)).rows.map(
          (r) => r.tag_id,
        ),
      }));
    expect(await seen(A)).toEqual({ defs: ['rows_a'], tags: [aTag.id] });
    expect(await seen(B)).toEqual({ defs: ['rows_b'], tags: [bTag.id] });
    // B writes a row naming A's tag id and A's Contact: refused (the tenant is part of both foreign keys)
    expect(
      await pgCode(
        run(B, (tx) =>
          sql`insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
              values (${bPerson.id}, ${aTag.id}, ${clock.now()}, 'user')`.execute(tx.db),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgCode(
        run(B, (tx) =>
          sql`insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
              values (${aPerson.id}, ${bTag.id}, ${clock.now()}, 'user')`.execute(tx.db),
        ),
      ),
    ).toBe('23503');
    // and B cannot delete A's rows: RLS makes them not exist there
    const gone = await run(B, async (tx) =>
      Number(
        (await sql`delete from contact.contact_tag where tag_id = ${aTag.id}`.execute(tx.db))
          .numAffectedRows ?? 0,
      ),
    );
    expect(gone).toBe(0);
    expect(await carried(A, aPerson.id)).toEqual(['rows_a']);
  });
});
const ids2 = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
