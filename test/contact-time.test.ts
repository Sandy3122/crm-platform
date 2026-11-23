// M4-10 (PADR-035, Build for launch): the contact-time preference on real PostgreSQL through the one send path.
//
// Criteria:
//   * a DEFERRABLE send waits for the recipient's next preferred window, in the Location's time zone; a transactional
//     send (a reminder for a booked visit) is never deferred, whatever the preference;
//   * a Contact without a preference of their own follows the tenant default (a tenant parameter);
//   * a contact point shared by several Contacts uses the most restrictive window among them: `any` restricts nothing,
//     one named window wins over `any`, between different named windows the narrowest at the Location (a tie goes to
//     the later one);
//   * a Location's own windows replace the defaults; another tenant's preferences and windows are never read.
// Also: the request kind of the settings screen is registered by the API composition (and the worker source).
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime, contactTimeErasureHook, contactTimeMergeMover } from '../src/app/compose.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import {
  addContactPoint,
  type ContactCtx,
  confirmMerge,
  createContact,
  eraseContact,
  proposeMerge,
  registerContactKinds,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  CONNECTION_REQUEST_KIND,
  connectGallabox,
  createSimulatedChannel,
  DEFAULT_WINDOWS,
  nextWindowStart,
  pickWindow,
  registerMessagingKinds,
  setContactTimePreference,
  setLocationConnection,
  setLocationWindow,
  setTenantDefaultPreference,
} from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind } from '../src/platform/messaging/send.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

// 18:00 UTC is 22:00 in Dubai (UTC+4, no daylight saving): outside every default window
const clock = new TestClock('2026-11-21T18:00:00Z');
const NEXT_DUBAI_MORNING = new Date('2026-11-22T05:00:00Z'); // 09:00 local
const NEXT_DUBAI_EVENING = new Date('2026-11-22T13:00:00Z'); // 17:00 local
const NEXT_DUBAI_AFTERNOON = new Date('2026-11-22T08:00:00Z'); // 12:00 local
const registry = new WorkRegistry();
let t: TestDb;
let A: Tenant;
let B: Tenant;
let connA: string;
let locA: string;
let seq = 0;

const deps = () => ({
  ...createSendDeps({
    clock,
    registry,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    metrics: new MetricsRegistry(),
  }),
  // consent is not what this file tests: the real port is proved in messaging-send-fixes.test.ts
  consent: { canSend: async () => true as const },
});

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

/** A Contact at A's Location with one phone point (`digits` without "+"); returns the ids. */
async function contactWith(
  digits: string,
  tenant: Tenant = A,
): Promise<{ contactId: string; pointId: string }> {
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), {
      name: `Synthetic Person ${++seq}`,
      locationId: tenant.locationIds[0] as string,
    });
    const p = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return { contactId: c.id, pointId: p.id };
  });
}
const prefer = (contactId: string, pref: 'any' | 'morning' | 'afternoon' | 'evening' | null, tenant = A) =>
  t.db.withTenant(tenant.tenantId, (tx) => setContactTimePreference(tx, clock, contactId, pref, null));
const earliest = (a: { pointId?: string; contactId?: string; locationId?: string }, tenant = A) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    deps().earliestSendTime(a.pointId, clock.now(), tx, {
      locationId: a.locationId ?? (tenant.locationIds[0] as string),
      ...(a.contactId ? { contactId: a.contactId } : {}),
    }),
  );

beforeAll(async () => {
  t = await createTestDb();
  registry.register(feedSequencerKind(clock, () => registry));
  registerContactKinds(registry, t.db);
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  registry.register(sendKind(deps()));
  A = await makeTenant(t.db, 'Contact Time A', 'AE');
  B = await makeTenant(t.db, 'Contact Time B', 'AE');
  locA = A.locationIds[0] as string;
  const sim = createSimulatedChannel({ clock });
  const view = await connectGallabox(
    {
      db: t.db,
      secrets: new InMemorySecretStore(),
      clock,
      registry,
      callbackBase: 'https://crm.example.test',
      channelFromCredentials: () => sim.channel,
      openChannel: () => sim.channel,
    },
    A.tenantId,
    {
      accountId: 'acct-ct-1',
      channelId: 'chan-ct-1',
      apiKey: 'ct-key-synthetic',
      apiSecret: 'ct-secret-synthetic',
      displayPhone: '+971 4 555 0199',
    },
  );
  connA = view.id;
  await t.db.withTenant(A.tenantId, async (tx) => {
    await setLocationConnection(tx, locA, connA);
    for (const [name, cat, platform] of [
      ['checkup_offer', 'MARKETING', 'marketing'],
      ['visit_reminder', 'UTILITY', 'transactional'],
    ] as const)
      await registerTemplate(
        tx,
        {
          connection_id: connA,
          template_name: name,
          language: 'en',
          meta_category: cat,
          meta_status: 'APPROVED',
          platform_category: platform,
        },
        clock,
      );
  });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

describe('which window applies (pure)', () => {
  it('any restricts nothing; one named window wins over any; the narrowest of several, a tie to the later one', () => {
    expect(pickWindow([], DEFAULT_WINDOWS)).toBeUndefined();
    expect(pickWindow(['any', 'any'], DEFAULT_WINDOWS)).toBeUndefined();
    expect(pickWindow(['any', 'evening'], DEFAULT_WINDOWS)).toBe('evening');
    expect(pickWindow(['morning', 'afternoon'], DEFAULT_WINDOWS)).toBe('morning'); // 3 h against 5 h
    expect(pickWindow(['morning', 'evening'], DEFAULT_WINDOWS)).toBe('evening'); // both 3 h: the later
    const custom = { ...DEFAULT_WINDOWS, afternoon: { start: 780, end: 840 } };
    expect(pickWindow(['morning', 'afternoon'], custom)).toBe('afternoon');
  });

  it("the next start in the Location's time zone: inside is now, before is today, after is tomorrow", () => {
    const morning = DEFAULT_WINDOWS.morning;
    expect(nextWindowStart(new Date('2026-11-21T06:00:00Z'), 'Asia/Dubai', morning)).toEqual(
      new Date('2026-11-21T06:00:00Z'),
    ); // 10:00 local
    expect(nextWindowStart(new Date('2026-11-21T03:00:00Z'), 'Asia/Dubai', morning)).toEqual(
      new Date('2026-11-21T05:00:00Z'),
    ); // 07:00 local -> 09:00
    expect(nextWindowStart(new Date('2026-11-21T18:00:00Z'), 'Asia/Dubai', morning)).toEqual(
      NEXT_DUBAI_MORNING,
    );
    // India is UTC+5:30: 22:00 UTC is 03:30 local the next day, before that day's morning
    expect(nextWindowStart(new Date('2026-11-21T22:00:00Z'), 'Asia/Kolkata', morning)).toEqual(
      new Date('2026-11-22T03:30:00Z'),
    );
    // the end is exclusive: 12:00 local is no longer morning
    expect(nextWindowStart(new Date('2026-11-21T08:00:00Z'), 'Asia/Dubai', morning)).toEqual(
      NEXT_DUBAI_MORNING,
    );
  });
});

describe('the send port on real data', () => {
  it("a Contact's own preference moves a deferrable send to the next window; no preference and default any: now", async () => {
    const own = await contactWith('971501110001');
    await prefer(own.contactId, 'morning');
    expect(await earliest({ pointId: own.pointId, contactId: own.contactId })).toEqual(NEXT_DUBAI_MORNING);
    expect(await earliest({ contactId: own.contactId })).toEqual(NEXT_DUBAI_MORNING);
    const none = await contactWith('971501110002');
    expect(await earliest({ pointId: none.pointId })).toEqual(clock.now());
    // 'any' of their own is not deferred
    await prefer(own.contactId, 'any');
    expect(await earliest({ pointId: own.pointId })).toEqual(clock.now());
  });

  it('a shared contact point uses the most restrictive window among its active Contacts', async () => {
    const mother = await contactWith('971501110003');
    const child = await contactWith('971501110003'); // the same number: one shared point
    expect(child.pointId).toBe(mother.pointId);
    await prefer(mother.contactId, 'afternoon');
    expect(await earliest({ pointId: mother.pointId })).toEqual(NEXT_DUBAI_AFTERNOON);
    await prefer(child.contactId, 'morning');
    expect(await earliest({ pointId: mother.pointId })).toEqual(NEXT_DUBAI_MORNING); // 3 h is narrower than 5 h
    await prefer(child.contactId, 'any');
    expect(await earliest({ pointId: mother.pointId })).toEqual(NEXT_DUBAI_AFTERNOON); // any restricts nothing
  });

  it('the tenant default applies to a Contact without a preference; tenant B keeps its own', async () => {
    const plain = await contactWith('971501110004');
    await t.db.withTenant(A.tenantId, (tx) => setTenantDefaultPreference(tx, clock, 'evening', null));
    expect(await earliest({ pointId: plain.pointId })).toEqual(NEXT_DUBAI_EVENING);
    const inB = await contactWith('971501110004', B);
    expect(await earliest({ pointId: inB.pointId }, B)).toEqual(clock.now());
    await t.db.withTenant(A.tenantId, (tx) => setTenantDefaultPreference(tx, clock, 'any', null));
  });

  it("a Location's own window replaces the default", async () => {
    const c = await contactWith('971501110005');
    await prefer(c.contactId, 'morning');
    await t.db.withTenant(A.tenantId, (tx) =>
      setLocationWindow(tx, clock, locA, 'morning', { start: 600, end: 720 }),
    );
    expect(await earliest({ pointId: c.pointId })).toEqual(new Date('2026-11-22T06:00:00Z')); // 10:00 local
    await t.db.withTenant(A.tenantId, (tx) =>
      setLocationWindow(tx, clock, locA, 'morning', { start: 540, end: 720 }),
    );
  });

  it("another tenant's Contact id reads nothing: no preference, not deferred", async () => {
    const c = await contactWith('971501110006');
    await prefer(c.contactId, 'morning');
    expect(await earliest({ contactId: c.contactId, locationId: B.locationIds[0] }, B)).toEqual(clock.now());
  });
});

describe('through the one send path', () => {
  const sendOf = (
    contactId: string,
    pointId: string,
    digits: string,
    category: 'deferrable' | 'transactional',
  ) =>
    t.db.withTenant(A.tenantId, async (tx) => {
      const path = createSendPath(deps());
      const r = await path.requestSend(tx, {
        category,
        locationId: locA,
        contactId,
        contactPointId: pointId,
        senderKey: digits,
        to: { kind: 'phone', digits },
        content: {
          kind: 'template',
          templateName: category === 'deferrable' ? 'checkup_offer' : 'visit_reminder',
          language: 'en',
          bodyValues: {},
        },
      });
      if (!r.ok) throw new Error(`refused: ${r.code}`);
      return tx.db
        .selectFrom('platform.work_item')
        .select(['not_before'])
        .where('ref_id', '=', r.attemptId)
        .executeTakeFirstOrThrow();
    });

  it('a deferrable send waits for the morning; a transactional one (a reminder) goes now', async () => {
    const digits = '971501110007';
    const c = await contactWith(digits);
    await prefer(c.contactId, 'morning');
    expect((await sendOf(c.contactId, c.pointId, digits, 'deferrable')).not_before).toEqual(
      NEXT_DUBAI_MORNING,
    );
    expect((await sendOf(c.contactId, c.pointId, digits, 'transactional')).not_before).toEqual(clock.now());
  });
});

describe('the settings request kind is registered by both processes', () => {
  it("the API's registry (composeRuntime) has it; the worker source registers and asserts it", () => {
    const runtime = composeRuntime(t.db, new TestClock('2026-11-21T09:00:00Z'));
    expect(runtime.registry.all().some((k) => k.name === CONNECTION_REQUEST_KIND)).toBe(true);
    const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', 'app', f), 'utf8');
    const w = src('worker.ts');
    expect(w).toMatch(/registerMessagingCheckPorts\(/);
    expect(w.indexOf('assertConnectionRequestKindRegistered(')).toBeGreaterThan(
      w.indexOf('registerMessagingCheckPorts('),
    );
    expect(src('compose.ts')).toMatch(/assertConnectionRequestKindRegistered\(/);
  });
});

describe('review M1: erasure and merge reach the contact-time preference', () => {
  const ctxAs = (tx: TenantTx, actorId: string): ContactCtx => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'membership', actorId, correlationId: uuidv7() },
    origin: 'user',
  });
  const prefOf = (contactId: string) =>
    t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.contact_time_preference')
        .select('time_window')
        .where('contact_id', '=', contactId)
        .executeTakeFirst(),
    );

  it("erasing a Contact deletes its preference (the Contact keeps its id); another Contact's stays", async () => {
    const gone = await contactWith('971501110011');
    const kept = await contactWith('971501110012');
    await prefer(gone.contactId, 'morning');
    await prefer(kept.contactId, 'evening');
    const grants = new Grants(
      ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
        permission,
        scope: { type: 'tenant' as const },
      })),
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxAs(tx, uuidv7()), gone.contactId, {
        keys: fingerprintKeys(randomBytes(32)),
        grants,
        hooks: [contactTimeErasureHook],
      }),
    );
    expect(await prefOf(gone.contactId)).toBeUndefined();
    expect((await prefOf(kept.contactId))?.time_window).toBe('evening');
  });

  it("a merge moves the loser's preference to a survivor that has none, and keeps the survivor's own", async () => {
    const mergeOf = async (loserId: string, survivorId: string) => {
      const p = await t.db.withTenant(A.tenantId, (tx) =>
        proposeMerge(ctxAs(tx, uuidv7()), { loserId, survivorId }),
      );
      await t.db.withTenant(A.tenantId, (tx) =>
        confirmMerge(ctxAs(tx, uuidv7()), p.id, { movers: [contactTimeMergeMover] }),
      );
    };
    const loser = await contactWith('971501110013');
    const survivor = await contactWith('971501110014');
    await prefer(loser.contactId, 'afternoon');
    await mergeOf(loser.contactId, survivor.contactId);
    expect((await prefOf(survivor.contactId))?.time_window).toBe('afternoon');
    expect(await prefOf(loser.contactId)).toBeUndefined();

    const loser2 = await contactWith('971501110015');
    const survivor2 = await contactWith('971501110016');
    await prefer(loser2.contactId, 'morning');
    await prefer(survivor2.contactId, 'evening');
    await mergeOf(loser2.contactId, survivor2.contactId);
    expect((await prefOf(survivor2.contactId))?.time_window).toBe('evening');
    expect(await prefOf(loser2.contactId)).toBeUndefined();
  });

  it('the API composition registers the hook and the mover', () => {
    const c = readFileSync(join(import.meta.dirname, '..', 'src', 'app', 'compose.ts'), 'utf8');
    const hooks = c.slice(c.indexOf('registerErasureRoutes(server.app'));
    expect(hooks).toMatch(/hooks: \[[^\]]*contactTimeErasureHook/);
    const movers = c.slice(c.indexOf('registerMergeRoutes(server.app'));
    expect(movers).toMatch(/mergeMovers: \[[^\]]*contactTimeMergeMover/);
  });
});
