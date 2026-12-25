// Contact module (M1-04, PADR-014, 028, 035): contact points in E.164 and each pack's format, shared contact
// points, append-only consent, feed and audit on every write, tenant isolation. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  type ContactCtx,
  canSendMarketing,
  createContact,
  effectiveConsent,
  findContactsByPoint,
  getContact,
  listContactPoints,
  readContact,
  recordConsent,
  removeContactPoint,
  updateContact,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind, readFeed, sequence } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let IN: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-04T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const inA = <T>(fn: (c: ContactCtx) => Promise<T>) => t.db.withTenant(A.tenantId, (tx) => fn(ctx(tx)));
const inB = <T>(fn: (c: ContactCtx) => Promise<T>) => t.db.withTenant(B.tenantId, (tx) => fn(ctx(tx)));
const inIN = <T>(fn: (c: ContactCtx) => Promise<T>) => t.db.withTenant(IN.tenantId, (tx) => fn(ctx(tx)));

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Contact A');
  B = await makeTenant(t.db, 'Contact B');
  IN = await makeTenant(t.db, 'Contact India', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('contacts', () => {
  it('creates and updates a Contact with versions, feed entries and audit rows', async () => {
    const { id, version } = await inA(async (c) => {
      const x = await createContact(c, {
        name: ' Asha Rao ',
        locationId: A.locationIds[0],
        preferredLanguage: 'ar',
      });
      await updateContact(c, x.id, { name: 'Asha R. Rao' });
      return x;
    });
    const after = await t.db.withTenant(A.tenantId, (tx) => getContact(tx, id));
    expect(version).toBe(1);
    expect(after).toMatchObject({ name: 'Asha R. Rao', version: 2, status: 'active' });
    // feed: IDs and versions only; audit: codes and ids only
    const feed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .selectAll()
        .where('entity_id', '=', id)
        .orderBy('entity_version')
        .execute(),
    );
    expect(feed.map((f) => [f.entity_type, f.op, Number(f.entity_version)])).toEqual([
      ['contact', 'created', 1],
      ['contact', 'updated', 2],
    ]);
    expect(JSON.stringify(feed)).not.toContain('Asha');
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').select(['action', 'data']).where('entity_id', '=', id).execute(),
    );
    expect(rows.map((r) => r.action).sort()).toEqual(['contact.created', 'contact.updated']);
    expect(JSON.stringify(rows)).not.toContain('Asha');
  });

  it('refuses a stale version, bad dates, and a Location from another tenant (same answer as unknown)', async () => {
    const c1 = await inA((c) => createContact(c, { name: 'Version Test' }));
    await expect(
      inA((c) => updateContact(c, c1.id, { name: 'x', expectedVersion: 9 })),
    ).rejects.toMatchObject({ message: 'stale_version', current: 1 });
    await expect(
      inA((c) => createContact(c, { name: 'x', dateOfBirth: '2020-02-31' })),
    ).rejects.toBeInstanceOf(ProblemError);
    const other = await inA((c) =>
      createContact(c, { name: 'x', locationId: B.locationIds[0] }).catch((e) => e),
    );
    const unknown = await inA((c) => createContact(c, { name: 'x', locationId: uuidv7() }).catch((e) => e));
    expect(other.extra).toEqual(unknown.extra);
  });

  it('stores custom values through the field definitions (M1-03) and keeps the index', async () => {
    const perms = platformPermissions();
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        perms,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'contact',
          key: 'member_no',
          label: 'Member number',
          type: 'text',
          permission: 'locations.view',
          filterable: true,
          unique: true,
        },
      ),
    );
    const grants = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);
    const make = (no: string) =>
      t.db.withTenant(A.tenantId, async (tx) =>
        createContact(ctx(tx), {
          name: 'Custom',
          custom: { changes: { [def.id]: no }, grants, catalogue: await catalogueFor(tx, perms, 'contact') },
        }),
      );
    const one = await make('C-1');
    expect(one.customValues[def.id]).toBe('C-1');
    await expect(make('C-1')).rejects.toMatchObject({ code: 'duplicate_value' });
  });
});

describe('contact points', () => {
  it('stores a UAE phone as E.164, shows it in the UAE format, and refuses an invalid number', async () => {
    const out = await inA(async (c) => {
      const x = await createContact(c, { name: 'Phone UAE', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, x.id, { kind: 'phone', value: '050 123 4567' });
      const bad = await addContactPoint(c, x.id, { kind: 'phone', value: '12345' }).catch((e) => e);
      return { p, bad };
    });
    expect(out.p.value).toBe('+971501234567');
    expect(out.p.display).toBe('050 123 4567');
    expect(out.bad).toBeInstanceOf(ProblemError);
    expect(out.bad.extra.errors[0]).toEqual({ field: 'value', code: 'invalid_phone' });
  });

  it('stores an India phone as E.164 and shows it in the India format', async () => {
    const p = await inIN(async (c) => {
      const x = await createContact(c, { name: 'Phone India', locationId: IN.locationIds[0] });
      return addContactPoint(c, x.id, { kind: 'phone', value: '98765 43210' });
    });
    expect(p.value).toBe('+919876543210');
    expect(p.display).toBe('098765 43210');
  });

  it('reads the same number typed three ways as one contact point', async () => {
    const ids = await inA(async (c) => {
      const x = await createContact(c, { name: 'Forms', locationId: A.locationIds[0] });
      const a = await addContactPoint(c, x.id, { kind: 'phone', value: '0507770001' });
      const b = await addContactPoint(c, x.id, { kind: 'phone', value: '+971 50 777 0001' });
      const d = await addContactPoint(c, x.id, { kind: 'phone', value: '00971507770001' });
      return [a.id, b.id, d.id];
    });
    expect(new Set(ids).size).toBe(1);
  });

  it('normalizes e-mail and refuses a bad one', async () => {
    const out = await inA(async (c) => {
      const x = await createContact(c, { name: 'Mail' });
      const p = await addContactPoint(c, x.id, { kind: 'email', value: '  Asha.Test@Example.COM ' });
      const bad = await addContactPoint(c, x.id, { kind: 'email', value: 'not-an-email' }).catch((e) => e);
      return { p, bad };
    });
    expect(out.p.value).toBe('asha.test@example.com');
    expect(out.bad.extra.errors[0].code).toBe('invalid_email');
  });

  it('a shared phone resolves to all its Contacts; "shared" is derived and ends when one unlinks', async () => {
    const r = await inA(async (c) => {
      const mother = await createContact(c, { name: 'Mother Shared', locationId: A.locationIds[0] });
      const son = await createContact(c, { name: 'Son Shared', locationId: A.locationIds[0] });
      const m = await addContactPoint(c, mother.id, { kind: 'phone', value: '0501110002' });
      const s = await addContactPoint(c, son.id, { kind: 'phone', value: '+971501110002' });
      const resolved = await findContactsByPoint(c.tx, {
        kind: 'phone',
        value: '050 111 0002',
        phoneCountry: 'AE',
      });
      const before = await listContactPoints(c.tx, mother.id);
      await removeContactPoint(c, son.id, s.id);
      const after = await listContactPoints(c.tx, mother.id);
      return { mother, son, m, s, resolved, before, after };
    });
    expect(r.m.id).toBe(r.s.id);
    expect(r.resolved.sort()).toEqual([r.mother.id, r.son.id].sort());
    expect(r.before[0]?.sharedInClinic).toBe(true);
    expect(r.after[0]?.sharedInClinic).toBe(false);
  });

  it('removing a point bumps the version, writes feed and audit, and refuses an unknown point', async () => {
    const x = await inA(async (c) => {
      const k = await createContact(c, { name: 'Remove' });
      const p = await addContactPoint(c, k.id, { kind: 'email', value: 'remove@example.com' });
      await removeContactPoint(c, k.id, p.id);
      await expect(removeContactPoint(c, k.id, p.id)).rejects.toMatchObject({ code: 'not_found' });
      return k;
    });
    const after = await t.db.withTenant(A.tenantId, (tx) => getContact(tx, x.id));
    expect(after?.version).toBe(3);
    const actions = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').select('action').where('entity_id', '=', x.id).execute(),
    );
    expect(actions.map((a) => a.action)).toContain('contact.contact_point_removed');
  });
});

describe('consent (the rule: per contact point, channel and purpose; the newest record decides)', () => {
  it('an opt-out on a shared phone stops marketing for EVERY Contact that shares it', async () => {
    const r = await inA(async (c) => {
      const mother = await createContact(c, { name: 'Mother Consent', locationId: A.locationIds[0] });
      const son = await createContact(c, { name: 'Son Consent', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, mother.id, { kind: 'phone', value: '0502220003' });
      await addContactPoint(c, son.id, { kind: 'phone', value: '0502220003' });
      const none = await canSendMarketing(c.tx, son.id, 'whatsapp');
      clock.advance(1000);
      await recordConsent(c, {
        contactPointId: p.id,
        contactId: mother.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
        evidenceRef: 'sub_1',
      });
      const both = [
        await canSendMarketing(c.tx, mother.id, 'whatsapp'),
        await canSendMarketing(c.tx, son.id, 'whatsapp'),
      ];
      clock.advance(1000);
      await recordConsent(c, {
        contactPointId: p.id,
        contactId: son.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      });
      const afterOptOut = [
        await canSendMarketing(c.tx, mother.id, 'whatsapp'),
        await canSendMarketing(c.tx, son.id, 'whatsapp'),
      ];
      // other channels and the transactional purpose are separate records
      const sms = await canSendMarketing(c.tx, mother.id, 'sms');
      const tx = await effectiveConsent(c.tx, p.id, 'whatsapp', 'transactional');
      return { none, both, afterOptOut, sms, tx };
    });
    expect(r.none).toMatchObject({ allowed: false, reason: 'no_consent' });
    expect(r.both.map((d) => d.allowed)).toEqual([true, true]);
    expect(r.afterOptOut.map((d) => [d.allowed, d.reason])).toEqual([
      [false, 'opted_out'],
      [false, 'opted_out'],
    ]);
    expect(r.sms.allowed).toBe(false);
    expect(r.tx).toBe('none');
  });

  it('a new opt-in is a new record; the opt-out stays in the history', async () => {
    const p = await inA(async (c) => {
      const k = await createContact(c, { name: 'History', locationId: A.locationIds[0] });
      const pt = await addContactPoint(c, k.id, { kind: 'phone', value: '0503330004' });
      for (const kind of ['opt_in', 'opt_out', 'opt_in'] as const) {
        clock.advance(1000);
        await recordConsent(c, {
          contactPointId: pt.id,
          channel: 'sms',
          purpose: 'marketing',
          kind,
          source: 'staff',
        });
      }
      return pt;
    });
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select('kind')
        .where('contact_point_id', '=', p.id)
        .orderBy('recorded_at')
        .execute(),
    );
    expect(rows.map((r) => r.kind)).toEqual(['opt_in', 'opt_out', 'opt_in']);
    expect(await t.db.withTenant(A.tenantId, (tx) => effectiveConsent(tx, p.id, 'sms', 'marketing'))).toBe(
      'opt_in',
    );
  });

  it('crm_app can neither update nor delete a consent record', async () => {
    const c = await t.raw('crm_app');
    await expect(c.query("update contact.consent set kind = 'opt_in'")).rejects.toThrow(/permission denied/);
    await expect(c.query('delete from contact.consent')).rejects.toThrow(/permission denied/);
  });

  it('refuses a channel that does not fit the point, and free text as a source or evidence', async () => {
    await inA(async (c) => {
      const k = await createContact(c, { name: 'Bad consent' });
      const e = await addContactPoint(c, k.id, { kind: 'email', value: 'badconsent@example.com' });
      await expect(
        recordConsent(c, {
          contactPointId: e.id,
          channel: 'sms',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'staff',
        }),
      ).rejects.toBeInstanceOf(ProblemError);
      await expect(
        recordConsent(c, {
          contactPointId: e.id,
          channel: 'email',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'Asha said so',
        }),
      ).rejects.toBeInstanceOf(ProblemError);
      await expect(
        recordConsent(c, {
          contactPointId: e.id,
          channel: 'email',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'staff',
          evidenceRef: 'free text here',
        }),
      ).rejects.toBeInstanceOf(ProblemError);
    });
  });

  it('a consent write adds a feed entry and an audit row with ids only', async () => {
    const { consent, point } = await inA(async (c) => {
      const k = await createContact(c, { name: 'Consent log' });
      const e = await addContactPoint(c, k.id, { kind: 'email', value: 'log@example.com' });
      return {
        consent: await recordConsent(c, {
          contactPointId: e.id,
          channel: 'email',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'form',
        }),
        point: e,
      };
    });
    const feed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'op'])
        .where('entity_id', '=', consent.id)
        .execute(),
    );
    expect(feed).toEqual([{ entity_type: 'consent', op: 'created' }]);
    const audit = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').select('action').where('entity_id', '=', consent.id).execute(),
    );
    expect(audit).toEqual([{ action: 'consent.opt_in' }]);
    expect(point.value).toBe('log@example.com');
  });
});

describe('consent: review findings', () => {
  const optIn = (
    c: ContactCtx,
    pointId: string,
    contactId: string | undefined,
    kind: 'opt_in' | 'opt_out',
  ) => {
    clock.advance(1000);
    return recordConsent(c, {
      contactPointId: pointId,
      ...(contactId ? { contactId } : {}),
      channel: 'whatsapp',
      purpose: 'marketing',
      kind,
      source: 'staff',
    });
  };

  it("one sharer's opt-in does not cancel another sharer's opt-out; only that sharer's own opt-in does", async () => {
    const r = await inA(async (c) => {
      const a = await createContact(c, { name: 'Sharer A', locationId: A.locationIds[0] });
      const b = await createContact(c, { name: 'Sharer B', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, a.id, { kind: 'phone', value: '0505550006' });
      await addContactPoint(c, b.id, { kind: 'phone', value: '0505550006' });
      await optIn(c, p.id, a.id, 'opt_out');
      await optIn(c, p.id, b.id, 'opt_in');
      const blocked = await effectiveConsent(c.tx, p.id, 'whatsapp', 'marketing');
      const decisionB = await canSendMarketing(c.tx, b.id, 'whatsapp');
      await optIn(c, p.id, a.id, 'opt_in');
      const open = await effectiveConsent(c.tx, p.id, 'whatsapp', 'marketing');
      return { blocked, decisionB, open };
    });
    expect(r.blocked).toBe('opt_out');
    expect(r.decisionB).toMatchObject({ allowed: false, reason: 'opted_out' });
    expect(r.open).toBe('opt_in');
  });

  it('a STOP reply from the number (no Contact) wins over later opt-ins by Contacts, until the number opts in again', async () => {
    const state = await inA(async (c) => {
      const a = await createContact(c, { name: 'Stop A', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, a.id, { kind: 'phone', value: '0505550007' });
      await optIn(c, p.id, a.id, 'opt_in');
      await optIn(c, p.id, undefined, 'opt_out');
      const afterStop = await effectiveConsent(c.tx, p.id, 'whatsapp', 'marketing');
      await optIn(c, p.id, undefined, 'opt_in');
      return { afterStop, after: await effectiveConsent(c.tx, p.id, 'whatsapp', 'marketing') };
    });
    expect(state).toEqual({ afterStop: 'opt_out', after: 'opt_in' });
  });

  it('on equal times an opt-out wins', async () => {
    const s = await inA(async (c) => {
      const a = await createContact(c, { name: 'Tie', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, a.id, { kind: 'phone', value: '0505550008' });
      for (const kind of ['opt_out', 'opt_in'] as const) {
        await recordConsent(c, {
          contactPointId: p.id,
          channel: 'whatsapp',
          purpose: 'marketing',
          kind,
          source: 'staff',
        });
      }
      return effectiveConsent(c.tx, p.id, 'whatsapp', 'marketing');
    });
    expect(s).toBe('opt_out');
  });

  it('a consent cannot be put on a Contact that does not use the point, nor on a bad recorded_by', async () => {
    await inA(async (c) => {
      const a = await createContact(c, { name: 'Linked', locationId: A.locationIds[0] });
      const other = await createContact(c, { name: 'Not linked' });
      const p = await addContactPoint(c, a.id, { kind: 'phone', value: '0505550009' });
      const base = {
        contactPointId: p.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'staff',
      } as const;
      await expect(recordConsent(c, { ...base, contactId: other.id })).rejects.toMatchObject({
        extra: { errors: [{ field: 'contact_id' }] },
      });
      await expect(recordConsent(c, { ...base, recordedBy: 'not a uuid' })).rejects.toMatchObject({
        extra: { errors: [{ field: 'recorded_by' }] },
      });
    });
  });

  it('a merged or erased Contact gets no marketing and cannot record consent', async () => {
    await inA(async (c) => {
      const keep = await createContact(c, { name: 'Keeper', locationId: A.locationIds[0] });
      const gone = await createContact(c, { name: 'Gone', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, gone.id, { kind: 'phone', value: '0505550010' });
      await optIn(c, p.id, gone.id, 'opt_in');
      expect((await canSendMarketing(c.tx, gone.id, 'whatsapp')).allowed).toBe(true);
      await c.tx.db
        .updateTable('contact.contact')
        .set({ status: 'merged', merged_into: keep.id })
        .where('id', '=', gone.id)
        .execute();
      expect(await canSendMarketing(c.tx, gone.id, 'whatsapp')).toMatchObject({
        allowed: false,
        reason: 'not_active',
      });
      await expect(optIn(c, p.id, gone.id, 'opt_in')).rejects.toBeInstanceOf(ProblemError);
      const erased = await createContact(c, { name: 'Erased' });
      await c.tx.db
        .updateTable('contact.contact')
        .set({ status: 'erased' })
        .where('id', '=', erased.id)
        .execute();
      expect((await canSendMarketing(c.tx, erased.id, 'whatsapp')).allowed).toBe(false);
    });
  });
});

describe('other review findings', () => {
  it('two Contacts adding the same new phone at once end up on one contact point', async () => {
    const [x, y] = (await Promise.all(
      ['Race one', 'Race two'].map((name) =>
        inA(async (c) => {
          const k = await createContact(c, { name, locationId: A.locationIds[0] });
          return addContactPoint(c, k.id, { kind: 'phone', value: '0506660011' });
        }),
      ),
    )) as [Awaited<ReturnType<typeof addContactPoint>>, Awaited<ReturnType<typeof addContactPoint>>];
    expect(x.id).toBe(y.id);
    expect(x.sharedInClinic || y.sharedInClinic).toBe(true);
  });

  it('a number written with +country needs no Location country; a local number with none is refused', async () => {
    await inA(async (c) => {
      const k = await createContact(c, { name: 'No location' });
      const p = await addContactPoint(c, k.id, { kind: 'phone', value: '+91 98765 43211' });
      expect(p.value).toBe('+919876543211');
      await expect(addContactPoint(c, k.id, { kind: 'phone', value: '0506660012' })).rejects.toMatchObject({
        extra: { errors: [{ code: 'invalid_phone' }] },
      });
    });
  });

  it('a Contact cannot be merged into itself (database check)', async () => {
    const k = await inA((c) => createContact(c, { name: 'Self' }));
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .updateTable('contact.contact')
          .set({ status: 'merged', merged_into: k.id })
          .where('id', '=', k.id)
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('readContact hides custom values the viewer may not read', async () => {
    const perms = platformPermissions();
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    const defs = await t.db.withTenant(A.tenantId, async (tx) => ({
      open: await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'note_open',
        label: 'Open',
        type: 'text',
        permission: 'locations.view',
      }),
      health: await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'note_health',
        label: 'Health',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      }),
    }));
    const clinician = new Grants([
      { permission: 'locations.view', scope: { type: 'tenant' } },
      { permission: 'health_data.view', scope: { type: 'tenant' } },
    ]);
    const staff = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);
    const id = await t.db.withTenant(A.tenantId, async (tx) => {
      const k = await createContact(ctx(tx), {
        name: 'Viewer test',
        custom: {
          changes: { [defs.open.id]: 'hello', [defs.health.id]: 'synthetic' },
          grants: clinician,
          catalogue: await catalogueFor(tx, perms, 'contact'),
        },
      });
      return k.id;
    });
    const seen = (g: Grants) =>
      t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (await readContact(tx, id, { grants: g, catalogue: await catalogueFor(tx, perms, 'contact') }))
            ?.customValues,
      );
    expect(await seen(clinician)).toEqual({ [defs.open.id]: 'hello', [defs.health.id]: 'synthetic' });
    expect(await seen(staff)).toEqual({ [defs.open.id]: 'hello' });
  });
});

describe('tenant isolation', () => {
  it("another tenant's Contact, point and consent answer like unknown ones; nothing crosses", async () => {
    const mine = await inA(async (c) => {
      const k = await createContact(c, { name: 'Iso A', locationId: A.locationIds[0] });
      const p = await addContactPoint(c, k.id, { kind: 'phone', value: '0504440005' });
      return { k, p };
    });
    expect(await t.db.withTenant(B.tenantId, (tx) => getContact(tx, mine.k.id))).toBeUndefined();
    await expect(inB((c) => updateContact(c, mine.k.id, { name: 'hijack' }))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      inB((c) => addContactPoint(c, mine.k.id, { kind: 'phone', value: '0504440005', phoneCountry: 'AE' })),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(inB((c) => removeContactPoint(c, mine.k.id, mine.p.id))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      inB((c) =>
        recordConsent(c, {
          contactPointId: mine.p.id,
          channel: 'sms',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'staff',
        }),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        findContactsByPoint(tx, { kind: 'phone', value: '0504440005', phoneCountry: 'AE' }),
      ),
    ).toEqual([]);
    // the same phone in tenant B is its own contact point
    const theirs = await inB(async (c) => {
      const k = await createContact(c, { name: 'Iso B', locationId: B.locationIds[0] });
      return addContactPoint(c, k.id, { kind: 'phone', value: '0504440005' });
    });
    expect(theirs.id).not.toBe(mine.p.id);
    expect(
      await t.db.withTenant(B.tenantId, (tx) => effectiveConsent(tx, mine.p.id, 'sms', 'marketing')),
    ).toBe('none');
  });

  it('a link or consent cannot point at another tenant (composite keys)', async () => {
    const a = await inA(async (c) => {
      const k = await createContact(c, { name: 'FK A' });
      return addContactPoint(c, k.id, { kind: 'email', value: 'fk@example.com' });
    });
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        tx.db
          .insertInto('contact.consent')
          .values({
            contact_point_id: a.id,
            channel: 'email',
            purpose: 'marketing',
            kind: 'opt_in',
            source: 'staff',
            recorded_at: clock.now(),
          })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('every contact-schema table has FORCE row level security and only the standard policy', async () => {
    const c = await t.raw('postgres');
    const res = await c.query(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(pg_get_expr(p.polqual, p.polrelid)) from pg_policy p where p.polrelid = c.oid) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'contact' and c.relkind = 'r'`,
    );
    // contact, point, link, consent, relationship, merge_request, external_ref (M3-03),
    // tag_definition and contact_tag (M6-10, PADR-086), ad_sharing (M16-11a)
    expect(res.rows).toHaveLength(10);
    for (const row of res.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
      expect(row.policies).toEqual(['(tenant_id = platform.current_tenant_id())']);
    }
  });

  it('the feed can be numbered and read for the Contact writes', async () => {
    const entries = await (async () => {
      // the sequencer numbers an entry only when no older transaction is open anywhere in the cluster (other test
      // files run at the same time), so wait for that instead of trying a fixed number of times in a row
      for (let i = 0; i < 100; i++) {
        const r = await t.db.withTenant(A.tenantId, (tx) => sequence(tx, clock));
        if (r.waiting === 0) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      return t.db.withTenant(A.tenantId, (tx) => readFeed(tx, 0n));
    })();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => ['contact', 'consent'].includes(e.entity_type))).toBe(true);
  });
});

describe('dates', () => {
  it('a date of birth comes back as the same calendar day, in any server time zone', async () => {
    const k = await inA((c) => createContact(c, { name: 'Dob round trip', dateOfBirth: '2019-03-03' }));
    expect(k.dateOfBirth).toBe('2019-03-03');
    const again = await t.db.withTenant(A.tenantId, (tx) => getContact(tx, k.id));
    expect(again?.dateOfBirth).toBe('2019-03-03');
    const jan = await inA((c) => createContact(c, { name: 'Dob new year', dateOfBirth: '2020-01-01' }));
    expect(jan.dateOfBirth).toBe('2020-01-01');
  });
});
