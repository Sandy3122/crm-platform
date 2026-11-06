// Relationships (M1-06, PADR-028, 040): guardian_of, authorized_representative_of, spouse_of. Verification,
// revocation, validity, age of majority from each country pack, scope limits through the one field catalogue,
// tenant isolation. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessIncludes,
  ageOn,
  type ContactCtx,
  type CreateRelationshipInput,
  createContact,
  createRelationship,
  getRelationship,
  readWardContact,
  relationshipAccess,
  revokeRelationship,
  verifyRelationship,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let AE: Awaited<ReturnType<typeof makeTenant>>;
let IN: Awaited<ReturnType<typeof makeTenant>>;
let OTHER: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-04T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const staffId = uuidv7();

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
type T = Awaited<ReturnType<typeof makeTenant>>;
const run = <R>(tenant: T, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string, dateOfBirth?: string, withLocation = true) =>
  run(tenant, (c) =>
    createContact(c, {
      name,
      ...(dateOfBirth ? { dateOfBirth } : {}),
      ...(withLocation ? { locationId: tenant.locationIds[0] as string } : {}),
    }),
  );
const guardian = (
  from: string,
  to: string,
  over: Partial<CreateRelationshipInput> = {},
): CreateRelationshipInput => ({
  fromContactId: from,
  toContactId: to,
  type: 'guardian_of',
  scope: ['appointments', 'contact_details'],
  authorizationSource: 'birth_certificate_sighted',
  ...over,
});
const access = (tenant: T, rep: string, ward: string) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    relationshipAccess(tx, clock, { representativeContactId: rep, wardContactId: ward }),
  );

beforeAll(async () => {
  t = await createTestDb();
  AE = await makeTenant(t.db, 'Rel UAE', 'AE');
  IN = await makeTenant(t.db, 'Rel India', 'IN');
  OTHER = await makeTenant(t.db, 'Rel Other', 'AE');
});
afterAll(async () => {
  await t.dispose();
});

describe('age helpers', () => {
  it('counts whole years on the calendar day', () => {
    expect(ageOn('2005-11-10', '2026-11-09')).toBe(20);
    expect(ageOn('2005-11-10', '2026-11-10')).toBe(21);
    expect(ageOn('2008-02-29', '2026-02-28')).toBe(17);
  });
});

describe('guardian_of', () => {
  it('opens nothing until staff verify, then opens its scope, and stops at the next request after revocation', async () => {
    const mum = await person(AE, 'Mother A');
    const kid = await person(AE, 'Child A', '2018-05-01');
    const rel = await run(AE, (c) => createRelationship(c, guardian(mum.id, kid.id)));
    expect(rel.verifiedAt).toBeNull();
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'not_verified' });
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    expect(await access(AE, mum.id, kid.id)).toEqual({
      allowed: true,
      scope: ['appointments', 'contact_details'],
    });
    // the other direction and an unrelated Contact get nothing
    expect((await access(AE, kid.id, mum.id)).allowed).toBe(false);
    const stranger = await person(AE, 'Stranger');
    expect(await access(AE, stranger.id, kid.id)).toMatchObject({
      allowed: false,
      reason: 'no_relationship',
    });
    await run(AE, (c) => revokeRelationship(c, rel.id, { reason: 'custody_ended', revokedBy: staffId }));
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'revoked' });
  });

  it('the age of majority differs by country pack: a 19-year-old is a ward in the UAE (21) and an adult in India (18)', async () => {
    const mumAE = await person(AE, 'Mother UAE');
    const wardAE = await person(AE, 'Nineteen UAE', '2007-06-01');
    await expect(run(AE, (c) => createRelationship(c, guardian(mumAE.id, wardAE.id)))).resolves.toBeTruthy();
    const mumIN = await person(IN, 'Mother India');
    const wardIN = await person(IN, 'Nineteen India', '2007-06-01');
    await expect(run(IN, (c) => createRelationship(c, guardian(mumIN.id, wardIN.id)))).rejects.toMatchObject({
      extra: { errors: [{ field: 'to_contact_id', code: 'ward_is_adult' }] },
    });
  });

  it('a Contact who turns of age loses guardian access by rule, on the birthday (Location time zone)', async () => {
    const mum = await person(AE, 'Mother Birthday');
    const kid = await person(AE, 'Turns 21', '2005-11-10');
    const rel = await run(AE, (c) => createRelationship(c, guardian(mum.id, kid.id)));
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    expect((await access(AE, mum.id, kid.id)).allowed).toBe(true);
    clock.advance(6 * 24 * 3600_000); // 2026-11-10 08:00 UTC = 12:00 in Dubai: the 21st birthday
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'ward_is_adult' });
  });

  it('fails closed: a ward with no date of birth or no Location cannot get a guardian', async () => {
    const mum = await person(AE, 'Mother Unknown');
    const noDob = await person(AE, 'No DOB');
    const noLocation = await person(AE, 'No Location', '2019-01-01', false);
    for (const ward of [noDob, noLocation]) {
      await expect(run(AE, (c) => createRelationship(c, guardian(mum.id, ward.id)))).rejects.toMatchObject({
        extra: { errors: [{ code: 'ward_age_unknown' }] },
      });
    }
  });

  it('a date of birth removed later stops guardian access (age unknown)', async () => {
    const mum = await person(AE, 'Mother Removed');
    const kid = await person(AE, 'DOB removed', '2019-01-01');
    const rel = await run(AE, (c) => createRelationship(c, guardian(mum.id, kid.id)));
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    await t.db.withTenant(AE.tenantId, (tx) =>
      tx.db.updateTable('contact.contact').set({ date_of_birth: null }).where('id', '=', kid.id).execute(),
    );
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'age_unknown' });
  });
});

describe('authorized_representative_of, scope and validity', () => {
  it('a limited representative cannot read health fields; a health scope can, through the one field catalogue', async () => {
    const perms = platformPermissions();
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    const def = await t.db.withTenant(AE.tenantId, (tx) =>
      createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'rep_health_note',
        label: 'Health note',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      }),
    );
    const open = await t.db.withTenant(AE.tenantId, (tx) =>
      createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'rep_open_note',
        label: 'Open note',
        type: 'text',
        permission: 'contacts.view' in {} ? 'contacts.view' : 'locations.view',
      }),
    );
    const rep = await person(AE, 'Representative');
    const ward = await person(AE, 'Represented', '1950-01-01');
    const limited = await run(AE, (c) =>
      createRelationship(c, {
        ...guardian(rep.id, ward.id),
        type: 'authorized_representative_of',
        scope: ['appointments'],
        authorizationSource: 'signed_form',
        authorizationRef: 'doc_77',
      }),
    );
    await run(AE, (c) => verifyRelationship(c, limited.id, staffId));
    await t.db.withTenant(AE.tenantId, (tx) =>
      tx.db
        .updateTable('contact.contact')
        .set({
          custom_values: JSON.stringify({
            [def.id]: 'synthetic health',
            [open.id]: 'synthetic open',
          }) as never,
        })
        .where('id', '=', ward.id)
        .execute(),
    );
    const read = async () => {
      const r = await t.db.withTenant(AE.tenantId, async (tx) =>
        readWardContact(tx, clock, {
          representativeContactId: rep.id,
          wardContactId: ward.id,
          catalogue: await catalogueFor(tx, perms, 'contact'),
        }),
      );
      return {
        health: r.contact?.customValues[def.id] !== undefined,
        open: r.contact?.customValues[open.id] !== undefined,
        details: r.contact !== undefined && r.contact.dateOfBirth !== null,
        appointments: accessIncludes(r.access, 'appointments'),
      };
    };
    expect(await read()).toEqual({ health: false, open: false, details: false, appointments: true });
    // one live relationship per type: widening the scope means revoking and creating a new one
    await run(AE, (c) => revokeRelationship(c, limited.id, { reason: 'scope_changed' }));
    expect((await read()).appointments).toBe(false);
    const details = await run(AE, (c) =>
      createRelationship(c, {
        ...guardian(rep.id, ward.id),
        type: 'authorized_representative_of',
        scope: ['appointments', 'contact_details'],
        authorizationSource: 'signed_form',
      }),
    );
    await run(AE, (c) => verifyRelationship(c, details.id, staffId));
    expect(await read()).toEqual({ health: false, open: false, details: true, appointments: true });
    await run(AE, (c) => revokeRelationship(c, details.id, { reason: 'scope_changed' }));
    const withHealth = await run(AE, (c) =>
      createRelationship(c, {
        ...guardian(rep.id, ward.id),
        type: 'authorized_representative_of',
        scope: ['appointments', 'health'],
        authorizationSource: 'signed_form',
        authorizationRef: 'doc_78',
      }),
    );
    await run(AE, (c) => verifyRelationship(c, withHealth.id, staffId));
    expect(await read()).toMatchObject({ health: true, details: false });
    await run(AE, (c) => revokeRelationship(c, withHealth.id, { reason: 'withdrawn' }));
    expect((await read()).health).toBe(false);
  });

  it('honours the validity window', async () => {
    const rep = await person(AE, 'Window rep');
    const ward = await person(AE, 'Window ward', '1940-01-01');
    const now = clock.now().getTime();
    const rel = await run(AE, (c) =>
      createRelationship(c, {
        ...guardian(rep.id, ward.id),
        type: 'authorized_representative_of',
        authorizationSource: 'signed_form',
        validFrom: new Date(now + 3600_000),
        validUntil: new Date(now + 7200_000),
      }),
    );
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    expect(await access(AE, rep.id, ward.id)).toMatchObject({ allowed: false, reason: 'not_yet_valid' });
    clock.advance(5400_000);
    expect((await access(AE, rep.id, ward.id)).allowed).toBe(true);
    clock.advance(3600_000);
    expect(await access(AE, rep.id, ward.id)).toMatchObject({ allowed: false, reason: 'expired' });
  });

  it('spouse_of opens nothing and takes no scope; an access type needs a scope and an authorization source', async () => {
    const a = await person(AE, 'Spouse A');
    const b = await person(AE, 'Spouse B');
    const sp = await run(AE, (c) =>
      createRelationship(c, { fromContactId: a.id, toContactId: b.id, type: 'spouse_of' }),
    );
    expect(sp.scope).toEqual([]);
    expect((await access(AE, a.id, b.id)).allowed).toBe(false);
    await expect(
      run(AE, (c) =>
        createRelationship(c, {
          fromContactId: a.id,
          toContactId: b.id,
          type: 'spouse_of',
          scope: ['health'],
        }),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ field: 'scope', code: 'not_allowed' }] } });
    await expect(
      run(AE, (c) =>
        createRelationship(c, {
          fromContactId: a.id,
          toContactId: b.id,
          type: 'authorized_representative_of',
          authorizationSource: 'x1',
        }),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ field: 'scope', code: 'required' }] } });
    await expect(
      run(AE, (c) =>
        createRelationship(c, {
          fromContactId: a.id,
          toContactId: b.id,
          type: 'authorized_representative_of',
          scope: ['health'],
        }),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ field: 'authorization_source' }] } });
    await expect(
      run(AE, (c) =>
        createRelationship(c, {
          fromContactId: a.id,
          toContactId: b.id,
          type: 'authorized_representative_of',
          scope: ['everything' as never],
          authorizationSource: 'x1',
        }),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ field: 'scope', code: 'invalid' }] } });
  });

  it('refuses a second live relationship of the same type, allows a new one after revocation, and keeps history', async () => {
    const rep = await person(AE, 'Dup rep');
    const ward = await person(AE, 'Dup ward', '1950-01-01');
    const input = {
      ...guardian(rep.id, ward.id),
      type: 'authorized_representative_of' as const,
      authorizationSource: 'signed_form',
    };
    const first = await run(AE, (c) => createRelationship(c, input));
    await expect(run(AE, (c) => createRelationship(c, input))).rejects.toMatchObject({
      extra: { errors: [{ field: 'type', code: 'already_exists' }] },
    });
    await run(AE, (c) => revokeRelationship(c, first.id, { reason: 'replaced' }));
    const again = await run(AE, (c) => createRelationship(c, input));
    expect(again.id).not.toBe(first.id);
    expect(
      (await t.db.withTenant(AE.tenantId, (tx) => getRelationship(tx, first.id)))?.revokedAt,
    ).not.toBeNull();
    // a revoked relationship cannot be verified
    await expect(run(AE, (c) => verifyRelationship(c, first.id, staffId))).rejects.toMatchObject({
      extra: { errors: [{ code: 'revoked' }] },
    });
  });

  it('each write adds a feed entry and an audit row with ids and codes only', async () => {
    const rep = await person(AE, 'Log rep');
    const ward = await person(AE, 'Log ward', '2019-01-01');
    const rel = await run(AE, async (c) => {
      const r = await createRelationship(c, guardian(rep.id, ward.id, { authorizationRef: 'doc_log' }));
      await verifyRelationship(c, r.id, staffId);
      await revokeRelationship(c, r.id, { reason: 'test_done' });
      return r;
    });
    const feed = await t.db.withTenant(AE.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'op', 'entity_version'])
        .where('entity_id', '=', rel.id)
        .orderBy('entity_version')
        .execute(),
    );
    expect(feed.map((f) => [f.entity_type, f.op, Number(f.entity_version)])).toEqual([
      ['relationship', 'created', 1],
      ['relationship', 'updated', 2],
      ['relationship', 'updated', 3],
    ]);
    const audit = await t.db.withTenant(AE.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', rel.id)
        .orderBy('id')
        .execute(),
    );
    expect(audit.map((a) => a.action)).toEqual([
      'relationship.created',
      'relationship.verified',
      'relationship.revoked',
    ]);
    expect(JSON.stringify([feed, audit])).not.toMatch(/Log rep|Log ward/);
  });
});

describe('review findings', () => {
  it('readWardContact is tied to one ward: it takes the ward id, shows the name only with allowed access, and nothing for others', async () => {
    const perms = platformPermissions();
    const rep = await person(AE, 'Ward rep');
    const ward = await person(AE, 'Ward one', '2019-03-03');
    const other = await person(AE, 'Not the ward', '2019-04-04');
    const rel = await run(AE, (c) => createRelationship(c, guardian(rep.id, ward.id)));
    const cat = await t.db.withTenant(AE.tenantId, (tx) => catalogueFor(tx, perms, 'contact'));
    const read = (wardId: string) =>
      t.db.withTenant(AE.tenantId, (tx) =>
        readWardContact(tx, clock, {
          representativeContactId: rep.id,
          wardContactId: wardId,
          catalogue: cat,
        }),
      );
    expect((await read(ward.id)).contact).toBeUndefined(); // not verified yet
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    const ok = await read(ward.id);
    expect(ok.contact?.name).toBe('Ward one');
    expect(ok.contact?.dateOfBirth).toBe('2019-03-03'); // contact_details scope
    expect((await read(other.id)).contact).toBeUndefined();
    expect((await read(other.id)).access).toMatchObject({ allowed: false, reason: 'no_relationship' });
  });

  it('an age of majority that is missing or not a number means unknown, never no limit', async () => {
    const mum = await person(AE, 'Bad setting mum');
    const kid = await person(AE, 'Bad setting kid', '2019-01-01');
    const rel = await run(AE, (c) => createRelationship(c, guardian(mum.id, kid.id)));
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    expect((await access(AE, mum.id, kid.id)).allowed).toBe(true);
    const pg = await t.raw('postgres');
    await pg.query(
      "update platform.location_locale set settings = settings - 'ageOfMajority' where tenant_id = $1",
      [AE.tenantId],
    );
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'age_unknown' });
    await pg.query(
      "update platform.location_locale set settings = jsonb_set(settings, '{ageOfMajority}', '\"abc\"') where tenant_id = $1",
      [AE.tenantId],
    );
    expect(await access(AE, mum.id, kid.id)).toMatchObject({ allowed: false, reason: 'age_unknown' });
    await pg.query(
      "update platform.location_locale set settings = jsonb_set(settings, '{ageOfMajority}', '21') where tenant_id = $1",
      [AE.tenantId],
    );
    expect((await access(AE, mum.id, kid.id)).allowed).toBe(true);
  });

  it('the database refuses to undo a revocation, rewrite a verification or move the validity end later', async () => {
    const rep = await person(AE, 'Trigger rep');
    const ward = await person(AE, 'Trigger ward', '1940-01-01');
    const rel = await run(AE, (c) =>
      createRelationship(c, {
        ...guardian(rep.id, ward.id),
        type: 'authorized_representative_of',
        authorizationSource: 'signed_form',
        validUntil: new Date(clock.now().getTime() + 86_400_000),
      }),
    );
    await run(AE, (c) => verifyRelationship(c, rel.id, staffId));
    const update = (set: Record<string, unknown>) =>
      t.db.withTenant(AE.tenantId, (tx) =>
        tx.db
          .updateTable('contact.relationship')
          .set(set as never)
          .where('id', '=', rel.id)
          .execute(),
      );
    await expect(update({ verified_by: uuidv7() })).rejects.toThrow(/never rewritten/);
    await expect(update({ valid_until: new Date(clock.now().getTime() + 99 * 86_400_000) })).rejects.toThrow(
      /never moves later/,
    );
    await expect(update({ valid_until: null })).rejects.toThrow(/never moves later/);
    await expect(update({ valid_until: new Date(clock.now().getTime() + 3600_000) })).resolves.toBeDefined(); // shorter is fine
    await run(AE, (c) => revokeRelationship(c, rel.id, { reason: 'done' }));
    await expect(update({ revoked_at: null, revoke_reason: null })).rejects.toThrow(/stays revoked/);
  });

  it('the verifier is the person acting and not the person who recorded the relationship', async () => {
    const rep = await person(AE, 'Eyes rep');
    const ward = await person(AE, 'Eyes ward', '2019-01-01');
    const author = uuidv7();
    const rel = await run(AE, (c) => createRelationship(c, guardian(rep.id, ward.id, { createdBy: author })));
    await expect(run(AE, (c) => verifyRelationship(c, rel.id, author))).rejects.toMatchObject({
      extra: { errors: [{ code: 'same_person' }] },
    });
    const someoneElse = uuidv7();
    await expect(
      t.db.withTenant(AE.tenantId, (tx) =>
        verifyRelationship(
          { ...ctx(tx), actor: { actorType: 'membership', actorId: author, correlationId: uuidv7() } },
          rel.id,
          someoneElse,
        ),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ code: 'not_the_actor' }] } });
    await expect(run(AE, (c) => verifyRelationship(c, rel.id, someoneElse))).resolves.toMatchObject({
      verifiedAt: expect.any(Date),
    });
  });

  it('an access type with an empty scope is refused by the database too', async () => {
    const a = await person(AE, 'Empty scope a');
    const b = await person(AE, 'Empty scope b', '2019-01-01');
    await expect(
      t.db.withTenant(AE.tenantId, (tx) =>
        tx.db
          .insertInto('contact.relationship')
          .values({
            from_contact_id: a.id,
            to_contact_id: b.id,
            type: 'guardian_of',
            authorization_source: 'x1',
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('tenant isolation', () => {
  it('relationships between Contacts of two tenants cannot be created, and another tenant answers like unknown', async () => {
    const mine = await person(AE, 'Iso mum');
    const kid = await person(AE, 'Iso kid', '2019-01-01');
    const theirs = await person(OTHER, 'Other kid', '2019-01-01');
    const rel = await run(AE, (c) => createRelationship(c, guardian(mine.id, kid.id)));
    // tenant OTHER sees nothing of tenant AE's Contacts: the Contact ids are unknown to it
    await expect(
      run(OTHER, (c) => createRelationship(c, guardian(mine.id, theirs.id))),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(run(OTHER, (c) => createRelationship(c, guardian(theirs.id, kid.id)))).rejects.toMatchObject(
      { code: 'not_found' },
    );
    expect(await t.db.withTenant(OTHER.tenantId, (tx) => getRelationship(tx, rel.id))).toBeUndefined();
    await expect(run(OTHER, (c) => verifyRelationship(c, rel.id, staffId))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      run(OTHER, (c) => revokeRelationship(c, rel.id, { reason: 'hijack' })),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await t.db.withTenant(OTHER.tenantId, (tx) =>
        relationshipAccess(tx, clock, { representativeContactId: mine.id, wardContactId: kid.id }),
      ),
    ).toMatchObject({ allowed: false, reason: 'no_relationship' });
    // and the database refuses a row that points across tenants
    await expect(
      t.db.withTenant(OTHER.tenantId, (tx) =>
        tx.db
          .insertInto('contact.relationship')
          .values({
            from_contact_id: mine.id,
            to_contact_id: theirs.id,
            type: 'spouse_of',
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('the table has FORCE row level security and the standard policy; the app role cannot delete or rewrite the record', async () => {
    const pg = await t.raw('postgres');
    const res = await pg.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(pg_get_expr(p.polqual, p.polrelid)) from pg_policy p where p.polrelid = c.oid) as policies
         from pg_class c where c.oid = 'contact.relationship'::regclass`,
    );
    expect(res.rows[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: ['(tenant_id = platform.current_tenant_id())'],
    });
    const app = await t.raw('crm_app');
    await expect(app.query('delete from contact.relationship')).rejects.toThrow(/permission denied/);
    await expect(app.query("update contact.relationship set type = 'spouse_of'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(app.query("update contact.relationship set scope = '{health}'")).rejects.toThrow(
      /permission denied/,
    );
  });
});
